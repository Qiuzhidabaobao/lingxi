// 2026-12-03 · 1.1.1 启动检查更新后直接下载安装包，下载完成再询问是否更新（不跳转 GitHub）。
import { useEffect } from 'react'
import { Modal, Progress, Space, Typography, message } from 'antd'
import { api } from '@/api'
import type { UpdateDownloadResult, UpdateInfo } from '@shared/types'
import { EVT } from '@shared/types'

const { Text } = Typography

/** 启动后延迟检查：避开启动扫描与首屏渲染的资源竞争。 */
const STARTUP_DELAY_MS = 1500
/** release notes 最多展示 4000 字。 */
const MAX_RELEASE_NOTES_CHARS = 4000

/** 一次会话只自动触发一次更新流程。 */
let autoPrompted = false
/** 手动检查进行中时复用同一个 Promise。 */
let manualCheck: Promise<UpdateInfo | null> | null = null
/** 同一时间只允许一个下载 / 询问流程。 */
let activeFlow = false

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** 字节数格式化。 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** 安装包下载进度面板（Modal.update 时重新渲染）。 */
function DownloadPanel(props: {
  info: UpdateInfo
  percent: number
  received: number
  total: number
}): JSX.Element {
  const { info, percent, received, total } = props
  return (
    <Space direction="vertical" size={10} style={{ width: '100%' }}>
      <Text>
        正在下载新版本 <Text strong>v{info.latestVersion}</Text> 的安装包，下载完成后会自动询问是否更新。
      </Text>
      <Progress percent={percent} status={percent >= 100 ? 'success' : 'active'} />
      <Text type="secondary" style={{ fontSize: 12 }}>
        {formatSize(received)}
        {total > 0 ? ` / ${formatSize(total)}` : ''}
        {' · 可关闭此窗口，下载会在后台继续'}
      </Text>
    </Space>
  )
}

/** 下载成功后询问是否立即安装。 */
function askInstall(info: UpdateInfo, result: UpdateDownloadResult): void {
  const notes = (info.releaseNotes ?? '').trim()
  Modal.confirm({
    title: `新版本 v${info.latestVersion} 已下载`,
    width: 520,
    content: (
      <Space direction="vertical" size={8} style={{ width: '100%' }}>
        <Text>
          发布签名和文件校验已通过 · {result.fileName}（{formatSize(result.size)}）
        </Text>
        {notes && (
          <Text type="secondary" style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>
            {notes.length > MAX_RELEASE_NOTES_CHARS
              ? `${notes.slice(0, MAX_RELEASE_NOTES_CHARS)}…`
              : notes}
          </Text>
        )}
        <Text type="secondary" style={{ fontSize: 12 }}>
          请先保存工作。点击「立即更新」后，灵析会退出并在后台安装，完成后自动重启。
        </Text>
      </Space>
    ),
    okText: '立即更新',
    cancelText: '稍后',
    onOk: async () => {
      try {
        const res = await api.update.install()
        if (!res.ok) {
          message.error(res.error || '启动安装程序失败')
          return
        }
        message.success('正在准备更新，安装完成后将自动重启')
      } catch (error) {
        message.error(errorMessage(error, '启动安装程序失败'))
      }
    }
  })
}

/** 下载失败：重试或稍后。 */
function askRetry(info: UpdateInfo, reason: string): void {
  Modal.confirm({
    title: '更新包下载失败',
    content: reason,
    okText: '重新下载',
    cancelText: '稍后',
    onOk: () => {
      void startUpdateFlow(info)
    }
  })
}

/** 发现新版本后：先自动下载安装包，下载完成再询问是否更新。 */
async function startUpdateFlow(info: UpdateInfo): Promise<void> {
  if (activeFlow) return
  activeFlow = true
  let offProgress: (() => void) | null = null
  let percent = 0
  let received = 0
  let total = 0
  let closed = false

  const modal = Modal.info({
    title: `发现新版本 v${info.latestVersion}`,
    width: 520,
    closable: true,
    maskClosable: false,
    keyboard: false,
    afterClose: () => {
      // 用户手动关闭进度窗口：只停止刷新，下载继续；完成后仍会询问是否更新。
      closed = true
    },
    content: <DownloadPanel info={info} percent={0} received={0} total={0} />
  })
  const updateContent = (): void => {
    if (closed) return
    modal.update({
      content: (
        <DownloadPanel info={info} percent={percent} received={received} total={total} />
      )
    })
  }

  offProgress = window.api.on(EVT.updateProgress, (raw) => {
    const progress = raw as { version?: string; received?: number; total?: number; percent?: number }
    if (progress?.version && progress.version !== info.latestVersion) return
    received = Number(progress?.received) || 0
    total = Number(progress?.total) || 0
    percent = Math.min(100, Math.max(0, Number(progress?.percent) || 0))
    updateContent()
  })

  try {
    const res = await api.update.download(info.latestVersion)
    closed = true
    offProgress?.()
    offProgress = null
    modal.destroy()
    if (!res.ok || !res.data) {
      askRetry(info, res.error || '未知错误')
      return
    }
    askInstall(info, res.data)
  } catch (error) {
    closed = true
    offProgress?.()
    offProgress = null
    modal.destroy()
    askRetry(info, errorMessage(error, '未知错误'))
  } finally {
    offProgress?.()
    activeFlow = false
  }
}

/** 启动检查：有更新且未被跳过时，直接进入下载流程。 */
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
    void startUpdateFlow(info)
  } catch {
    // 启动检查失败保持静默：不打扰用户，详情见主进程日志。
  }
}

/** 手动检查：忽略缓存，发现新版本后走同一套下载 / 询问流程。 */
async function runManualCheck(): Promise<UpdateInfo | null> {
  try {
    const res = await api.update.check(true)
    if (!res.ok || !res.data) {
      message.error(res.error || '检查更新失败')
      return null
    }
    const info = res.data
    if (!info.hasUpdate) {
      message.success('已是最新版本')
      return info
    }
    autoPrompted = true
    void startUpdateFlow(info)
    return info
  } catch (error) {
    message.error(errorMessage(error, '检查更新失败'))
    return null
  }
}

/** 供设置页「检查更新」按钮调用。 */
export async function checkForUpdatesManually(): Promise<UpdateInfo | null> {
  if (manualCheck) return manualCheck
  manualCheck = runManualCheck().finally(() => {
    manualCheck = null
  })
  return manualCheck
}

/** App 顶层挂载的启动检查组件：不渲染内容，只负责延迟检查与更新流程。 */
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
