import { isDeepStrictEqual } from 'node:util'
import type { DesignDocumentManifest } from '../../shared/designDocuments'
import { createDesignBranch, DesignBranchStore, parseDesignBranch, type DesignBranch } from './branches'
import {
  digest, MAX_DOCUMENT_BYTES, MAX_PARTS, type DesignDocument
} from './document'
import { createDesignSnapshot, DesignSnapshotStore, parseDesignSnapshot, type DesignSnapshot } from './snapshots'

export const HISTORY_ENTRY = 'history.json'
export const HISTORY_FORMAT = 'lingxi.design-history'

export interface DesignHistory {
  format: typeof HISTORY_FORMAT
  version: 1
  currentSnapshotId: string
  activeBranchId?: string
  snapshots: DesignSnapshot[]
  branches: DesignBranch[]
}

export interface DesignArchive {
  history: DesignHistory
  blobs: ReadonlyMap<string, Buffer>
}

export function historyBlobSizes(history: DesignHistory): Map<string, number> {
  const sizes = new Map<string, number>()
  let total = 0
  for (const { document } of history.snapshots) {
    for (const part of document.parts) {
      const previous = sizes.get(part.sha256)
      if (previous !== undefined && previous !== part.size) throw new Error('历史分块大小声明不一致')
      if (previous !== undefined) continue
      sizes.set(part.sha256, part.size)
      total += part.size
      if (total > MAX_DOCUMENT_BYTES || sizes.size > MAX_PARTS) throw new Error('历史数据超过大小上限')
    }
  }
  return sizes
}

export function parseDesignHistory(value: unknown, manifest: DesignDocumentManifest): DesignHistory {
  const history = value as DesignHistory | null
  if (history?.format !== HISTORY_FORMAT || history.version !== 1 ||
      !Array.isArray(history.snapshots) || !Array.isArray(history.branches)) {
    throw new Error('设计历史格式无效或版本不受支持')
  }
  const snapshots = new Map<string, DesignSnapshot>()
  for (const item of history.snapshots) {
    const snapshot = parseDesignSnapshot(item)
    if (snapshots.has(snapshot.id) || snapshot.document.documentId !== manifest.documentId ||
        snapshot.document.kind !== manifest.kind) throw new Error('设计历史包含重复快照或其他文档')
    snapshots.set(snapshot.id, snapshot)
  }
  const current = snapshots.get(history.currentSnapshotId)
  if (!current || !isDeepStrictEqual(current.document, manifest)) throw new Error('当前快照与文档清单不符')

  const complete = new Set<string>()
  for (const snapshot of snapshots.values()) {
    if (snapshot.restoredFrom !== undefined && !snapshots.has(snapshot.restoredFrom)) {
      throw new Error('设计历史缺少恢复来源')
    }
    const chain = new Set<string>()
    let id: string | undefined = snapshot.id
    while (id !== undefined && !complete.has(id)) {
      const entry = snapshots.get(id)
      if (!entry || chain.has(id)) throw new Error('设计历史缺少父快照或包含循环')
      chain.add(id)
      id = entry.parentId
    }
    for (const member of chain) complete.add(member)
  }

  const branchIds = new Set<string>()
  for (const item of history.branches) {
    const branch = parseDesignBranch(item)
    if (branchIds.has(branch.id) || branch.documentId !== manifest.documentId || branch.kind !== manifest.kind) {
      throw new Error('设计历史包含重复分支或其他文档')
    }
    branchIds.add(branch.id)
    const pending = new Set([branch.baseSnapshotId, branch.finalSnapshotId])
    pending.delete(undefined)
    for (let id: string | undefined = branch.headSnapshotId; id !== undefined && pending.size;) {
      pending.delete(id)
      id = snapshots.get(id)?.parentId
    }
    if (pending.size) throw new Error('分支缺少起始、最新或定稿快照')
  }
  if (history.activeBranchId !== undefined &&
      !history.branches.some(branch => branch.id === history.activeBranchId &&
        branch.headSnapshotId === history.currentSnapshotId)) {
    throw new Error('当前分支与当前快照不符')
  }
  return history
}

export function getDesignArchiveDocument(archive: DesignArchive, id = archive.history.currentSnapshotId): DesignDocument {
  const snapshot = archive.history.snapshots.find(item => item.id === id)
  if (!snapshot) throw new Error('设计快照不存在')
  const blobs = new Map<string, Buffer>()
  for (const { sha256 } of snapshot.document.parts) {
    const blob = archive.blobs.get(sha256)
    if (!blob) throw new Error('历史分块缺失')
    blobs.set(sha256, blob)
  }
  return { manifest: snapshot.document, blobs }
}

export function validateArchive(archive: DesignArchive): void {
  const { manifest } = getDesignArchiveDocument(archive)
  parseDesignHistory(archive.history, manifest)
  const sizes = historyBlobSizes(archive.history)
  if (archive.blobs.size !== sizes.size) throw new Error('设计历史包含未引用或缺失的分块')
  for (const [sha256, size] of sizes) {
    const blob = archive.blobs.get(sha256)
    if (!Buffer.isBuffer(blob) || blob.length !== size || digest(blob) !== sha256) {
      throw new Error('分块缺失或校验失败')
    }
  }
}

/** Add a checkpoint to a portable archive without modifying earlier versions. */
export function updateDesignArchive(
  document: DesignDocument,
  previous?: DesignArchive,
  restoredFrom?: string
): DesignArchive {
  const current = previous && getDesignArchiveDocument(previous)
  if (previous && !restoredFrom && isDeepStrictEqual(current?.manifest, document.manifest)) return previous
  const previousHistory = previous?.history
  const snapshot = createDesignSnapshot(document.manifest, previousHistory?.currentSnapshotId, restoredFrom)
  const initialBranch = previousHistory ? undefined : createDesignBranch('主稿', snapshot.id, document.manifest)
  const activeBranchId = previousHistory?.activeBranchId ?? initialBranch?.id
  return {
    history: {
      format: HISTORY_FORMAT,
      version: 1,
      currentSnapshotId: snapshot.id,
      activeBranchId,
      snapshots: [...(previousHistory?.snapshots ?? []), snapshot],
      branches: initialBranch ? [initialBranch] : (previousHistory?.branches ?? []).map(branch => branch.id === activeBranchId
        ? { ...branch, headSnapshotId: snapshot.id, revision: branch.revision + 1 }
        : branch)
    },
    blobs: new Map([...(previous?.blobs ?? []), ...document.blobs])
  }
}

export function restoreDesignArchive(archive: DesignArchive, snapshotId: string): DesignArchive {
  return updateDesignArchive(getDesignArchiveDocument(archive, snapshotId), archive, snapshotId)
}

export function checkoutDesignArchiveBranch(archive: DesignArchive, id: string): DesignArchive {
  const branch = archive.history.branches.find(item => item.id === id)
  if (!branch) throw new Error('设计分支不存在')
  return {
    ...archive,
    history: { ...archive.history, currentSnapshotId: branch.headSnapshotId, activeBranchId: id }
  }
}

export function forkDesignArchive(archive: DesignArchive, name: string, snapshotId: string): DesignArchive {
  const { manifest } = getDesignArchiveDocument(archive, snapshotId)
  const branch = createDesignBranch(name, snapshotId, manifest)
  if (archive.history.branches.some(item => item.id === branch.id)) throw new Error('该文档已有同名分支')
  return checkoutDesignArchiveBranch({
    ...archive, history: { ...archive.history, branches: [...archive.history.branches, branch] }
  }, branch.id)
}

/** Take an independent copy of one project's document history, pinned to the chosen snapshot. */
export async function collectDesignArchive(root: string, currentSnapshotId: string, activeBranchId?: string): Promise<DesignArchive> {
  const store = new DesignSnapshotStore(root)
  const { document: manifest } = await store.get(currentSnapshotId)
  const { documentId, kind } = manifest
  // Read branch heads first so every published head has a snapshot before it is enumerated.
  const branches = (await new DesignBranchStore(root).list(documentId)).filter(branch => branch.kind === kind)
  const snapshots = (await store.list(documentId)).filter(snapshot => snapshot.document.kind === kind)
  const history = parseDesignHistory({
    format: HISTORY_FORMAT, version: 1, currentSnapshotId, activeBranchId, snapshots, branches
  }, manifest)
  const blobs = new Map<string, Buffer>()
  for (const [sha256, size] of historyBlobSizes(history)) blobs.set(sha256, await store.readBlob(sha256, size))
  const archive = { history, blobs }
  validateArchive(archive)
  return archive
}
