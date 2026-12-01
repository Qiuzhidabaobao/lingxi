// 渲染端快捷键工具：录制、显示、匹配。主进程注册全局快捷键时复用 shared 的规整逻辑。
import {
  CANVAS_SHORTCUT_DEFINITIONS,
  normalizeCanvasShortcut
} from '@shared/canvasShortcuts'
import type { CanvasShortcutAction } from '@shared/types'

const MODIFIER_KEYS = new Set([
  'Control',
  'Ctrl',
  'Shift',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Dead'
])

const NAMED_EVENT_KEYS: Record<string, string> = {
  ' ': 'Space',
  Spacebar: 'Space',
  Esc: 'Escape',
  Escape: 'Escape',
  Enter: 'Enter',
  Return: 'Enter',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Del: 'Delete',
  Insert: 'Insert',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'ArrowUp',
  ArrowDown: 'ArrowDown',
  ArrowLeft: 'ArrowLeft',
  ArrowRight: 'ArrowRight',
  Up: 'ArrowUp',
  Down: 'ArrowDown',
  Left: 'ArrowLeft',
  Right: 'ArrowRight'
}

/** 把 KeyboardEvent.key 转成 accelerator 里的键名；纯修饰键 / 不支持返回 null。 */
export function keyTokenFromEvent(event: KeyboardEvent): string | null {
  const key = event.key
  if (!key || MODIFIER_KEYS.has(key)) return null
  const named = NAMED_EVENT_KEYS[key]
  if (named) return named
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(key)) return key.toUpperCase()
  if (key.length === 1) return key.toUpperCase()
  return null
}

/** 录制：把当前按键事件转成 Ctrl+Shift+Z 这种形式。 */
export function acceleratorFromEvent(event: KeyboardEvent): string | null {
  const token = keyTokenFromEvent(event)
  if (!token) return null
  const parts = [
    event.ctrlKey ? 'Ctrl' : '',
    event.altKey ? 'Alt' : '',
    event.shiftKey ? 'Shift' : '',
    event.metaKey ? 'Meta' : ''
  ].filter(Boolean)
  return normalizeCanvasShortcut([...parts, token].join('+'))
}

/** 匹配：Ctrl 在 Windows / macOS 上都接受 Ctrl 或 Cmd；Meta 单独匹配 Win / Cmd。 */
export function matchesCanvasShortcut(event: KeyboardEvent, accelerator: string): boolean {
  const normalized = normalizeCanvasShortcut(accelerator)
  if (!normalized) return false
  const parts = normalized.split('+')
  const key = parts.pop()
  if (!key) return false
  const hasCtrl = parts.includes('Ctrl')
  const hasAlt = parts.includes('Alt')
  const hasShift = parts.includes('Shift')
  const hasMeta = parts.includes('Meta')
  const ctrlPressed = event.ctrlKey || (hasCtrl && event.metaKey)
  if (hasCtrl !== ctrlPressed) return false
  if (hasMeta && !event.metaKey) return false
  if (!hasMeta && event.metaKey && !hasCtrl) return false
  if (hasAlt !== event.altKey) return false
  if (hasShift !== event.shiftKey) return false
  return keyTokenFromEvent(event) === key
}

/** 设置页展示用的可读形式：Ctrl + Shift + Z。 */
export function formatCanvasShortcut(accelerator: string): string {
  const normalized = normalizeCanvasShortcut(accelerator)
  return normalized ? normalized.split('+').join(' + ') : accelerator
}

export function canvasShortcutLabel(action: CanvasShortcutAction): string {
  return CANVAS_SHORTCUT_DEFINITIONS.find((item) => item.action === action)?.label ?? action
}
