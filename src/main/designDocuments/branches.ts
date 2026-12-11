import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DesignDocumentKind, DesignDocumentPart } from '../../shared/designDocuments'
import { digest, isDigest, type DesignDocument } from './document'
import { publishFile, readBounded } from './localFiles'
import { DesignSnapshotStore, type DesignSnapshot } from './snapshots'

const BRANCH_FORMAT = 'lingxi.design-branch'
const BRANCH_RECORD_BYTES = 4 * 1024
const snapshotIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface DesignBranch {
  format: typeof BRANCH_FORMAT
  version: 1
  id: string
  name: string
  revision: number
  documentId: string
  kind: DesignDocumentKind
  baseSnapshotId: string
  headSnapshotId: string
  finalSnapshotId?: string
}

export interface DesignSnapshotComparison {
  left: DesignSnapshot
  right: DesignSnapshot
  added: DesignDocumentPart[]
  removed: DesignDocumentPart[]
  changed: { before: DesignDocumentPart; after: DesignDocumentPart }[]
}

export class DesignBranchConflict extends Error {
  constructor(readonly savedSnapshotId?: string) {
    super('分支已被其他操作更新，请重新打开分支后再试')
    this.name = 'DesignBranchConflict'
  }
}

function branchId(documentId: string, kind: DesignDocumentKind, name: string): string {
  return digest(Buffer.from(JSON.stringify([documentId, kind, name.toLowerCase().normalize('NFC')])))
}

function validBranchName(name: string): boolean {
  return typeof name === 'string' && name.length > 0 && name.length <= 80 &&
    name === name.trim().normalize('NFC') && !/[\u0000-\u001f\u007f]/.test(name)
}

function sameDocument(a: { documentId: string; kind: DesignDocumentKind }, b: typeof a): boolean {
  return a.documentId === b.documentId && a.kind === b.kind
}

export function parseDesignBranch(value: unknown): DesignBranch {
  const branch = value as DesignBranch | null
  if (branch?.format !== BRANCH_FORMAT || branch.version !== 1 ||
      !Number.isSafeInteger(branch.revision) || branch.revision < 1 || !isDigest(branch.id) ||
      typeof branch.documentId !== 'string' || !validBranchName(branch.name) ||
      (branch.kind !== 'vector' && branch.kind !== 'raster') ||
      branchId(branch.documentId, branch.kind, branch.name) !== branch.id ||
      !snapshotIdPattern.test(branch.baseSnapshotId) || !snapshotIdPattern.test(branch.headSnapshotId) ||
      (branch.finalSnapshotId !== undefined && !snapshotIdPattern.test(branch.finalSnapshotId))) {
    throw new Error('设计分支记录无效或版本不受支持')
  }
  return branch
  }

export function createDesignBranch(name: string, fromSnapshotId: string, document: { documentId: string; kind: DesignDocumentKind }): DesignBranch {
  const normalizedName = name.trim().normalize('NFC')
  if (!validBranchName(normalizedName)) throw new Error('分支名称必须为 1 至 80 个字符')
  const { documentId, kind } = document
  return {
    format: BRANCH_FORMAT,
    version: 1,
    id: branchId(documentId, kind, normalizedName),
    name: normalizedName,
    revision: 1,
    documentId,
    kind,
    baseSnapshotId: fromSnapshotId,
    headSnapshotId: fromSnapshotId
  }
}

/** Branch records and document snapshots live in the same project store. */
export class DesignBranchStore {
  private readonly directory: string
  private readonly snapshots: DesignSnapshotStore

  constructor(root: string) {
    const location = resolve(root)
    this.directory = join(location, 'branches')
    this.snapshots = new DesignSnapshotStore(location)
  }

  async create(name: string, fromSnapshotId: string): Promise<DesignBranch> {
    const { document } = await this.snapshots.get(fromSnapshotId)
    const branch = createDesignBranch(name, fromSnapshotId, document)
    if (!(await this.publish(branch))) throw new Error('该文档已有同名分支')
    return branch
  }

  async get(id: string): Promise<DesignBranch> {
    if (!isDigest(id)) throw new Error('分支 ID 无效')
    const files = await readdir(join(this.directory, id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const revision = files.reduce((max, name) => {
      const number = Number(/^([1-9][0-9]*)\.json$/.exec(name)?.[1])
      return Number.isSafeInteger(number) ? Math.max(number, max) : max
    }, 0)
    if (!revision) throw new Error('设计分支不存在')
    const data = await readBounded(this.recordPath(id, revision), BRANCH_RECORD_BYTES)
    const branch = parseDesignBranch(JSON.parse(data.toString('utf8')))
    if (branch.id !== id || branch.revision !== revision) throw new Error('设计分支记录不符')
    return branch
  }

  async list(documentId?: string): Promise<DesignBranch[]> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const branches: DesignBranch[] = []
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDigest(entry.name)) continue
      const names = await readdir(join(this.directory, entry.name))
      // Staging can leave an empty directory if a process exits before publishing revision 1.
      if (!names.includes('1.json')) continue
      const branch = await this.get(entry.name)
      if (documentId === undefined || branch.documentId === documentId) branches.push(branch)
    }
    return branches.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  }

  /** Selecting a branch is session-local. This returns the head and the revision to use when saving. */
  async checkout(id: string): Promise<{ branch: DesignBranch; document: DesignDocument }> {
    const branch = await this.get(id)
    const document = await this.snapshots.load(branch.headSnapshotId)
    if (!sameDocument(branch, document.manifest)) throw new Error('分支指向了其他文档')
    return { branch, document }
  }

  async commit(id: string, expectedRevision: number, document: DesignDocument): Promise<DesignBranch> {
    const branch = await this.requireRevision(id, expectedRevision)
    if (!sameDocument(branch, document.manifest)) throw new Error('无法将其他文档保存到此分支')
    const snapshot = await this.snapshots.commit(document, branch.headSnapshotId)
    return this.advance({ ...branch, headSnapshotId: snapshot.id }, snapshot.id)
  }

  async restore(id: string, expectedRevision: number, fromSnapshotId: string): Promise<DesignBranch> {
    const branch = await this.requireRevision(id, expectedRevision)
    const snapshot = await this.snapshots.restore(fromSnapshotId, branch.headSnapshotId)
    return this.advance({ ...branch, headSnapshotId: snapshot.id }, snapshot.id)
  }

  async history(id: string): Promise<DesignSnapshot[]> {
    return this.readHistory(await this.get(id))
  }

  async markFinal(id: string, expectedRevision: number, snapshotId: string): Promise<DesignBranch> {
    const branch = await this.requireRevision(id, expectedRevision)
    const history = await this.readHistory(branch)
    if (!history.some(snapshot => snapshot.id === snapshotId)) {
      throw new Error('只能将此分支历史中的快照标为定稿')
    }
    return this.advance({ ...branch, finalSnapshotId: snapshotId })
  }

  async compare(leftId: string, rightId: string): Promise<DesignSnapshotComparison> {
    const [left, right] = await Promise.all([this.snapshots.get(leftId), this.snapshots.get(rightId)])
    if (!sameDocument(left.document, right.document)) throw new Error('只能比较同一文档的快照')

    const beforeByKey = new Map(left.document.parts.map(part => [part.key, part]))
    const comparison: DesignSnapshotComparison = { left, right, added: [], removed: [], changed: [] }
    for (const after of right.document.parts) {
      const before = beforeByKey.get(after.key)
      beforeByKey.delete(after.key)
      if (!before) comparison.added.push(after)
      else if (before.sha256 !== after.sha256) comparison.changed.push({ before, after })
    }
    comparison.removed = [...beforeByKey.values()]
    return comparison
  }

  private async requireRevision(id: string, expectedRevision: number): Promise<DesignBranch> {
    const branch = await this.get(id)
    if (branch.revision !== expectedRevision) throw new DesignBranchConflict()
    return branch
  }

  private async readHistory(branch: DesignBranch): Promise<DesignSnapshot[]> {
    const history: DesignSnapshot[] = []
    const visited = new Set<string>()
    let id: string | undefined = branch.headSnapshotId
    while (id) {
      if (visited.has(id)) throw new Error('快照历史包含循环引用')
      visited.add(id)
      const snapshot = await this.snapshots.get(id)
      if (!sameDocument(branch, snapshot.document)) throw new Error('分支历史包含其他文档')
      history.push(snapshot)
      id = snapshot.parentId
    }
    if (!visited.has(branch.baseSnapshotId)) throw new Error('分支历史缺少起始快照')
    return history
  }

  private async advance(branch: DesignBranch, savedSnapshotId?: string): Promise<DesignBranch> {
    const next = { ...branch, revision: branch.revision + 1 }
    if (!(await this.publish(next))) throw new DesignBranchConflict(savedSnapshotId)
    return next
  }

  private publish(branch: DesignBranch): Promise<boolean> {
    return publishFile(this.recordPath(branch.id, branch.revision), Buffer.from(JSON.stringify(branch)))
  }

  private recordPath(id: string, revision: number): string {
    return join(this.directory, id, `${revision}.json`)
  }
}
