// 无限画布快捷键的共享契约：主进程注册全局快捷键、渲染端匹配按键、设置页录制都读这里，
// 避免三处各写一份默认值导致改一处漏一处。
import type {
  CanvasShortcutAction,
  CanvasShortcutDefinition,
  CanvasShortcutMap
} from './types'

/** 设置页分组展示顺序与标题。 */
export const CANVAS_SHORTCUT_GROUPS = [
  { id: 'canvas', label: '无限画布', description: '画布内的编辑、放置与元素操作' },
  { id: 'view', label: '画布视图', description: '缩放画布与恢复视窗' },
  { id: 'screenshot', label: '截图', description: '截图入口与覆盖层确认' },
  { id: 'general', label: '通用', description: '取消当前操作 / 退出编辑' }
] as const

/** 设置页按顺序展示的定义；global=true 的动作会注册到系统级。 */
export const CANVAS_SHORTCUT_DEFINITIONS: readonly CanvasShortcutDefinition[] = [
  {
    action: 'undo',
    label: '撤销',
    description: '撤销上一步画布操作',
    defaultAccelerator: 'Ctrl+Z',
    global: false,
    group: 'canvas'
  },
  {
    action: 'redo',
    label: '回退撤销',
    description: '恢复刚刚撤销的操作',
    defaultAccelerator: 'Ctrl+Shift+Z',
    global: false,
    group: 'canvas'
  },
  {
    action: 'placementFree',
    label: '自由对齐',
    description: '元素可放在画布任意位置',
    defaultAccelerator: 'F1',
    global: false,
    group: 'canvas'
  },
  {
    action: 'placementGrid',
    label: '网格对齐',
    description: '元素按 24px 网格吸附',
    defaultAccelerator: 'F2',
    global: false,
    group: 'canvas'
  },
  {
    action: 'placementClick',
    label: '点对齐',
    description: '点击画布放置，并自动对齐对象关键点',
    defaultAccelerator: 'F3',
    global: false,
    group: 'canvas'
  },
  {
    action: 'addText',
    label: '添加文字',
    description: '在画布中添加文字',
    defaultAccelerator: 'T',
    global: false,
    group: 'canvas'
  },
  {
    action: 'deleteSelection',
    label: '删除选中',
    description: '删除当前选中的画布元素',
    defaultAccelerator: 'Delete',
    global: false,
    group: 'canvas'
  },
  {
    action: 'deleteSelectionAlt',
    label: '删除选中（备用）',
    description: '删除选中元素的备用键，默认 Backspace',
    defaultAccelerator: 'Backspace',
    global: false,
    group: 'canvas'
  },
  {
    action: 'importAssets',
    label: '导入素材',
    description: '选择并导入本地素材',
    defaultAccelerator: 'Ctrl+D',
    global: false,
    group: 'canvas'
  },
  {
    action: 'group',
    label: '建组',
    description: '把选中的多个元素建成一组',
    defaultAccelerator: 'Ctrl+G',
    global: false,
    group: 'canvas'
  },
  {
    action: 'ungroup',
    label: '取消建组',
    description: '取消选中的分组',
    defaultAccelerator: 'Ctrl+Shift+G',
    global: false,
    group: 'canvas'
  },
  {
    action: 'fitView',
    label: '适应画布',
    description: '把所有元素缩放到视窗内',
    defaultAccelerator: 'F',
    global: false,
    group: 'view'
  },
  {
    action: 'resetZoom',
    label: '重置缩放',
    description: '恢复 100% 缩放并保持视窗中心',
    defaultAccelerator: 'Ctrl+0',
    global: false,
    group: 'view'
  },
  {
    action: 'screenshot',
    label: '截图',
    description: '截取屏幕区域并添加到画布；软件在后台时也生效',
    defaultAccelerator: 'Ctrl+P',
    global: true,
    group: 'screenshot'
  },
  {
    action: 'screenshotConfirm',
    label: '完成截图',
    description: '在截图覆盖层按此键确认并完成截图',
    defaultAccelerator: 'Enter',
    global: false,
    group: 'screenshot'
  },
  {
    action: 'cancel',
    label: '取消 / 退出编辑',
    description: '取消待放置素材、清空选中、退出文字编辑或取消截图',
    defaultAccelerator: 'Escape',
    global: false,
    group: 'general'
  }
]

/** 默认快捷键；设置里缺字段时逐项回退到这里。 */
export const DEFAULT_CANVAS_SHORTCUTS: CanvasShortcutMap = Object.fromEntries(
  CANVAS_SHORTCUT_DEFINITIONS.map((item) => [item.action, item.defaultAccelerator])
) as CanvasShortcutMap

const MODIFIER_ALIASES: Record<string, 'Ctrl' | 'Alt' | 'Shift' | 'Meta'> = {
  ctrl: 'Ctrl',
  control: 'Ctrl',
  cmdorctrl: 'Ctrl',
  commandorcontrol: 'Ctrl',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
  meta: 'Meta',
  cmd: 'Meta',
  command: 'Meta',
  super: 'Meta',
  win: 'Meta',
  windows: 'Meta'
}

/** 具名键的别名 → Electron accelerator 使用的键名。 */
const NAMED_KEYS: Record<string, string> = {
  space: 'Space',
  spacebar: 'Space',
  esc: 'Escape',
  escape: 'Escape',
  enter: 'Enter',
  return: 'Enter',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  del: 'Delete',
  insert: 'Insert',
  ins: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight'
}

/** 允许的单字符键（避免把任意 Unicode 写进 accelerator 后注册失败）。 */
const SINGLE_KEYS = new Set(
  'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-=[];,./\\`'.split('')
)

/** 把用户输入 / 历史配置规整成 Ctrl+Shift+Z 这种统一形式；非法返回 null。 */
export function normalizeCanvasShortcut(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const parts = value
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length < 1) return null
  const rawKey = parts.pop() ?? ''
  let ctrl = false
  let alt = false
  let shift = false
  let meta = false
  for (const part of parts) {
    const modifier = MODIFIER_ALIASES[part.toLowerCase()]
    if (!modifier) return null
    if (modifier === 'Ctrl') ctrl = true
    else if (modifier === 'Alt') alt = true
    else if (modifier === 'Shift') shift = true
    else meta = true
  }
  const key = normalizeKey(rawKey)
  if (!key) return null
  return [
    ctrl ? 'Ctrl' : '',
    alt ? 'Alt' : '',
    shift ? 'Shift' : '',
    meta ? 'Meta' : '',
    key
  ]
    .filter(Boolean)
    .join('+')
}

function normalizeKey(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const lower = trimmed.toLowerCase()
  const named = NAMED_KEYS[lower]
  if (named) return named
  const functionKey = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower)
  if (functionKey) return `F${functionKey[1]}`
  const upper = trimmed.toUpperCase()
  if (SINGLE_KEYS.has(upper)) return upper
  return null
}

/** 截图会注册成系统级快捷键，必须带 Ctrl / Alt / Meta，避免把普通打字键全局吞掉。 */
export function hasGlobalShortcutModifier(accelerator: string): boolean {
  const parts = accelerator.split('+')
  return parts.some((part) => {
    const modifier = MODIFIER_ALIASES[part.trim().toLowerCase()]
    return modifier === 'Ctrl' || modifier === 'Alt' || modifier === 'Meta'
  })
}

export interface NormalizedCanvasShortcuts {
  map: CanvasShortcutMap
  error?: string
}

/**
 * 校验并合并快捷键配置：
 * - 缺省动作回退到 fallback（默认是默认值，保存时传当前值）；
 * - 每个值必须是合法 accelerator；
 * - 不允许两个动作绑同一个键；
 * - 截图必须带全局修饰键。
 */
export function normalizeCanvasShortcuts(
  raw: unknown,
  fallback: CanvasShortcutMap = DEFAULT_CANVAS_SHORTCUTS
): NormalizedCanvasShortcuts {
  if (raw === undefined) return { map: { ...fallback } }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { map: { ...fallback }, error: '快捷键设置格式不正确' }
  }
  const input = raw as Partial<Record<CanvasShortcutAction, unknown>>
  const map = { ...fallback }
  for (const definition of CANVAS_SHORTCUT_DEFINITIONS) {
    if (!Object.prototype.hasOwnProperty.call(input, definition.action)) continue
    const normalized = normalizeCanvasShortcut(input[definition.action])
    if (!normalized) {
      return { map: { ...fallback }, error: `「${definition.label}」的快捷键无效` }
    }
    map[definition.action] = normalized
  }

  const seen = new Map<string, CanvasShortcutAction>()
  for (const definition of CANVAS_SHORTCUT_DEFINITIONS) {
    const accelerator = map[definition.action]
    const key = accelerator.toLowerCase()
    const previous = seen.get(key)
    if (previous) {
      const previousLabel =
        CANVAS_SHORTCUT_DEFINITIONS.find((item) => item.action === previous)?.label ?? previous
      return {
        map: { ...fallback },
        error: `「${previousLabel}」和「${definition.label}」不能使用同一个快捷键`
      }
    }
    seen.set(key, definition.action)
    if (definition.global && !hasGlobalShortcutModifier(accelerator)) {
      return {
        map: { ...fallback },
        error: `「${definition.label}」需要包含 Ctrl、Alt 或 Win 键，否则会占用系统普通按键`
      }
    }
    // 取消键会在文字编辑中优先匹配；若允许普通字母 / 空格，会把正常输入吞掉。
    if (definition.action === 'cancel') {
      const safe =
        accelerator === 'Escape' ||
        /^F([1-9]|1[0-9]|2[0-4])$/.test(accelerator) ||
        hasGlobalShortcutModifier(accelerator)
      if (!safe) {
        return {
          map: { ...fallback },
          error: '「取消 / 退出编辑」请使用 Escape、F1-F24 或带 Ctrl / Alt / Win 的组合键'
        }
      }
    }
  }
  return { map }
}
