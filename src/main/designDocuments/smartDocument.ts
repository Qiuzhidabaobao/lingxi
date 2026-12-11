import { MAX_DOCUMENT_BYTES, MAX_MANIFEST_BYTES, parseManifest, validateDocument, type DesignDocument } from './document'

/** Fixed-length prefix, validated native manifest, then the unique blocks in manifest order. */
export function packSmartDocument(document: DesignDocument): Buffer {
  validateDocument(document)
  const manifest = Buffer.from(JSON.stringify(document.manifest))
  if (manifest.length > MAX_MANIFEST_BYTES) throw new Error('智能对象清单过大')
  const size = Buffer.alloc(4)
  size.writeUInt32BE(manifest.length)
  const blocks: Buffer[] = [size, manifest]
  const written = new Set<string>()
  for (const part of document.manifest.parts) {
    if (written.has(part.sha256)) continue
    blocks.push(document.blobs.get(part.sha256)!)
    written.add(part.sha256)
  }
  return Buffer.concat(blocks)
}

export function unpackSmartDocument(bytes: Buffer): DesignDocument {
  if (bytes.length < 4 || bytes.length > MAX_DOCUMENT_BYTES + MAX_MANIFEST_BYTES + 4) throw new Error('智能对象大小无效')
  const length = bytes.readUInt32BE()
  if (length > MAX_MANIFEST_BYTES || 4 + length > bytes.length) throw new Error('智能对象清单无效')
  const manifest = parseManifest(JSON.parse(bytes.toString('utf8', 4, 4 + length)))
  if (manifest.kind !== 'raster') throw new Error('智能对象格式不受支持')
  const blobs = new Map<string, Buffer>()
  let offset = 4 + length
  for (const part of manifest.parts) {
    if (blobs.has(part.sha256)) continue
    if (offset + part.size > bytes.length) throw new Error('智能对象分块缺失')
    blobs.set(part.sha256, bytes.subarray(offset, offset + part.size))
    offset += part.size
  }
  if (offset !== bytes.length) throw new Error('智能对象包含额外数据')
  const document = { manifest, blobs }
  validateDocument(document)
  return document
}
