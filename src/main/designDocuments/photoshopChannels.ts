import { inflateSync } from 'node:zlib'
import type { LayerRawDataChannel } from 'ag-psd'

function decodePackBits(input: Buffer, width: number, height: number, large: boolean): Buffer {
  const stride = large ? 4 : 2
  let end = height * stride
  if (end > input.length) throw new Error('RLE 行索引不完整')
  const result = Buffer.alloc(width * height)
  for (let row = 0; row < height; row++) {
    let start = end
    end += large ? input.readUInt32BE(row * stride) : input.readUInt16BE(row * stride)
    if (end > input.length) throw new Error('RLE 数据行不完整')
    const limit = (row + 1) * width
    let output = row * width
    while (start < end) {
      const code = input.readInt8(start++)
      if (code === -128) continue
      const count = code < 0 ? 1 - code : code + 1
      const consumed = code < 0 ? 1 : count
      if (output + count > limit || start + consumed > end) throw new Error('RLE 行解码长度不符')
      if (code < 0) result.fill(input[start], output, output + count)
      else input.copy(result, output, start, start + count)
      start += consumed
      output += count
    }
    if (output !== limit) throw new Error('RLE 行宽不符')
  }
  if (end !== input.length) throw new Error('RLE 通道有剩余数据')
  return result
}

/** Decode Photoshop channel bytes in their original big-endian sample layout. */
export function decodePhotoshopChannel(channel: LayerRawDataChannel, width: number, height: number, large: boolean, bytesPerSample = 1): Buffer {
  if (!channel.data) throw new Error('缺少 Photoshop 通道')
  const rowBytes = width * bytesPerSample
  const size = rowBytes * height
  const input = Buffer.from(channel.data.buffer, channel.data.byteOffset, channel.data.byteLength)
  if (channel.compression === 1) return decodePackBits(input, rowBytes, height, large)
  if (channel.compression !== 0 && channel.compression !== 2 && channel.compression !== 3) throw new Error('未知 Photoshop 通道压缩方式')
  const output = channel.compression === 0 ? input : inflateSync(input, { maxOutputLength: size })
  if (output.length !== size) throw new Error('Photoshop 通道长度不符')
  if (channel.compression === 3) {
    for (let y = 0; y < height; y++) {
      const start = y * rowBytes
      if (bytesPerSample === 2) {
        for (let x = start + 2; x < start + rowBytes; x += 2) {
          output.writeUInt16BE((output.readUInt16BE(x) + output.readUInt16BE(x - 2)) & 0xffff, x)
        }
      } else {
        for (let x = start + 1; x < start + rowBytes; x++) output[x] += output[x - 1]
      }
    }
    if (bytesPerSample === 4) {
      const interleaved = Buffer.allocUnsafe(output.length)
      for (let row = 0; row < height; row++) {
        const start = row * rowBytes
        for (let x = 0; x < width; x++) {
          for (let byte = 0; byte < 4; byte++) interleaved[start + x * 4 + byte] = output[start + byte * width + x]
        }
      }
      return interleaved
    }
  }
  return output
}
