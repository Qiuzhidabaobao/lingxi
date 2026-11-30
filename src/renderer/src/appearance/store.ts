import { create } from 'zustand'
import { persist } from 'zustand/middleware'

/** 背景透明时的处理方式：保持半透明 / 叠一层颜色 */
export type OverlayMode = 'none' | 'color'
/** 左侧栏文字颜色模式：自动对比 / 自定义 */
export type SidebarTextMode = 'auto' | 'custom'

export interface AppearanceState {
  /** 自定义背景图（dataURL），null 表示未设置 */
  bgImage: string | null
  /** 背景图透明度 0..1，默认 1（不透明） */
  bgImageOpacity: number
  /** 透明度小于 100% 时的处理方式 */
  overlay: OverlayMode
  /** 叠加层颜色 */
  overlayColor: string
  /** 左侧栏背景色 */
  sidebarColor: string
  /** 左侧栏文字颜色模式 */
  sidebarTextMode: SidebarTextMode
  /** 自定义左侧栏文字颜色 */
  sidebarTextColor: string
  /** 项目选择框边框颜色 */
  selectBorderColor: string
  /** 主界面内容区背景色，默认纯白 */
  contentBgColor: string
  setBgImage: (bgImage: string | null) => void
  setBgImageOpacity: (opacity: number) => void
  setOverlay: (overlay: OverlayMode) => void
  setOverlayColor: (color: string) => void
  setSidebarColor: (color: string) => void
  setSidebarTextMode: (mode: SidebarTextMode) => void
  setSidebarTextColor: (color: string) => void
  setSelectBorderColor: (color: string) => void
  setContentBgColor: (color: string) => void
  reset: () => void
}

/** 外观配置（不含 setter），用于默认值与 reset */
export type AppearanceSettings = Pick<
  AppearanceState,
  | 'bgImage'
  | 'bgImageOpacity'
  | 'overlay'
  | 'overlayColor'
  | 'sidebarColor'
  | 'sidebarTextMode'
  | 'sidebarTextColor'
  | 'selectBorderColor'
  | 'contentBgColor'
>

export const appearanceDefaults: AppearanceSettings = {
  bgImage: null,
  bgImageOpacity: 1,
  overlay: 'none',
  overlayColor: '#ffffff',
  // 默认整页纯白：左侧栏、顶栏、内容区都是白色
  sidebarColor: '#ffffff',
  sidebarTextMode: 'auto',
  sidebarTextColor: '#ffffff',
  selectBorderColor: '#d9d9d9',
  contentBgColor: '#ffffff'
}

interface Rgb {
  r: number
  g: number
  b: number
}

/** 解析 3/6/8 位十六进制颜色（# 可省略），失败返回 null */
function parseHex(input: string): Rgb | null {
  if (typeof input !== 'string') return null
  const match = /^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(input.trim())
  if (!match) return null
  let hex = match[1]
  if (hex.length === 3) {
    hex = hex
      .split('')
      .map((c) => c + c)
      .join('')
  }
  if (hex.length === 8) hex = hex.slice(0, 6)
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16)
  }
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0')
}

/** 每个 RGB 通道 × factor 后转回十六进制字符串 */
export function darken(color: string, factor: number): string {
  const rgb = parseHex(color)
  if (!rgb) return '#ffffff'
  return `#${toHexChannel(rgb.r * factor)}${toHexChannel(rgb.g * factor)}${toHexChannel(
    rgb.b * factor
  )}`
}

/**
 * 根据背景色计算可读的文字颜色：
 * 解析 hex → 相对亮度（0.2126R + 0.7152G + 0.0722B，通道归一化到 0-255），
 * 极浅（>200，例如纯白）用深色正文 #1f2329；
 * 偏亮（>140）时返回该颜色每通道 ×0.5 的「颜色 + 50% 黑」，否则返回白色。
 */
export function contrastTextFor(bg: string): string {
  const rgb = parseHex(bg)
  if (!rgb) return '#ffffff'
  const luminance = 0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b
  if (luminance > 200) return '#1f2329'
  return luminance > 140 ? darken(bg, 0.5) : '#ffffff'
}

export const useAppearanceStore = create<AppearanceState>()(
  persist(
    (set) => ({
      ...appearanceDefaults,
      setBgImage: (bgImage) => set({ bgImage }),
      setBgImageOpacity: (opacity) =>
        set({ bgImageOpacity: Math.min(1, Math.max(0, Number(opacity) || 0)) }),
      setOverlay: (overlay) => set({ overlay }),
      setOverlayColor: (overlayColor) => set({ overlayColor }),
      setSidebarColor: (sidebarColor) => set({ sidebarColor }),
      setSidebarTextMode: (sidebarTextMode) => set({ sidebarTextMode }),
      setSidebarTextColor: (sidebarTextColor) => set({ sidebarTextColor }),
      setSelectBorderColor: (selectBorderColor) => set({ selectBorderColor }),
      setContentBgColor: (contentBgColor) => set({ contentBgColor }),
      reset: () => set({ ...appearanceDefaults })
    }),
    {
      name: 'dfm-appearance'
    }
  )
)
