import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { DesignDocumentManifest } from '../../shared/designDocuments'
import { publishFile, readBounded } from './localFiles'
import {
  digest,
  isDigest,
  MAX_DOCUMENT_BYTES,
  MAX_MANIFEST_BYTES,
  parseManifest,
  validateDocument,
  type DesignDocument
} from './document'

const SNAPSHOT_FORMAT = 'lingxi.design-snapshot'
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export interface DesignSnapshot {
  format: typeof SNAPSHOT_FORMAT
  version: 1
  id: string
  createdAt: string
  parentId?: string
  restoredFrom?: string
  document: DesignDocumentManifest
}

export function parseDesignSnapshot(value: unknown): DesignSnapshot {
  const snapshot = value as DesignSnapshot | null
  if (snapshot?.format !== SNAPSHOT_FORMAT || snapshot.version !== 1 || !idPattern.test(snapshot.id) ||
      typeof snapshot.createdAt !== 'string' || !Number.isFinite(Date.parse(snapshot.createdAt)) ||
      (snapshot.parentId !== undefined && (typeof snapshot.parentId !== 'string' || !idPattern.test(snapshot.parentId))) ||
      (snapshot.restoredFrom !== undefined && (typeof snapshot.restoredFrom !== 'string' || !idPattern.test(snapshot.restoredFrom)))) {
    throw new Error('设计快照清单无效或版本不受支持')
  }
  parseManifest(snapshot.document)
  return snapshot
  }

export function createDesignSnapshot(manifest: DesignDocumentManifest, parentId?: string, restoredFrom?: string): DesignSnapshot {
  return {
    format: SNAPSHOT_FORMAT,
    version: 1,
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    parentId,
    restoredFrom,
    document: manifest
  }
}

/** One shared store per project. Callers select the current snapshot explicitly. */
export class DesignSnapshotStore {
  private readonly root: string

  constructor(root: string) {
    this.root = resolve(root)
  }

  async get(id: string): Promise<DesignSnapshot> {
    if (!idPattern.test(id)) throw new Error('快照 ID 无效')
    const data = await readBounded(this.snapshotPath(id), MAX_MANIFEST_BYTES)
    const snapshot = parseDesignSnapshot(JSON.parse(data.toString('utf8')))
    if (snapshot.id !== id) throw new Error('快照 ID 不符')
    return snapshot
  }

  async list(documentId?: string): Promise<DesignSnapshot[]> {
    const names = await readdir(join(this.root, 'snapshots')).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    const snapshots = []
    for (const name of names) {
      if (!name.endsWith('.json') || !idPattern.test(name.slice(0, -5))) continue
      const snapshot = await this.get(name.slice(0, -5))
      if (documentId === undefined || snapshot.document.documentId === documentId) snapshots.push(snapshot)
    }
    return snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  }

  async load(id: string): Promise<DesignDocument> {
    const { document: manifest } = await this.get(id)
    const blobs = new Map<string, Buffer>()
    for (const { sha256, size } of manifest.parts) {
      if (!blobs.has(sha256)) blobs.set(sha256, await this.readBlob(sha256, size))
    }
    const document = { manifest, blobs }
    validateDocument(document)
    return document
  }

  async readBlob(sha256: string, size: number): Promise<Buffer> {
    if (!isDigest(sha256) || !Number.isSafeInteger(size) || size < 0 || size > MAX_DOCUMENT_BYTES) {
      throw new Error('历史分块标识或大小无效')
    }
    return readBounded(this.blobPath(sha256), size)
  }

  async commit(document: DesignDocument, parentId?: string): Promise<DesignSnapshot> {
    return this.publishSnapshot(document, parentId)
  }

  async restore(id: string, currentId: string): Promise<DesignSnapshot> {
    const document = await this.load(id)
    return this.publishSnapshot(document, currentId, id)
  }

  private async publishSnapshot(document: DesignDocument, parentId?: string, restoredFrom?: string): Promise<DesignSnapshot> {
    validateDocument(document)
    if (parentId !== undefined) {
      const parent = await this.get(parentId)
      if (parent.document.documentId !== document.manifest.documentId ||
          parent.document.kind !== document.manifest.kind) {
        throw new Error('父快照属于其他设计文档')
      }
    }
    const snapshot = createDesignSnapshot(document.manifest, parentId, restoredFrom)
    const data = Buffer.from(JSON.stringify(snapshot))
    if (data.length > MAX_MANIFEST_BYTES) throw new Error('设计快照清单超过大小上限')

    for (const [sha256, blob] of document.blobs) {
      const path = this.blobPath(sha256)
      const existing = await readBounded(path, blob.length).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (existing === undefined && await publishFile(path, blob)) continue
      if (digest(existing ?? await readBounded(path, blob.length)) !== sha256) {
        throw new Error(`现有分块校验失败：${sha256}`)
      }
    }
    if (!(await publishFile(this.snapshotPath(snapshot.id), data))) {
      throw new Error('快照 ID 已存在')
    }
    return snapshot
  }

  private snapshotPath(id: string): string {
    return join(this.root, 'snapshots', `${id}.json`)
  }

  private blobPath(sha256: string): string {
    return join(this.root, 'blobs', sha256.slice(0, 2), sha256)
  }
}
