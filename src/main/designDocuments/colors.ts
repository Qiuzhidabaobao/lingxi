import type { ColorProfile, DesignColorData, ProcessColor } from '../../shared/designColors'
import { digest, MAX_MANIFEST_BYTES, parseManifest, type DesignDocument } from './document'

const COLORS = 'color/palettes'
const ICC_PREFIX = 'color/icc/'
const MAX_PROFILE_BYTES = 0xffffffff // ICC header stores its byte length as uint32
const profileKey = (id: string): string => ICC_PREFIX + id
const isLabel = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 250
const isId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(value)
const inRange = (value: unknown, minimum: number, maximum: number): boolean =>
  typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum

function validProfileReference(id: unknown, model: ColorProfile['model'], profiles: ReadonlyMap<string, ColorProfile>): boolean {
  return id === undefined || (isId(id) && profiles.get(id)?.model === model)
}

function validProcessColor(color: ProcessColor, profiles: ReadonlyMap<string, ColorProfile>): boolean {
  if (!color || !Array.isArray(color.channels)) return false
  if (color.model === 'lab') {
    return color.channels.length === 3 && inRange(color.channels[0], 0, 100) &&
      inRange(color.channels[1], -128, 127) && inRange(color.channels[2], -128, 127)
  }
  if (color.model !== 'rgb' && color.model !== 'cmyk') return false
  const [count, maximum] = color.model === 'rgb' ? [3, 255] : [4, 100]
  return color.channels.length === count &&
    Array.from(color.channels).every(channel => inRange(channel, 0, maximum)) &&
    validProfileReference(color.profileId, color.model, profiles)
}

function validateColors(
  value: unknown,
  profileBytes: ReadonlyMap<string, Uint8Array>
): DesignColorData {
  const data = value as DesignColorData | null
  if (data?.version !== 1 || !Array.isArray(data.palettes) || !Array.isArray(data.profiles)) {
    throw new Error('色板格式无效或版本不受支持')
  }

  const profiles = new Map<string, ColorProfile>()
  for (const profile of data.profiles) {
    if (!profile || !isId(profile.id) || !isLabel(profile.name) || profiles.has(profile.id) ||
        (profile.model !== 'rgb' && profile.model !== 'cmyk')) throw new Error('ICC 配置记录无效')
    const bytes = profileBytes.get(profile.id)
    const header = bytes && Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 128))
    if (!bytes || !header || bytes.byteLength < 132 || bytes.byteLength > MAX_PROFILE_BYTES ||
        header.readUInt32BE(0) !== bytes.byteLength || header.toString('ascii', 36, 40) !== 'acsp' ||
        header.toString('ascii', 16, 20) !== (profile.model === 'rgb' ? 'RGB ' : 'CMYK')) {
      throw new Error(`ICC 文件缺失或色彩空间不匹配：${profile.name}`)
    }
    profiles.set(profile.id, profile)
  }
  if (profileBytes.size !== profiles.size) throw new Error('存在未声明的 ICC 配置文件')
  const working = data.workingProfileIds
  if (working !== undefined && (!working || typeof working !== 'object' || Array.isArray(working) ||
      !validProfileReference(working.rgb, 'rgb', profiles) || !validProfileReference(working.cmyk, 'cmyk', profiles))) {
    throw new Error('文档工作色彩配置不匹配')
  }

  const palettes = new Set<string>()
  const swatches = new Set<string>()
  for (const palette of data.palettes) {
    if (!palette || !isId(palette.id) || !isLabel(palette.name) || palettes.has(palette.id) ||
        !Array.isArray(palette.swatches)) throw new Error('色板记录无效')
    palettes.add(palette.id)
    for (const swatch of palette.swatches) {
      if (!swatch || !isId(swatch.id) || !isLabel(swatch.name) || swatches.has(swatch.id)) {
        throw new Error('色板包含重复或无效的色样')
      }
      swatches.add(swatch.id)
      const color = swatch.color
      if (color?.model === 'spot') {
        if (!isLabel(color.library?.provider) || !isLabel(color.library.name) || !isLabel(color.code) ||
            (color.library.version !== undefined && !isLabel(color.library.version)) ||
            (color.tint !== undefined && !inRange(color.tint, 0, 100)) ||
            !validProcessColor(color.alternate, profiles)) throw new Error(`专色记录无效：${swatch.name}`)
      } else if (!validProcessColor(color, profiles)) {
        throw new Error(`颜色分量或配置引用无效：${swatch.name}`)
      }
    }
  }
  return data
}

function colorParts(document: DesignDocument) {
  const profiles = new Map<string, Buffer>()
  let palette: Buffer | undefined
  for (const part of document.manifest.parts) {
    if (part.key !== COLORS && !part.key.startsWith(ICC_PREFIX)) continue
    const bytes = document.blobs.get(part.sha256)
    if (!bytes) throw new Error('色板或 ICC 分块缺失')
    if (part.key === COLORS) palette = bytes
    else profiles.set(part.key.slice(ICC_PREFIX.length), bytes)
  }
  return { palette, profiles }
}

/** Read the palettes and profile bytes of this revision. Uncoloured legacy documents return undefined. */
export function readDesignColors(document: DesignDocument) {
  const { palette, profiles } = colorParts(document)
  if (!palette && !profiles.size) return undefined
  if (!palette || palette.length > MAX_MANIFEST_BYTES) throw new Error('色板数据缺失或超过上限')
  return { data: validateColors(JSON.parse(palette.toString('utf8')), profiles), profiles }
}

/** Return a new document revision with independent, content-addressed colour metadata. */
export function setDesignColors(
  document: DesignDocument,
  colors: DesignColorData,
  profiles?: ReadonlyMap<string, Uint8Array>
): DesignDocument {
  const bytes = profiles ?? colorParts(document).profiles
  validateColors(colors, bytes)
  const palette = Buffer.from(JSON.stringify(colors))
  if (palette.length > MAX_MANIFEST_BYTES) throw new Error('色板数据超过大小上限')
  const parts = document.manifest.parts.filter(part => part.key !== COLORS && !part.key.startsWith(ICC_PREFIX))
  const blobs = new Map<string, Buffer>()
  for (const part of parts) {
    const blob = document.blobs.get(part.sha256)
    if (!blob) throw new Error('设计文档分块缺失')
    blobs.set(part.sha256, blob)
  }
  const additions = new Map<string, Buffer>([[COLORS, palette]])
  for (const [id, profile] of bytes) additions.set(profileKey(id), Buffer.from(profile))
  for (const [key, blob] of additions) {
    const sha256 = digest(blob)
    parts.push({ key, sha256, size: blob.length })
    blobs.set(sha256, blob)
  }
  return { manifest: parseManifest({ ...document.manifest, parts }), blobs }
}
