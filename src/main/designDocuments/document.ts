import { constants as bufferConstants } from 'node:buffer'
import { createHash } from 'node:crypto'
import {
  DESIGN_DOCUMENT_FORMAT,
  type DesignDocumentManifest
} from '../../shared/designDocuments'

export const MAX_MANIFEST_BYTES = bufferConstants.MAX_STRING_LENGTH
export const MAX_DOCUMENT_BYTES = Number.MAX_SAFE_INTEGER
export const MAX_PARTS = 0xffffffff // ZIP64 index is stored in a JavaScript array

export const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

const isDocumentId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value)

export const digest = (data: Uint8Array): string =>
  createHash('sha256').update(data).digest('hex')

export interface DesignDocument {
  manifest: DesignDocumentManifest
  blobs: ReadonlyMap<string, Buffer>
}

export function parseManifest(value: unknown): DesignDocumentManifest {
  const manifest = value as Partial<DesignDocumentManifest> | null
  if (!manifest || manifest.format !== DESIGN_DOCUMENT_FORMAT || manifest.version !== 1) {
    throw new Error('无法识别灵析设计文档格式，或容器版本不受支持')
  }
  if ((manifest.kind !== 'vector' && manifest.kind !== 'raster') ||
      !isDocumentId(manifest.documentId) ||
      !Number.isSafeInteger(manifest.schemaVersion) || (manifest.schemaVersion ?? 0) < 1 ||
      !Array.isArray(manifest.parts) || manifest.parts.length > MAX_PARTS) {
    throw new Error('设计文档清单无效')
  }

  const keys = new Set<string>()
  const sizes = new Map<string, number>()
  let totalBytes = 0
  for (const part of manifest.parts) {
    if (!part || typeof part.key !== 'string' ||
        !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(part.key) ||
        part.key.length > 192 || keys.has(part.key) || !isDigest(part.sha256) ||
        !Number.isSafeInteger(part.size) || part.size < 0) {
      throw new Error('设计文档分块无效')
    }
    keys.add(part.key)
    const previousSize = sizes.get(part.sha256)
    if (previousSize !== undefined && previousSize !== part.size) {
      throw new Error('同一分块的大小声明不一致')
    }
    if (previousSize === undefined) {
      sizes.set(part.sha256, part.size)
      totalBytes += part.size
    }
    if (totalBytes > MAX_DOCUMENT_BYTES) throw new Error('设计文档超过大小上限')
  }
  if (!keys.has('document')) throw new Error('设计文档缺少主内容分块')
  return manifest as DesignDocumentManifest
}

export function validateDocument(document: DesignDocument): void {
  const manifest = parseManifest(document.manifest)
  const verified = new Set<string>()
  for (const part of manifest.parts) {
    if (verified.has(part.sha256)) continue
    const data = document.blobs.get(part.sha256)
    if (!Buffer.isBuffer(data) || data.length !== part.size || digest(data) !== part.sha256) {
      throw new Error(`分块缺失或校验失败：${part.key}`)
    }
    verified.add(part.sha256)
  }
  if (document.blobs.size !== verified.size) throw new Error('设计文档包含未引用的分块')
}

export function createDesignDocument(
  metadata: Pick<DesignDocumentManifest, 'documentId' | 'kind' | 'schemaVersion'>,
  parts: ReadonlyMap<string, Uint8Array>
): DesignDocument {
  const blobs = new Map<string, Buffer>()
  const entries = Array.from(parts, ([key, bytes]) => {
    const data = Buffer.from(bytes)
    const sha256 = digest(data)
    blobs.set(sha256, data)
    return { key, sha256, size: data.length }
  })
  const manifest = parseManifest({
    ...metadata,
    format: DESIGN_DOCUMENT_FORMAT,
    version: 1,
    parts: entries
  })
  return { manifest, blobs }
}
