import type { ProcessColor } from '../../shared/designColors'
import { readDesignColors, setDesignColors } from './colors'
import type { DesignDocument } from './document'

export type IccColorSpace =
  | { model: 'rgb'; profile?: Uint8Array }
  | { model: 'cmyk'; profile: Uint8Array }
  | { model: 'lab' }

export interface IccConversionOptions {
  intent?: 'perceptual' | 'relative-colorimetric' | 'saturation' | 'absolute-colorimetric'
  blackPointCompensation?: boolean
  /** Bundled hosts may supply the packaged engine bytes. Node resolves the installed WASM by default. */
  wasmBinary?: Uint8Array
}

const INTENTS = {
  perceptual: 0,
  'relative-colorimetric': 1,
  saturation: 2,
  'absolute-colorimetric': 3
} as const

const MAX_PROFILE_BYTES = 0xffffffff // ICC header stores its byte length as uint32
const LIMITS = {
  rgb: [[0, 255], [0, 255], [0, 255]],
  cmyk: [[0, 100], [0, 100], [0, 100], [0, 100]],
  lab: [[0, 100], [-128, 127], [-128, 127]]
} as const

type LcmsModule = typeof import('lcms-wasm')
type Engine = Awaited<ReturnType<LcmsModule['instantiate']>>

let enginePromise: Promise<{ cms: Engine; blackPointFlag: number }> | undefined

function getEngine(wasmBinary?: Uint8Array) {
  enginePromise ??= import('lcms-wasm')
    .then(async module => ({
      cms: await module.instantiate(wasmBinary ? { wasmBinary } : undefined),
      blackPointFlag: module.cmsFLAGS_BLACKPOINTCOMPENSATION
    }))
    .catch(error => {
      enginePromise = undefined
      throw error
    })
  return enginePromise
}

function openProfile(cms: Engine, space: IccColorSpace): number {
  if (space.model === 'lab') {
    const lab = cms.cmsCreateLab4Profile()
    if (!lab) throw new Error('无法创建 D50 Lab 配置')
    return lab
  }
  const profile = space.profile
  if ((!profile && space.model === 'cmyk') || (profile &&
      (profile.byteLength < 132 || profile.byteLength > MAX_PROFILE_BYTES))) {
    throw new Error('ICC 配置缺失或大小无效')
  }
  const handle = profile ? cms.cmsOpenProfileFromMem(profile, profile.byteLength) : cms.cmsCreate_sRGBProfile()
  if (!handle) throw new Error('无法打开 ICC 配置')
  if (cms.cmsGetColorSpaceASCII(handle) !== (space.model === 'rgb' ? 'RGB' : 'CMYK')) {
    cms.cmsCloseProfile(handle)
    throw new Error('ICC 配置与色彩空间不匹配')
  }
  return handle
}

/** Converts process colours in a batch. An RGB endpoint without a profile explicitly uses sRGB. */
export async function convertIccColors(
  colors: readonly ProcessColor[],
  source: IccColorSpace,
  target: IccColorSpace,
  options: IccConversionOptions = {}
): Promise<ProcessColor[]> {
  if (!colors.length) return []
  if (colors.length > 20_000) throw new Error('单次 ICC 转换的色样过多')
  const inputLimits = LIMITS[source.model]
  const intent = INTENTS[options.intent ?? 'relative-colorimetric']
  if (typeof intent !== 'number') throw new Error('ICC 渲染意图无效')
  const input = new Float32Array(colors.length * inputLimits.length)
  for (let i = 0; i < colors.length; i++) {
    const color = colors[i]
    if (color.model !== source.model || color.channels.length !== inputLimits.length) {
      throw new Error('颜色与源色彩空间不匹配')
    }
    for (const [channel, [min, max]] of inputLimits.entries()) {
      const value = color.channels[channel]
      if (!Number.isFinite(value) || value < min || value > max) throw new Error('颜色分量超出范围')
      input[i * inputLimits.length + channel] = source.model === 'rgb' ? value / 255 : value
    }
  }

  const { cms, blackPointFlag } = await getEngine(options.wasmBinary)
  const inputProfile = openProfile(cms, source)
  let outputProfile = 0
  let transform = 0
  try {
    outputProfile = openProfile(cms, target)
    const inputFormat = cms.cmsFormatterForColorspaceOfProfile(inputProfile, 4, 1)
    const outputFormat = cms.cmsFormatterForColorspaceOfProfile(outputProfile, 4, 1)
    transform = cms.cmsCreateTransform(inputProfile, inputFormat, outputProfile, outputFormat, intent,
      options.blackPointCompensation ? blackPointFlag : 0)
    if (!transform) throw new Error('无法用指定 ICC 配置建立颜色转换')
    const output = cms.cmsDoTransform(transform, input, colors.length)
    const limits = LIMITS[target.model]
    return colors.map((_, index): ProcessColor => {
      const channels = limits.map(([min, max], channel) => {
        const value = output[index * limits.length + channel] * (target.model === 'rgb' ? 255 : 1)
        if (!Number.isFinite(value)) throw new Error('ICC 转换返回无效颜色')
        return Math.max(min, Math.min(max, value))
      })
      switch (target.model) {
        case 'rgb': return { model: 'rgb', channels: [channels[0], channels[1], channels[2]] }
        case 'cmyk': return { model: 'cmyk', channels: [channels[0], channels[1], channels[2], channels[3]] }
        case 'lab': return { model: 'lab', channels: [channels[0], channels[1], channels[2]] }
      }
    })
  } finally {
    if (transform) cms.cmsDeleteTransform(transform)
    if (outputProfile) cms.cmsCloseProfile(outputProfile)
    cms.cmsCloseProfile(inputProfile)
  }
}

/** Convert one document palette to an embedded profile. Spot swatches retain their identity and alternate. */
export async function convertDesignPalette(
  document: DesignDocument,
  paletteId: string,
  targetProfileId: string,
  options: IccConversionOptions & { assumeSrgb?: boolean } = {}
): Promise<DesignDocument> {
  const stored = readDesignColors(document)
  const palette = stored?.data.palettes.find(item => item.id === paletteId)
  const targetProfile = stored?.data.profiles.find(item => item.id === targetProfileId)
  if (!stored || !palette || !targetProfile) throw new Error('找不到色板或目标 ICC 配置')
  const profile = stored.profiles.get(targetProfileId)!
  const target = { model: targetProfile.model, profile }
  const swatches = [...palette.swatches]
  const groups = new Map<string, { source: IccColorSpace; indexes: number[]; colors: ProcessColor[] }>()
  for (const [index, { color }] of swatches.entries()) {
    if (color.model === 'spot') continue
    let source: IccColorSpace = { model: 'lab' }
    let key = 'lab'
    if (color.model !== 'lab') {
      const id = color.profileId ?? stored.data.workingProfileIds?.[color.model]
      const bytes = id && stored.profiles.get(id)
      if (bytes) {
        source = { model: color.model, profile: bytes }
        key = `profile/${id}`
      } else if (color.model === 'rgb' && options.assumeSrgb) {
        source = { model: 'rgb' }
        key = 'srgb'
      } else {
        throw new Error(`色样缺少源 ICC 配置：${swatches[index].name}`)
      }
    }
    const group = groups.get(key) ?? { source, indexes: [], colors: [] }
    group.indexes.push(index)
    group.colors.push(color)
    groups.set(key, group)
  }
  for (const group of groups.values()) {
    const converted = await convertIccColors(group.colors, group.source, target, options)
    for (const [i, index] of group.indexes.entries()) {
      const color = converted[i]
      if (color.model === 'lab') throw new Error('目标 ICC 必须是 RGB 或 CMYK')
      swatches[index] = { ...swatches[index], color: { ...color, profileId: targetProfileId } }
    }
  }
  return setDesignColors(document, {
    ...stored.data,
    palettes: stored.data.palettes.map(item => item.id === paletteId ? { ...item, swatches } : item)
  })
}
