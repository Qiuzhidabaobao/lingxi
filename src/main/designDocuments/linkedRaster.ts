import { availableBytes } from './localFiles'
import { inflateSync } from 'node:zlib'
import { decode } from 'jpeg-js'
import { PNG } from 'pngjs'
import type { RasterDesign } from '../../shared/rasterDesign'
import { setDesignColors } from './colors'
import { createDesignDocument } from './document'

const maxProfile = 0xffffffff
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function dimensions(width: number, height: number): void {
  if (width < 1 || height < 1 || width * height * 4 > availableBytes()) throw new Error('智能对象尺寸无效或可用内存不足')
}

function openPng(bytes: Buffer) {
  if (bytes.length < 33 || bytes.toString('ascii', 12, 16) !== 'IHDR' || bytes.readUInt32BE(8) !== 13) {
    throw new Error('PNG 图像头无效')
  }
  dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
  if (bytes[24] !== 8 || ![2, 3, 6].includes(bytes[25])) throw new Error('当前 PNG 链接仅支持 8 位 RGB、RGBA 或索引色')
  let profile: Buffer | undefined
  let srgb = false
  let customGamma = false
  let customChromaticity = false
  const srgbChromaticity = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const end = offset + 12 + length
    if (end > bytes.length) throw new Error('PNG 数据块不完整')
    const kind = bytes.toString('ascii', offset + 4, offset + 8)
    const content = bytes.subarray(offset + 8, end - 4)
    if (kind === 'acTL' || kind === 'fcTL' || kind === 'fdAT') throw new Error('动画 PNG 需要逐帧迁移')
    if (kind === 'sRGB') srgb = true
    if (kind === 'gAMA') customGamma = content.length !== 4 || content.readUInt32BE() !== 45455
    if (kind === 'cHRM') customChromaticity = content.length !== 32 ||
      srgbChromaticity.some((value, i) => content.readUInt32BE(i * 4) !== value)
    if (kind === 'iCCP') {
      const split = content.indexOf(0)
      if (profile || split < 1 || split > 79 || content[split + 1] !== 0) throw new Error('PNG ICC 配置无效')
      profile = inflateSync(content.subarray(split + 2), { maxOutputLength: Math.min(maxProfile, availableBytes()) })
    }
    // EXIF orientation semantics are preserved only when the image already has default orientation.
    if (kind === 'eXIf') verifyExifOrientation(content)
    offset = end
  }
  if (!profile && !srgb && (customGamma || customChromaticity)) throw new Error('PNG 颜色空间没有可嵌入的 ICC')
  return { ...PNG.sync.read(bytes, { checkCRC: true }), profile }
}

function verifyExifOrientation(tiff: Buffer) {
  if (tiff.length < 8) throw new Error('图像 EXIF 不完整')
  const order = tiff.toString('ascii', 0, 2)
  if (order !== 'II' && order !== 'MM') throw new Error('图像 EXIF 无效')
  const u16 = (offset: number) => order === 'II' ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset)
  const u32 = (offset: number) => order === 'II' ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset)
  const ifd = u32(4)
  if (u16(2) !== 42 || ifd + 2 > tiff.length) throw new Error('图像 EXIF 目录无效')
  const count = u16(ifd)
  if (ifd + 2 + count * 12 > tiff.length) throw new Error('图像 EXIF 条目不完整')
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12
    if (u16(entry) === 0x112 && (u16(entry + 2) !== 3 || u32(entry + 4) !== 1 || u16(entry + 8) !== 1)) {
      throw new Error('带旋转或翻转方向的链接图像无法无损迁移')
    }
  }
}

function openJpeg(bytes: Buffer) {
  const profiles = new Map<number, Buffer>()
  let profileCount = 0
  let foundFrame = false
  for (let offset = 2; offset < bytes.length;) {
    if (bytes[offset++] !== 0xff) throw new Error('JPEG 标记无效')
    while (bytes[offset] === 0xff) offset++
    const marker = bytes[offset++]
    if (marker === 0xda || marker === 0xd9) break
    if (offset + 2 > bytes.length) throw new Error('JPEG 文件不完整')
    const size = bytes.readUInt16BE(offset)
    if (size < 2 || offset + size > bytes.length) throw new Error('JPEG 段长度无效')
    const segment = bytes.subarray(offset + 2, offset + size)
    if ([0xc0, 0xc1, 0xc2].includes(marker)) {
      if (segment.length < 6 || foundFrame || segment[0] !== 8 || segment[5] !== 3) {
        throw new Error('当前 JPEG 链接仅支持 8 位三分量图像')
      }
      dimensions(segment.readUInt16BE(3), segment.readUInt16BE(1))
      foundFrame = true
    }
    if (marker === 0xe1 && segment.toString('ascii', 0, 6) === 'Exif\0\0') verifyExifOrientation(segment.subarray(6))
    if (marker === 0xe2 && segment.toString('ascii', 0, 12) === 'ICC_PROFILE\0') {
      const index = segment[12]
      const count = segment[13]
      if (!index || !count || index > count || profiles.has(index) || (profileCount && count !== profileCount)) {
        throw new Error('JPEG ICC 分段无效')
      }
      profileCount = count
      profiles.set(index, segment.subarray(14))
    }
    offset += size
  }
  if (!foundFrame || profiles.size !== profileCount) throw new Error('JPEG 帧或 ICC 数据不完整')
  const profile = profileCount ? Buffer.concat([...profiles].sort((a, b) => a[0] - b[0]).map(([, data]) => data)) : undefined
  if (profile && profile.length > maxProfile) throw new Error('JPEG ICC 过大')
  const decoded = decode(bytes, { useTArray: true, tolerantDecoding: false, maxResolutionInMP: availableBytes()/4e6, maxMemoryUsageInMB: availableBytes()/1024**2 })
  return { ...decoded, profile }
}

export function decodeLinkedRaster(bytes: Buffer, documentId: string, name: string) {
  const png = bytes.subarray(0, 8).equals(pngSignature)
  const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8
  if (!png && !jpeg) throw new Error('智能对象内容必须是 PSD／PSB／PNG／JPEG')
  const { width, height, data, profile } = png ? openPng(bytes) : openJpeg(bytes)
  dimensions(width, height)
  if (data.length !== width * height * 4) throw new Error('图像像素解码不完整')
  const raster: RasterDesign = { format: 'lingxi.raster', version: 1, pixelFormat: 'rgba8',
    width, height, layers: [{ id: '1', parentId: '', type: 'pixels', visible: true, opacity: 1,
      order: 0, name, pixels: 'layer/1/pixels', bounds: { x: 0, y: 0, width, height } }] }
  const document = createDesignDocument({ kind: 'raster', documentId, schemaVersion: 1 }, new Map([
    ['document', Buffer.from(JSON.stringify(raster))], ['layer/1/pixels', data]
  ]))
  return profile ? setDesignColors(document, { version: 1, palettes: [],
    profiles: [{ id: 'source-rgb', name: '图像嵌入 ICC', model: 'rgb' }], workingProfileIds: { rgb: 'source-rgb' }
  }, new Map([['source-rgb', profile]])) : document
}
