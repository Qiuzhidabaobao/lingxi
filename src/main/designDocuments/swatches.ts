import { randomUUID } from 'node:crypto'
import type { ColorPalette, ProcessColor, SpotColor } from '../../shared/designColors'
import { readDesignColors, setDesignColors } from './colors'
import type { DesignDocument } from './document'

export interface SwatchImportOptions {
  format: 'ase' | 'aco'
  name: string
  /** Declare the source library explicitly for user-supplied Pantone or other catalogues. */
  library?: SpotColor['library']
  /** Zero-based colour record index. Supplies data for legacy opaque custom ACO records. */
  spotDefinitions?: ReadonlyMap<number, Pick<SpotColor, 'code' | 'alternate'>>
}

interface SwatchRecord {
  index: number
  name?: string
  color?: ProcessColor
  spot?: boolean
}

interface SwatchGroup {
  name: string
  records: SwatchRecord[]
}

const MAX_SWATCH_BYTES = 8 * 1024 * 1024
const MAX_RECORDS = 20_000

class Reader {
  private offset = 0

  constructor(private readonly data: Buffer) {}

  get remaining(): number { return this.data.length - this.offset }

  take(length: number): Buffer {
    if (length > this.remaining) throw new Error('色板文件条目不完整')
    const bytes = this.data.subarray(this.offset, this.offset + length)
    this.offset += length
    return bytes
  }

  u16(): number { return this.take(2).readUInt16BE() }
  u32(): number { return this.take(4).readUInt32BE() }
  float(): number { return this.take(4).readFloatBE() }
  signature(): string { return this.take(4).toString('latin1') }

  name(length: number): string {
    const utf16 = Buffer.from(this.take(length * 2)).swap16().toString('utf16le')
    return utf16.replace(/\0+$/, '').trim()
  }
}

const rgb = (red: number, green: number, blue: number): ProcessColor =>
  ({ model: 'rgb', channels: [red, green, blue] })

function parseAse(reader: Reader, name: string): SwatchGroup[] {
  if (reader.signature() !== 'ASEF' || reader.u16() !== 1 || reader.u16() !== 0) {
    throw new Error('不支持的 ASE 色板版本')
  }
  const count = reader.u32()
  if (count > MAX_RECORDS) throw new Error('ASE 色板条目过多')
  const root: SwatchGroup = { name, records: [] }
  const groups = [root]
  const stack = [root]
  let index = 0
  for (let entry = 0; entry < count; entry++) {
    const type = reader.u16()
    const block = new Reader(reader.take(reader.u32()))
    switch (type) {
      case 0xc001: {
        const group = { name: block.name(block.u16()) || name, records: [] }
        stack.push(group)
        groups.push(group)
        break
      }
      case 0xc002:
        if (stack.length === 1) throw new Error('ASE 色组结束标记无效')
        stack.pop()
        break
      case 1: {
        const record: SwatchRecord = { index: index++, name: block.name(block.u16()) }
        switch (block.signature()) {
          case 'RGB ': record.color = rgb(block.float() * 255, block.float() * 255, block.float() * 255); break
          case 'CMYK':
            record.color = { model: 'cmyk', channels: [
              block.float() * 100, block.float() * 100, block.float() * 100, block.float() * 100
            ] }
            break
          case 'LAB ': record.color = { model: 'lab', channels: [block.float() * 100, block.float(), block.float()] }; break
          case 'Gray': {
            const gray = block.float() * 255
            record.color = rgb(gray, gray, gray)
            break
          }
        }
        if (record.color) {
          const type = block.u16()
          if (type > 2 || block.remaining) throw new Error('ASE 色样类型或长度无效')
          record.spot = type === 1
          // Float32 can round the normalized upper bound slightly on some exporters.
          const limits = record.color.model === 'rgb' ? [[0, 255], [0, 255], [0, 255]]
            : record.color.model === 'lab' ? [[0, 100], [-128, 127], [-128, 127]]
              : [[0, 100], [0, 100], [0, 100], [0, 100]]
          record.color.channels.forEach((value, channel, channels) => {
            const [min, max] = limits[channel]
            if (!Number.isFinite(value) || value < min - 0.0001 || value > max + 0.0001) {
              throw new Error('ASE 色样分量超出范围')
            }
            channels[channel] = Math.max(min, Math.min(max, value))
          })
        }
        stack[stack.length - 1].records.push(record)
        break
      }
    }
  }
  if (stack.length !== 1 || reader.remaining) throw new Error('ASE 色板分组或总长度无效')
  return groups
}

function acoColor(record: Buffer): ProcessColor | undefined {
  const model = record.readUInt16BE(0)
  const [a, b, c, d] = [2, 4, 6, 8].map(offset => record.readUInt16BE(offset))
  switch (model) {
    case 0: return rgb(a / 257, b / 257, c / 257)
    case 1: {
      const hue = a / 65535 * 6
      const saturation = b / 65535
      const value = c / 65535
      const channel = (offset: number) => {
        const sector = (offset + hue) % 6
        return 255 * value * (1 - saturation * Math.max(0, Math.min(sector, 4 - sector, 1)))
      }
      return rgb(channel(5), channel(3), channel(1))
    }
    case 2: return { model: 'cmyk', channels: [
      (65535 - a) / 655.35, (65535 - b) / 655.35, (65535 - c) / 655.35, (65535 - d) / 655.35
    ] }
    case 7: return { model: 'lab', channels: [a / 100, record.readInt16BE(4) / 100, record.readInt16BE(6) / 100] }
    case 8: return rgb(a * 0.0255, a * 0.0255, a * 0.0255)
    // Custom vendor colour identifiers are opaque in Adobe's specification.
    default: return undefined
  }
}

function acoSection(reader: Reader, version: number): SwatchRecord[] {
  if (version !== 1 && version !== 2) throw new Error('不支持的 ACO 色板版本')
  const count = reader.u16()
  if (count > MAX_RECORDS) throw new Error('ACO 色板条目过多')
  const records: SwatchRecord[] = []
  for (let index = 0; index < count; index++) {
    const bytes = reader.take(10)
    const name = version === 2 ? reader.name(reader.u32()) : undefined
    records.push({ index, name, color: acoColor(bytes) })
  }
  return records
}

function parseAco(reader: Reader, name: string): SwatchGroup[] {
  const version = reader.u16()
  let records = acoSection(reader, version)
  if (version === 1 && reader.remaining) {
    if (reader.u16() !== 2) throw new Error('ACO 附加色板版本无效')
    records = acoSection(reader, 2)
  }
  if (reader.remaining) throw new Error('ACO 色板总长度无效')
  return [{ name, records }]
}

export function parseDesignSwatches(input: Uint8Array, options: SwatchImportOptions) {
  if (options.format !== 'ase' && options.format !== 'aco') throw new Error('不支持的色板格式')
  if (input.byteLength > MAX_SWATCH_BYTES) throw new Error('色板文件超过大小上限')
  const reader = new Reader(Buffer.from(input.buffer, input.byteOffset, input.byteLength))
  const groups = options.format === 'ase' ? parseAse(reader, options.name) : parseAco(reader, options.name)
  const palettes: ColorPalette[] = []
  const skipped: { index: number; name: string; reason: 'unsupported-color' | 'missing-spot-code' }[] = []
  const usedDefinitions = new Set<number>()
  for (const group of groups) {
    const swatches: ColorPalette['swatches'] = []
    for (const record of group.records) {
      const name = record.name || `色样 ${record.index + 1}`
      const definition = options.spotDefinitions?.get(record.index)
      if (definition) usedDefinitions.add(record.index)
      const alternate = definition?.alternate ?? record.color
      const isSpot = Boolean(definition || options.library || record.spot)
      const code = definition?.code ?? record.name
      if (!alternate) {
        skipped.push({ index: record.index, name, reason: 'unsupported-color' })
      } else if (isSpot && !code) {
        skipped.push({ index: record.index, name, reason: 'missing-spot-code' })
      } else {
        const color: ProcessColor | SpotColor = isSpot && code ? {
          model: 'spot',
          library: options.library ?? { provider: 'custom', name: options.name },
          code,
          alternate
        } : alternate
        swatches.push({ id: randomUUID(), name, color })
      }
    }
    if (swatches.length) palettes.push({ id: randomUUID(), name: group.name, swatches })
  }
  if (usedDefinitions.size !== (options.spotDefinitions?.size ?? 0)) throw new Error('专色定义引用了不存在的色样')
  return { palettes, skipped }
}

/** Import without replacing existing palettes or changing assigned working profiles. */
export function importDesignSwatches(document: DesignDocument, input: Uint8Array, options: SwatchImportOptions) {
  const result = parseDesignSwatches(input, options)
  if (!result.palettes.length) return { ...result, document }
  const previous = readDesignColors(document)
  const colors = previous?.data ?? { version: 1 as const, palettes: [], profiles: [] }
  return {
    ...result,
    document: setDesignColors(document, { ...colors, palettes: [...colors.palettes, ...result.palettes] })
  }
}
