import { createReadStream, type ReadStream } from 'fs'
import { stat } from 'fs/promises'
import { Open, type UnzipDirectory, type UnzipFile } from 'unzipper'

export async function openZipFile(path: string): Promise<UnzipDirectory> {
  const directoryReads = new Set<ReadStream>()
  let readingDirectory = true
  const entryInput: { stream?: ReadStream } = {}
  try {
    const archive = await Open.custom({
      async size() { return (await stat(path)).size },
      stream(start, length) {
        const input = createReadStream(path, { start, end: length ? start + length - 1 : undefined })
        if (readingDirectory) directoryReads.add(input)
        else entryInput.stream = input
        return input
      }
    })
    for (const entry of archive.files) {
      const originalStream = entry.stream.bind(entry)
      entry.stream = (password) => {
        // unzipper 同步打开源文件流，超限时也需要关闭源文件。
        const output = originalStream(password)
        const input = entryInput.stream
        delete entryInput.stream
        output.once('close', () => input?.destroy())
        return output
      }
    }
    return archive
  } finally {
    readingDirectory = false
    for (const input of directoryReads) input.destroy()
  }
}

export async function readZipEntry(entry: UnzipFile, maxBytes: number): Promise<Buffer> {
  if (entry.uncompressedSize > maxBytes) throw new Error('ZIP 条目声明大小超过上限')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of entry.stream()) {
    size += chunk.length
    if (size > maxBytes || size > entry.uncompressedSize) {
      throw new Error('ZIP 条目的实际大小超过上限或声明大小')
    }
    chunks.push(chunk)
  }
  if (size !== entry.uncompressedSize) throw new Error('ZIP 条目大小不符')
  return Buffer.concat(chunks, size)
}
