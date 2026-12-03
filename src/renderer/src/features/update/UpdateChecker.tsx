// 2026-12-03 · 1.0.0 启动时静默检查 GitHub 新版本，有更新时弹窗询问是否下载。
import { useEffect } from 'react'
import { Button, Modal, Typography, message } from 'antd'
import { api } from '@/api'
import type { UpdateInfo } from '@shared/types'

/** 启动后延迟检查：避开启动扫描与首屏渲染的资源竞争。 */
const STARTUP_DELAY_MS = 1500
/** release notes 最多展示 4000 字，超长截断。 */
const MAX_RELEASE_NOTES_CHARS = 4000

/** 一次会话只自动弹一次（模块级，跨组件重挂载仍然有效）。 */
let autoPrompted = false
/** 当前打开的更新弹窗：手动 / 自动同时返回时只保留一个，避免弹窗叠在一起。 */
let activeModal: ReturnType<typeof Modal.info> | null = null
/** 手动检查进行中时复用同一个 Promise，避免重复请求 / 重复弹窗。 */
let manualCheck: Promise<UpdateInfo | null> | null = null

/** 统一取可读错误文本。 */
function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** 发布日期：能解析就按本地时间展示，否则原样显示。 */
function formatPublishedAt(raw?: string): string {
  if (!raw) return '未知'
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return raw
  return date.toLocaleString('zh-CN', { hour12: false })
}

/** release notes 纯文本：空内容给出占位，超过 4000 字截断并标注。 */
function releaseNotesText(info: UpdateInfo): string {
  const raw = (info.releaseNotes ?? '').trim()
  if (!raw) return '（该版本没有提供更新说明）'
  if (raw.length <= MAX_RELEASE_NOTES_CHARS) return raw
  return `${raw.slice(0, MAX_RELEASE_NOTES_CHARS)}\n…（更新说明过长，已截断）`
}

/** 弹窗正文：当前版本、发布日期与纯文本更新说明（不使用 dangerouslySetInnerHTML）。 */
function UpdateContent({ info }: { info: UpdateInfo }): JSX.Element {
  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 16px', marginBottom: 12 }}>
        <Typography.Text>当前版本：v{info.currentVersion}</Typography.Text>
        <Typography.Text type="secondary">
          发布日期：{formatPublishedAt(info.publishedAt)}
        </Typography.Text>
      </div>
      <Typography.Text strong>更新内容</Typography.Text>
      <div
        style={{
          marginTop: 8,
          maxHeight: 260,
          overflow: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          background: '#fafafa',
          border: '1px solid #f0f0f0',
          borderRadius: 6,
          padding: '8px 12px',
          fontSize: 13,
          lineHeight: 1.7
        }}
      >
        {releaseNotesText(info)}
      </div>
    </div>
  )
}

/** 打开下载页：主进程会校验域名后交给系统浏览器。 */
async function openDownload(info: UpdateInfo): Promise<void> {
  try {
    const res = await api.update.open(info.releaseUrl)
    if (!res.ok) message.error(res.error || '无法打开下载页面')
  } catch (error) {
    message.error(errorMessage(error, '无法打开下载页面'))
  }
}

/** 跳过该版本：写入设置后本次会话不再提示该版本。 */
async function skipVersion(info: UpdateInfo): Promise<void> {
  try {
    const res = await api.update.skip(info.latestVersion)
    if (!res.ok) {
      message.error(res.error || '跳过该版本失败')
      return
    }
    message.success(`已跳过 v${info.latestVersion}，新版本发布后仍会提示`)
  } catch (error) {
    message.error(errorMessage(error, '跳过该版本失败'))
  }
}

/**
 * 展示更新弹窗（自动检查与手动检查共用）。
 * 用 Modal.info + 自定义 footer 提供「稍后 / 跳过此版本 / 去下载」三个按钮。
 */
function showUpdateModal(info: UpdateInfo): void {
  // 同一时间只保留一个更新弹窗：旧的直接关掉，避免手动 / 自动检查同时返回时叠两层
  activeModal?.destroy()
  activeModal = null

  let instance: ReturnType<typeof Modal.info> | null = null
  const close = (): void => {
    instance?.destroy()
    if (activeModal === instance) activeModal = null
    instance = null
  }
  instance = Modal.info({
    title: `发现新版本 v${info.latestVersion}`,
    width: 560,
    content: <UpdateContent info={info} />,
    closable: true,
    maskClosable: false,
    // 点右上角关闭时也清掉引用，避免后续 destroy 指向已关闭的弹窗
    afterClose: () => {
      if (activeModal === instance) activeModal = null
    },
    footer: (
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button onClick={close}>稍后</Button>
        <Button
          onClick={() => {
            close()
            void skipVersion(info)
          }}
        >
          跳过此版本
        </Button>
        <Button
          type="primary"
          onClick={() => {
            close()
            void openDownload(info)
          }}
        >
          去下载
        </Button>
      </div>
    )
  })
  activeModal = instance
}

/** 手动检查：设置页调用；有更新弹同一个弹窗，无更新给出成功提示。 */
async function runManualCheck(): Promise<UpdateInfo | null> {
  try {
    const res = await api.update.check(true)
    if (!res.ok || !res.data) {
      message.error(res.error || '检查更新失败')
      return null
    }
    const info = res.data
    if (info.hasUpdate) {
      // 手动确认过就不再重复自动弹窗
      autoPrompted = true
      showUpdateModal(info)
    } else {
      message.success('已是最新版本')
    }
    return info
  } catch (error) {
    message.error(errorMessage(error, '检查更新失败'))
    return null
  }
}

/** 供设置页「检查更新」按钮调用：返回检查结果，失败返回 null。 */
export async function checkForUpdatesManually(): Promise<UpdateInfo | null> {
  if (manualCheck) return manualCheck
  manualCheck = runManualCheck().finally(() => {
    manualCheck = null
  })
  return manualCheck
}

/**
 * 启动时检查：延迟 1.5 秒读取设置，仅在允许自动检查、且该版本没被跳过时提示。
 * 任何失败都静默处理，不打扰用户（主进程会记录日志）。
 */
async function runStartupCheck(isAlive: () => boolean): Promise<void> {
  try {
    const settingsRes = await api.settings.get()
    if (!isAlive() || autoPrompted) return
    if (!settingsRes.ok || !settingsRes.data) return
    const settings = settingsRes.data
    if (settings.autoCheckUpdates === false) return

    const res = await api.update.check(false)
    if (!isAlive() || !res.ok || !res.data) return
    const info = res.data
    if (!info.hasUpdate) return

    const skipped = (settings.skippedUpdateVersion ?? '').trim()
    if (skipped && skipped === info.latestVersion) return
    if (autoPrompted) return
    autoPrompted = true
    showUpdateModal(info)
  } catch {
    // 启动检查失败保持静默：不打扰用户，详情见主进程日志。
  }
}

/** App 顶层挂载的启动检查组件：不渲染任何内容，仅负责延迟检查与弹窗。 */
export default function UpdateChecker(): JSX.Element | null {
  useEffect(() => {
    let alive = true
    const timer = window.setTimeout(() => {
      void runStartupCheck(() => alive)
    }, STARTUP_DELAY_MS)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [])

  return null
}
