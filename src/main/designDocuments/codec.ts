import { availableBytes } from './localFiles'
import { createWriteStream } from 'node:fs'
import { link, lstat, mkdtemp, open, rename, rm } from 'node:fs/promises'
import { dirname, extname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { ZipArchive } from 'archiver'
import { DESIGN_DOCUMENT_EXTENSIONS } from '../../shared/designDocuments'
import { Open } from 'unzipper'
import { readZipEntry } from '../util/zipEntry'
import {
  getDesignArchiveDocument, HISTORY_ENTRY, historyBlobSizes, parseDesignHistory,
  updateDesignArchive, validateArchive, type DesignArchive
} from './archive'
import { publishFile } from './localFiles'
import {
  MAX_DOCUMENT_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_PARTS,
  parseManifest,
  validateDocument,
  type DesignDocument
} from './document'

const MANIFEST_ENTRY = 'manifest.json'
const blobEntry = (sha256: string): string => `blobs/${sha256}`

export interface DesignDocumentCodec {
  readonly extensions: readonly string[]
  read(path: string): Promise<DesignDocument>
  write(path: string, document: DesignDocument): Promise<void>
}

function checkExtension(path: string, document: Pick<DesignDocument, 'manifest'>): void {
  if (extname(path).toLowerCase() !== DESIGN_DOCUMENT_EXTENSIONS[document.manifest.kind]) {
    throw new Error('扩展名与设计文档类型不符')
  }
}

export interface NativeDesignArchiveOptions {
  /** Optional cache for verified blocks. The source file always remains self-contained. */
  cacheDirectory?: string
  onCacheError?: (error: unknown) => void
}

async function cacheBlock(path: string, blob: Buffer): Promise<void> {
  const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    throw error
  })
  if (!existing) await publishFile(path, blob)
}

async function readArchive(path: string, options?: NativeDesignArchiveOptions): Promise<DesignArchive> {
  const file = await open(path, 'r')
  const reads = new Set<Readable>()
  try {
    const stats = await file.stat()
    if (!stats.isFile() || stats.size > MAX_DOCUMENT_BYTES) {
      throw new Error('设计文档不是普通文件或超过大小上限')
    }
    const { files } = await Open.custom({
      async size() { return stats.size },
      stream(start, length) {
        const end = length === undefined ? stats.size : Math.min(stats.size, start + length)
        const input = Readable.from((async function* () {
          for (let offset = start; offset < end;) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, end - offset))
            const { bytesRead } = await file.read(chunk, 0, chunk.length, offset)
            if (!bytesRead) break
            offset += bytesRead
            yield chunk.subarray(0, bytesRead)
          }
        })())
        reads.add(input)
        input.once('close', () => reads.delete(input))
        return input
      }
    })
    if (files.length > MAX_PARTS + 2) throw new Error('设计文档包含过多 ZIP 条目')
    const entries = new Map(files.map(entry => [entry.path, entry]))
    if (entries.size !== files.length || files.some(entry => entry.type !== 'File')) {
      throw new Error('设计文档包含重复条目或目录')
    }
    const manifestEntry = entries.get(MANIFEST_ENTRY)
    if (!manifestEntry) throw new Error('缺少灵析设计文档清单')
    const manifest = parseManifest(JSON.parse((await readZipEntry(manifestEntry, Math.min(MAX_MANIFEST_BYTES, availableBytes()))).toString('utf8')))
    checkExtension(path, { manifest })
    const historyEntry = entries.get(HISTORY_ENTRY)
    const history = historyEntry
      ? parseDesignHistory(JSON.parse((await readZipEntry(historyEntry, Math.min(MAX_MANIFEST_BYTES, availableBytes()))).toString('utf8')), manifest)
      : updateDesignArchive({ manifest, blobs: new Map() }).history
    const blobs = new Map<string, Buffer>()
    for (const [sha256, size] of historyBlobSizes(history)) {
      const entry = entries.get(blobEntry(sha256))
      if (!entry || entry.uncompressedSize !== size) throw new Error('缺少有效分块')
      blobs.set(sha256, await readZipEntry(entry, Math.min(size, availableBytes())))
    }
    if (entries.size !== blobs.size + (historyEntry ? 2 : 1)) {
      throw new Error('设计文档包含未声明的 ZIP 条目')
    }
    const archive = { history, blobs }
    validateArchive(archive)
    if (options?.cacheDirectory) {
      const root = options.cacheDirectory
      try {
        for (const [sha256, blob] of blobs) {
          await cacheBlock(join(root, sha256.slice(0, 2), sha256), blob)
        }
      } catch (error) {
        options.onCacheError?.(error)
      }
    }
    return archive
  } finally {
    for (const input of reads) input.destroy()
    await file.close()
  }
}

async function writeArchive(path: string, archiveData: DesignArchive, exclusive = false): Promise<void> {
  validateArchive(archiveData)
  const document = getDesignArchiveDocument(archiveData)
  checkExtension(path, document)
  const manifest = Buffer.from(JSON.stringify(document.manifest))
  const history = Buffer.from(JSON.stringify(archiveData.history))
  if (manifest.length > MAX_MANIFEST_BYTES || history.length > MAX_MANIFEST_BYTES) {
    throw new Error('设计文档或历史清单超过大小上限')
  }

  const staging = await mkdtemp(join(dirname(path), '.lingxi-document-'))
  const temporary = join(staging, 'document')
  try {
    const archive = new ZipArchive({ store: true })
    const output = pipeline(archive, createWriteStream(temporary, { flags: 'wx', flush: true }))
    const completed = Promise.all([output, (async () => {
      archive.append(manifest, { name: MANIFEST_ENTRY })
      archive.append(history, { name: HISTORY_ENTRY })
      for (const [sha256, data] of archiveData.blobs) {
        archive.append(data, { name: blobEntry(sha256) })
      }
      await archive.finalize()
    })().catch((error) => {
      archive.destroy()
      throw error
    })])
    await completed
    if (exclusive) {
      await link(temporary, path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'EEXIST') throw new Error('迁移目标已存在，请选择新文件名')
        throw error
      })
    } else {
      await rename(temporary, path)
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

const pendingWrites = new Map<string, Promise<void>>()

async function serializeWrite(path: string, write: () => Promise<void>): Promise<void> {
  const absolute = resolve(path)
  const key = process.platform === 'win32' ? absolute.toLowerCase() : absolute
  const pending = pendingWrites.get(key)
  const next = (pending?.catch(() => undefined) ?? Promise.resolve()).then(write)
  pendingWrites.set(key, next)
  try {
    await next
  } finally {
    if (pendingWrites.get(key) === next) pendingWrites.delete(key)
  }
}

export const nativeDesignDocumentCodec = {
  extensions: Object.values(DESIGN_DOCUMENT_EXTENSIONS),
  read: async (path: string): Promise<DesignDocument> => getDesignArchiveDocument(await readArchive(path)),
  async write(path: string, document: DesignDocument): Promise<void> {
    validateDocument(document)
    checkExtension(path, document)
    await serializeWrite(path, async () => {
      const existing = await readArchive(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      const current = existing && getDesignArchiveDocument(existing).manifest
      const previous = current?.documentId === document.manifest.documentId && current.kind === document.manifest.kind
        ? existing
        : undefined
      await writeArchive(path, updateDesignArchive(document, previous))
    })
  },
  writeNew: (path: string, document: DesignDocument): Promise<void> =>
    serializeWrite(path, () => writeArchive(path, updateDesignArchive(document), true)),
  writeNewArchive: (path: string, archive: DesignArchive): Promise<void> =>
    serializeWrite(path, () => writeArchive(path, archive, true)),
  readArchive,
  writeArchive: (path: string, archive: DesignArchive): Promise<void> =>
    serializeWrite(path, () => writeArchive(path, archive))
} satisfies DesignDocumentCodec & {
  writeNew(path: string, document: DesignDocument): Promise<void>
  writeNewArchive(path: string, archive: DesignArchive): Promise<void>
  readArchive: typeof readArchive
  writeArchive: typeof writeArchive
}

export function createDesignDocumentIO(codecs: readonly DesignDocumentCodec[] = [nativeDesignDocumentCodec]) {
  const byExtension = new Map<string, DesignDocumentCodec>()
  for (const codec of codecs) {
    for (const extension of codec.extensions) {
      const key = extension.toLowerCase()
      if (!/^\.[a-z0-9]+$/.test(key) || byExtension.has(key)) {
        throw new Error(`文件格式注册无效或重复：${extension}`)
      }
      byExtension.set(key, codec)
    }
  }

  function codecFor(path: string): DesignDocumentCodec {
    const extension = extname(path).toLowerCase()
    const codec = byExtension.get(extension)
    if (!codec) throw new Error(`不支持的设计文件格式：${extension}`)
    return codec
  }

  return {
    read: (path: string) => codecFor(path).read(path),
    write: (path: string, document: DesignDocument) => codecFor(path).write(path, document)
  }
}
