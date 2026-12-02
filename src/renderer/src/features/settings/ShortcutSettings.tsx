// 2026-12-02 · 0.31.0 设置 → 快捷键设置：按 CANVAS_SHORTCUT_GROUPS 分组展示
// 无限画布 / 画布视图 / 截图 / 通用四组动作；录制、单项与整体恢复默认、
// 未保存提示、保存校验以及保存后同步 appStore / 主进程的逻辑保持原样。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import {
  Alert,
  Button,
  Card,
  Divider,
  Input,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message
} from 'antd'
import { ReloadOutlined, SaveOutlined, UndoOutlined } from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import {
  CANVAS_SHORTCUT_DEFINITIONS,
  CANVAS_SHORTCUT_GROUPS,
  DEFAULT_CANVAS_SHORTCUTS,
  hasGlobalShortcutModifier,
  normalizeCanvasShortcuts
} from '@shared/canvasShortcuts'
import type {
  AppSettings,
  CanvasShortcutAction,
  CanvasShortcutDefinition,
  CanvasShortcutGroup,
  CanvasShortcutMap
} from '@shared/types'
import {
  acceleratorFromEvent,
  canvasShortcutLabel,
  formatCanvasShortcut
} from '@/utils/canvasShortcuts'

interface ShortcutSettingsProps {
  /** 抽屉读取到的应用设置；null 表示设置还在读取中。 */
  settings: AppSettings | null
  /** 保存成功后把主进程回读的完整设置交回抽屉，保持其它页签的数据一致。 */
  onSaved: (settings: AppSettings) => void
}

/** 纯修饰键：录制时静默忽略，避免用户刚按下 Ctrl 就提示「按键不支持」。 */
const PURE_MODIFIER_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
  'Dead'
])

/** 按 CANVAS_SHORTCUT_GROUPS 的固定顺序分组，渲染时不再重复过滤。 */
const GROUPED_SHORTCUTS = CANVAS_SHORTCUT_GROUPS.map((group) => ({
  id: group.id,
  label: group.label,
  description: group.description,
  items: CANVAS_SHORTCUT_DEFINITIONS.filter((definition) => definition.group === group.id)
}))

/** 分组底部的补充说明；只给有额外约束的组展示。 */
const GROUP_NOTES: Partial<Record<CanvasShortcutGroup, string>> = {
  screenshot:
    '「截图」注册为系统级全局快捷键，必须包含 Ctrl / Alt / Win；「完成截图」只在截图覆盖层中生效。',
  general:
    '「取消 / 退出编辑」请使用 Escape、F1-F24 或带 Ctrl / Alt / Win 的组合键；普通字母与空格会被校验拒绝。'
}

/** 把一组快捷键拼成可比较的键位签名，用于判断草稿是否有改动。 */
function signatureOf(map: CanvasShortcutMap): string {
  return CANVAS_SHORTCUT_DEFINITIONS.map((definition) => map[definition.action]).join('|')
}

/** 从设置里取出已保存的快捷键；缺省或损坏时逐项回退到默认值。 */
function resolveSavedShortcuts(settings: AppSettings | null): CanvasShortcutMap {
  return normalizeCanvasShortcuts(settings?.canvasShortcuts).map
}

/**
 * 「设置 → 快捷键设置」面板：
 * 按分组每行一个画布动作，点击快捷键框进入录制，保存时先本地校验再写主进程。
 */
export default function ShortcutSettings({
  settings,
  onSaved
}: ShortcutSettingsProps): JSX.Element {
  const [draft, setDraft] = useState<CanvasShortcutMap>(() => resolveSavedShortcuts(settings))
  const [recording, setRecording] = useState<CanvasShortcutAction | null>(null)
  const [saving, setSaving] = useState(false)
  // 卸载标记：异步保存返回后不再更新状态
  const aliveRef = useRef(true)

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const saved = useMemo(() => resolveSavedShortcuts(settings), [settings])
  const savedSignature = signatureOf(saved)
  const dirty = signatureOf(draft) !== savedSignature

  /** 录制开始 / 结束时让主进程暂停系统级截图键，避免旧组合被全局快捷键抢走。 */
  const setCapture = useCallback((active: boolean): void => {
    void api.shortcuts.setCapture(active).catch(() => undefined)
  }, [])

  const startRecording = useCallback(
    (action: CanvasShortcutAction): void => {
      setRecording(action)
      setCapture(true)
    },
    [setCapture]
  )

  const stopRecording = useCallback((): void => {
    setRecording(null)
    setCapture(false)
  }, [setCapture])

  // 只在「已保存的键位」真的变化时同步草稿：切页签会触发设置重读，
  // 用 settings 对象当依赖会把用户未保存的修改冲掉。
  useEffect(() => {
    setDraft({ ...saved })
    stopRecording()
  }, [savedSignature])

  // 组件卸载时一定要恢复全局快捷键，避免用户离开设置页后截图键一直失效。
  useEffect(() => {
    return () => setCapture(false)
  }, [setCapture])

  /** 录制态按键：生成 accelerator、挡掉重复键与非法键，Esc 取消录制。 */
  const handleShortcutKeyDown = (
    event: KeyboardEvent<HTMLInputElement>,
    definition: CanvasShortcutDefinition
  ): void => {
    // 录制期间吞掉所有按键，避免触发浏览器默认行为或冒泡到画布快捷键
    event.preventDefault()
    event.stopPropagation()
    const native = event.nativeEvent
    if (native.isComposing) return
    // 单独按 Esc 视为取消录制，不把 Escape 写进配置
    if (
      native.key === 'Escape' &&
      !native.ctrlKey &&
      !native.altKey &&
      !native.shiftKey &&
      !native.metaKey
    ) {
      stopRecording()
      event.currentTarget.blur()
      return
    }
    // 纯修饰键不产生键名，等用户继续按主键
    if (PURE_MODIFIER_KEYS.has(native.key)) return
    const accelerator = acceleratorFromEvent(native)
    if (!accelerator) {
      message.warning('这个按键不支持作为快捷键，请换一个')
      return
    }
    // 同一快捷键不能绑定两个动作
    const conflict = CANVAS_SHORTCUT_DEFINITIONS.find(
      (item) =>
        item.action !== definition.action &&
        draft[item.action].toLowerCase() === accelerator.toLowerCase()
    )
    if (conflict) {
      message.warning(`「${definition.label}」和「${conflict.label}」不能使用同一个快捷键`)
      return
    }
    // 全局快捷键必须带 Ctrl / Alt / Win，否则会吞掉系统普通打字键
    if (definition.global && !hasGlobalShortcutModifier(accelerator)) {
      message.warning(`「${definition.label}」需要包含 Ctrl、Alt 或 Win 键，否则会占用系统普通按键`)
      return
    }
    // 「取消 / 退出编辑」的合法性（普通字母会被拒）交给保存时的 normalizeCanvasShortcuts 统一校验
    setDraft((previous) => ({ ...previous, [definition.action]: accelerator }))
    stopRecording()
    // 录完主动失焦，避免后续按键继续被输入框捕获
    event.currentTarget.blur()
  }

  /** 单项恢复默认：只改草稿，仍需点保存。 */
  const handleRestoreOne = (definition: CanvasShortcutDefinition): void => {
    setDraft((previous) => {
      if (previous[definition.action] === definition.defaultAccelerator) return previous
      return { ...previous, [definition.action]: definition.defaultAccelerator }
    })
  }

  /** 全部恢复默认：只改草稿，给用户反悔余地。 */
  const handleRestoreAll = (): void => {
    if (signatureOf(draft) === signatureOf(DEFAULT_CANVAS_SHORTCUTS)) {
      message.info('当前已经是默认快捷键')
      return
    }
    stopRecording()
    setDraft({ ...DEFAULT_CANVAS_SHORTCUTS })
    message.info('已填入全部默认快捷键，点击「保存快捷键」后生效')
  }

  /** 放弃未保存的修改，回到主进程已保存的键位。 */
  const handleDiscard = (): void => {
    stopRecording()
    setDraft({ ...saved })
  }

  /** 保存：本地校验通过 → 写主进程 → 同步抽屉设置与全局画布 store。 */
  const handleSave = async (): Promise<void> => {
    const normalized = normalizeCanvasShortcuts(draft)
    if (normalized.error) {
      message.error(normalized.error)
      return
    }
    setSaving(true)
    // 保存前恢复系统级截图键，主进程会按新键位重新注册
    setCapture(false)
    try {
      const res = await api.settings.save({ canvasShortcuts: normalized.map })
      if (!aliveRef.current) return
      if (!res.ok || !res.data) {
        message.error(res.error || '保存快捷键设置失败')
        return
      }
      // 主进程会回读已落盘设置；这里再规整一次，保证拿到的是一份完整键位
      const next = normalizeCanvasShortcuts(res.data.canvasShortcuts).map
      setDraft({ ...next })
      setRecording(null)
      onSaved(res.data)
      // 已打开的画布立即换用新键位
      useAppStore.getState().setCanvasShortcuts(next)
      message.success('快捷键已保存，已打开的画布立即生效')
    } catch (err) {
      if (!aliveRef.current) return
      message.error(err instanceof Error ? err.message : '保存快捷键设置失败')
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  /** 单个动作行：左侧名称与说明，右侧录制框与单项恢复默认。 */
  const renderShortcutRow = (
    definition: CanvasShortcutDefinition,
    isLast: boolean
  ): JSX.Element => {
    const isRecording = recording === definition.action
    const isDefault = draft[definition.action] === definition.defaultAccelerator
    return (
      <div key={definition.action}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12, padding: '10px 0' }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <Space size={6} wrap>
              <Typography.Text strong>{definition.label}</Typography.Text>
              {definition.global ? <Tag color="gold">全局</Tag> : null}
            </Space>
            <Typography.Paragraph
              type="secondary"
              style={{ margin: '2px 0 0', fontSize: 12, lineHeight: 1.5 }}
            >
              {definition.description}
            </Typography.Paragraph>
          </div>
          <Space direction="vertical" size={0} style={{ flexShrink: 0, width: 168 }}>
            <Tooltip title="点击后按下新的快捷键，Esc 取消">
              <Input
                readOnly
                aria-label={`修改「${definition.label}」快捷键`}
                value={
                  isRecording ? '请按下新的快捷键…' : formatCanvasShortcut(draft[definition.action])
                }
                onFocus={() => startRecording(definition.action)}
                onBlur={() => {
                  setRecording((current) => (current === definition.action ? null : current))
                  setCapture(false)
                }}
                onKeyDown={(event) => handleShortcutKeyDown(event, definition)}
                style={{ textAlign: 'center', cursor: 'pointer' }}
              />
            </Tooltip>
            <div style={{ textAlign: 'right' }}>
              <Button
                type="link"
                size="small"
                disabled={isDefault}
                style={{ padding: 0, height: 22 }}
                onClick={() => handleRestoreOne(definition)}
              >
                恢复默认
              </Button>
            </div>
          </Space>
        </div>
        {isLast ? null : <Divider style={{ margin: 0 }} />}
      </div>
    )
  }

  // 设置还没回来时先占位，避免用默认值误导用户
  if (!settings) {
    return (
      <div style={{ padding: '48px 0', textAlign: 'center' }}>
        <Space direction="vertical" size={10}>
          <Spin />
          <Typography.Text type="secondary">正在读取快捷键设置…</Typography.Text>
        </Space>
      </div>
    )
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="快捷键生效范围"
        description={
          <>
            <div>除截图外，其他快捷键仅在软件窗口获得焦点时生效。</div>
            <div>「截图」是系统级全局键，软件在后台时也会响应。</div>
            <div>输入框回车、目录行回车等控件标准行为由控件自身处理，不在此页配置。</div>
            <div>点击快捷键框后按下新的组合键即可录制，按 Esc 取消本次录制。</div>
          </>
        }
      />

      <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 12 }}>
        共 {CANVAS_SHORTCUT_DEFINITIONS.length} 项动作，分 {GROUPED_SHORTCUTS.length} 组展示；
        修改后需点击页面底部「保存快捷键」才会生效。
      </Typography.Paragraph>

      {GROUPED_SHORTCUTS.map((group) => {
        const changed = group.items.some(
          (definition) => draft[definition.action] !== saved[definition.action]
        )
        const note = GROUP_NOTES[group.id]
        return (
          <Card
            key={group.id}
            size="small"
            title={
              <Space size={8} wrap>
                <span>{group.label}</span>
                <Tag>{group.items.length} 项</Tag>
                {changed ? <Tag color="orange">未保存</Tag> : null}
              </Space>
            }
          >
            <Typography.Paragraph type="secondary" style={{ margin: '0 0 4px', fontSize: 12 }}>
              {group.description}
            </Typography.Paragraph>

            {group.items.map((definition, index) =>
              renderShortcutRow(definition, index === group.items.length - 1)
            )}

            {note ? (
              <Typography.Paragraph
                type="secondary"
                style={{ margin: '8px 0 0', fontSize: 12, lineHeight: 1.6 }}
              >
                {note}
              </Typography.Paragraph>
            ) : null}
          </Card>
        )
      })}

      <Card
        size="small"
        title={
          <Space size={8} wrap>
            <span>保存与恢复</span>
            {dirty ? <Tag color="orange">未保存</Tag> : null}
          </Space>
        }
      >
        <Space wrap>
          <Button
            type="primary"
            icon={<SaveOutlined />}
            loading={saving}
            disabled={!dirty}
            onClick={() => void handleSave()}
          >
            保存快捷键
          </Button>
          <Button icon={<ReloadOutlined />} onClick={handleRestoreAll}>
            全部恢复默认
          </Button>
          <Button icon={<UndoOutlined />} disabled={!dirty} onClick={handleDiscard}>
            放弃修改
          </Button>
        </Space>

        <Typography.Paragraph type="secondary" style={{ margin: '10px 0 0', fontSize: 12 }}>
          {recording
            ? `正在录制「${canvasShortcutLabel(recording)}」，请按下组合键；按 Esc 取消。`
            : dirty
              ? '有未保存的修改，点击「保存快捷键」后立即作用于已打开的画布。'
              : '当前快捷键与已保存设置一致。'}
        </Typography.Paragraph>
      </Card>
    </Space>
  )
}
