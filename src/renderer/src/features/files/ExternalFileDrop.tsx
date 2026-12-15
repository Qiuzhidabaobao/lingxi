// 普通界面（无限画布以外）的外部文件拖放引导层。
// 从资源管理器拖入文件 → 显示全屏引导 → 松开后复制到项目根目录 → 重新扫描并通知文件库刷新。
// 2026-12-07：zip 先尝试按「项目包」导入；不是项目包的 zip 与普通文件仍走项目根目录导入。
// 这里只把路径交给主进程，危险类型 / 系统敏感目录由主进程校验并返回拒绝原因。
import { useCallback, useEffect, useRef, useState } from 'react'
import { Alert, App as AntdApp, Spin } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { ExternalImportFailure, ProjectPackageCounts } from '@shared/types'
import './external-file-drop.css'

/** 文件库刷新事件：FileLibrary 监听后重新拉取列表。 */
const FILES_IMPORTED_EVENT = 'dfm:files-imported'
/** 失败列表最多展示的条数，避免弹窗被大量条目撑爆。 */
const MAX_FAILURE_ITEMS = 10
/** 一次最多按项目包处理的 zip 数，避免一次拖入过多包时长时间占用界面。 */
const MAX_PACKAGE_IMPORTS = 5
/** zip 判定：大小写不敏感。 */
const ZIP_PATTERN = /\.zip$/i
/** 网页 / 压缩包拖入的 File 拿不到真实路径时的统一提示。 */
const NO_PATH_REASON = '无法读取文件路径（可能来自网页或压缩包），请先保存到本地'

/** 已成功导入的项目包摘要：用于成功弹窗与「打开项目」按钮。 */
interface ImportedPackageInfo {
  projectId: string
  projectName: string
  rootPath?: string
  counts?: ProjectPackageCounts
  warnings: string[]
}

/** 只认带 Files 类型的拖拽，画布节点、文本等内部拖拽一律忽略。 */
function hasExternalFiles(event: DragEvent): boolean {
  const types = event.dataTransfer?.types
  if (!types) return false
  return Array.from(types).includes('Files')
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback
}

/** 从绝对路径取文件名（只做字符串处理，不用 Node path）。 */
function baseNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

/** 成功弹窗里的数量摘要。 */
function packageCountsText(counts: ProjectPackageCounts): string {
  return `文件 ${counts.files} · 版本 ${counts.versions} · 画布素材 ${counts.canvasAssets} · 品牌资产 ${counts.brandAssets} · 报价单 ${counts.quotations} · 订单 ${counts.orders}`
}

/** 失败原因列表：纯 JSX 渲染，最多 10 条，超出部分只报总数。 */
function FailureList({ items }: { items: ExternalImportFailure[] }): JSX.Element {
  const visible = items.slice(0, MAX_FAILURE_ITEMS)
  return (
    <div>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {visible.map((item, index) => (
          <li key={`${index}-${item.name}`} style={{ marginBottom: 4 }}>
            {item.name} — {item.reason}
          </li>
        ))}
      </ul>
      {items.length > MAX_FAILURE_ITEMS && (
        <div style={{ marginTop: 8, opacity: 0.65 }}>等 {items.length} 个文件</div>
      )}
    </div>
  )
}

export default function ExternalFileDrop({
  projectId,
  projectName
}: {
  projectId: string | null
  projectName: string
}): JSX.Element {
  const { message, modal } = AntdApp.useApp()
  const [dragActive, setDragActive] = useState(false)
  const [busy, setBusy] = useState(false)
  const [importCount, setImportCount] = useState(0)
  const [scanning, setScanning] = useState(false)
  const [packageBusy, setPackageBusy] = useState(false)

  // dragenter / dragleave 成对出现，用计数抵消子元素造成的抖动；drop / blur 归零。
  const dragDepthRef = useRef(0)
  // 最近一次 dragover 的时间：部分平台取消拖拽时不会派发 dragleave / dragend，
  // 用 watchdog 兜底收起引导层，避免整页遮罩卡住无法操作。
  const lastDragAtRef = useRef(0)
  // 事件监听只挂一次，最新值走 ref，避免闭包过期与频繁重挂。
  const projectIdRef = useRef(projectId)
  const busyRef = useRef(false)
  // 引导层是否显示：dragleave 时 dataTransfer.types 可能已经为空，用 ref 判断更稳。
  const activeRef = useRef(false)
  const setActive = useCallback((next: boolean): void => {
    activeRef.current = next
    setDragActive(next)
  }, [])

  useEffect(() => {
    projectIdRef.current = projectId
  }, [projectId])

  const handleDrop = useCallback(
    async (event: DragEvent): Promise<void> => {
      if (busyRef.current) return
      const targetProjectId = projectIdRef.current
      const files = event.dataTransfer ? Array.from(event.dataTransfer.files) : []
      dragDepthRef.current = 0

      if (!files.length) {
        setActive(false)
        message.warning('没有读取到拖入的文件，请从资源管理器重新拖入')
        return
      }

      // 逐个取真实绝对路径：Electron 32+ 已移除 File.path，必须走 preload 的 webUtils。
      const paths: string[] = []
      const localFailures: ExternalImportFailure[] = []
      for (const file of files) {
        let path = ''
        try {
          path =
            typeof window.api.getPathForFile === 'function'
              ? window.api.getPathForFile(file)
              : ''
        } catch {
          path = ''
        }
        if (path) paths.push(path)
        else localFailures.push({ name: file.name || '未命名文件', reason: NO_PATH_REASON })
      }

      const zipPaths = paths.filter((path) => ZIP_PATTERN.test(path))
      const regularPaths = paths.filter((path) => !ZIP_PATTERN.test(path))

      // 没有 zip 时保持原逻辑：拖入普通文件必须先选项目。
      if (!targetProjectId && zipPaths.length === 0) {
        setActive(false)
        message.warning('请先在顶部选择项目，再拖入文件')
        return
      }

      if (!paths.length) {
        setActive(false)
        modal.warning({
          title: '没有文件被导入',
          content: <FailureList items={localFailures} />,
          okText: '知道了'
        })
        return
      }

      busyRef.current = true
      setBusy(true)
      setImportCount(regularPaths.length)
      setScanning(false)
      setPackageBusy(zipPaths.length > 0)
      setActive(true)

      const importedPackages: ImportedPackageInfo[] = []
      const failures: ExternalImportFailure[] = [...localFailures]
      const warnings: string[] = []
      const pendingRegular = [...regularPaths]
      let hadRegularImport = false

      try {
        // 超出上限的 zip 不再尝试解析项目包，直接提示分批拖入。
        for (const overflow of zipPaths.slice(MAX_PACKAGE_IMPORTS)) {
          failures.push({
            name: baseNameOf(overflow),
            reason: `一次最多导入 ${MAX_PACKAGE_IMPORTS} 个项目包，请分批拖入`
          })
        }

        // 多个 zip 按顺序处理：项目包解压 / 建项目较重，避免并发写同一个数据目录。
        for (const zipPath of zipPaths.slice(0, MAX_PACKAGE_IMPORTS)) {
          const zipName = baseNameOf(zipPath)
          setPackageBusy(true)
          setScanning(false)
          const response = await api.projectPackage.import(zipPath).catch((error: unknown) => {
            failures.push({ name: zipName, reason: errorText(error, '项目包导入失败') })
            return null
          })
          if (!response) continue
          if (!response.ok) {
            // 安全原因：主进程判定失败时不再当普通 zip 导入。
            failures.push({ name: zipName, reason: response.error || '项目包导入失败' })
            continue
          }
          const data = response.data
          if (!data) {
            failures.push({ name: zipName, reason: '项目包导入没有返回结果' })
            continue
          }
          // 普通 zip：交回普通文件导入流程。
          if (!data.isPackage) {
            pendingRegular.push(zipPath)
            continue
          }
          if (!data.projectId) {
            failures.push({ name: zipName, reason: '项目包已解压，但缺少项目信息' })
            continue
          }

          const importedProjectId = data.projectId
          importedPackages.push({
            projectId: importedProjectId,
            projectName: data.projectName || '未命名项目',
            rootPath: data.rootPath,
            counts: data.counts,
            warnings: data.warnings ?? []
          })
          if (data.warnings?.length) warnings.push(...data.warnings)

          // 扫描失败只记 warning，不阻断整次导入。
          setScanning(true)
          try {
            const scan = await api.projects.scan(importedProjectId)
            if (!scan.ok) {
              warnings.push(
                `${data.projectName || '项目'}：项目包已导入，但重新扫描失败，${
                  scan.error || '请在项目页点击「重新扫描」'
                }`
              )
            }
          } catch (error) {
            warnings.push(
              `${data.projectName || '项目'}：项目包已导入，但重新扫描失败，${errorText(
                error,
                '请在项目页点击「重新扫描」'
              )}`
            )
          } finally {
            setScanning(false)
          }
        }

        // 只要有项目包导入成功，就刷新左侧项目列表，让新项目立刻可选。
        if (importedPackages.length > 0) {
          await useAppStore.getState().refreshProjects()
        }

        // 普通文件与「不是项目包的 zip」继续走原导入流程。
        if (pendingRegular.length > 0) {
          if (!targetProjectId) {
            if (importedPackages.length > 0) {
              message.warning('项目包已导入；普通文件请先选择项目后再拖入')
            } else {
              message.warning('请先在顶部选择项目，再拖入文件')
            }
          } else {
            setPackageBusy(false)
            setScanning(false)
            setImportCount(pendingRegular.length)
            try {
              const res = await api.files.importExternal(targetProjectId, pendingRegular)
              if (!res.ok) {
                // 已有项目包成功弹窗时只用轻提示，避免两个弹窗互相压住。
                if (importedPackages.length > 0) {
                  message.error(res.error || '导入文件失败')
                } else {
                  modal.error({ title: '导入失败', content: res.error || '未知错误' })
                }
              } else {
                const data = res.data ?? { imported: [], failed: [] }
                const imported = data.imported
                failures.push(...data.failed)
                if (imported.length > 0) {
                  hadRegularImport = true
                  setScanning(true)
                  try {
                    const scan = await api.projects.scan(targetProjectId)
                    // 通知文件库刷新：即使扫描失败，列表也先按主进程结果重拉一次。
                    window.dispatchEvent(
                      new CustomEvent(FILES_IMPORTED_EVENT, {
                        detail: {
                          projectId: targetProjectId,
                          imported,
                          failed: [...data.failed, ...localFailures]
                        }
                      })
                    )
                    if (!scan.ok) {
                      message.warning('文件已复制，但重新扫描失败，请点击「重新扫描」')
                    } else {
                      message.success(`已导入 ${imported.length} 个文件到项目根目录`)
                    }
                  } finally {
                    setScanning(false)
                  }
                }
              }
            } catch (error) {
              message.error(errorText(error, '导入文件失败'))
            }
          }
        }

        if (importedPackages.length > 0) {
          const first = importedPackages[0]
          modal.success({
            title: '项目包已导入',
            width: 560,
            okText: '打开项目',
            cancelText: '稍后',
            okCancel: true,
            content: (
              <div>
                <div style={{ marginBottom: 10 }}>
                  项目已保存到系统「文档」目录，并已加入项目列表。
                </div>
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {importedPackages.map((item) => (
                    <li key={item.projectId} style={{ marginBottom: 10 }}>
                      <div>
                        <strong>{item.projectName}</strong>
                      </div>
                      <div
                        style={{
                          color: '#6b7280',
                          fontSize: 12,
                          lineHeight: 1.7,
                          wordBreak: 'break-all'
                        }}
                      >
                        保存位置：{item.rootPath || '系统「文档」目录'}
                      </div>
                      {item.counts && (
                        <div style={{ color: '#6b7280', fontSize: 12, lineHeight: 1.7 }}>
                          {packageCountsText(item.counts)}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {warnings.length > 0 && (
                  <Alert
                    style={{ marginTop: 12 }}
                    type="warning"
                    showIcon
                    message="项目包已导入，但有以下提示"
                    description={
                      <ul style={{ margin: 0, paddingLeft: 18, maxHeight: 180, overflow: 'auto' }}>
                        {warnings.slice(0, MAX_FAILURE_ITEMS).map((item, index) => (
                          <li key={`${index}-${item}`}>{item}</li>
                        ))}
                        {warnings.length > MAX_FAILURE_ITEMS && (
                          <li>等 {warnings.length} 项</li>
                        )}
                      </ul>
                    }
                  />
                )}
                {failures.length > 0 && (
                  <Alert
                    style={{ marginTop: 12 }}
                    type="warning"
                    showIcon
                    message="以下文件未导入"
                    description={<FailureList items={failures} />}
                  />
                )}
              </div>
            ),
            onOk: () => {
              const state = useAppStore.getState()
              const project = state.projects.find(item => item.id === first.projectId)
              if (project) state.openProject(project)
              else void state.refreshProjects().then(list => {
                const imported = list.find(item => item.id === first.projectId)
                if (imported) state.openProject(imported)
              })
            }
          })
        } else if (failures.length > 0) {
          modal.warning({
            title: hadRegularImport ? '部分文件未导入' : '没有文件被导入',
            content: <FailureList items={failures} />,
            okText: '知道了'
          })
        }
      } catch (error) {
        message.error(errorText(error, '导入文件失败'))
      } finally {
        busyRef.current = false
        setBusy(false)
        setScanning(false)
        setPackageBusy(false)
        setImportCount(0)
        setActive(false)
      }
    },
    [message, modal, setActive]
  )

  useEffect(() => {
    const onDragEnter = (event: DragEvent): void => {
      if (!hasExternalFiles(event)) return
      // 阻止 Electron 把拖入的文件当成页面导航打开。
      event.preventDefault()
      if (busyRef.current) return
      lastDragAtRef.current = Date.now()
      dragDepthRef.current += 1
      setActive(true)
    }
    const onDragOver = (event: DragEvent): void => {
      if (!hasExternalFiles(event)) return
      event.preventDefault()
      lastDragAtRef.current = Date.now()
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'copy'
      }
    }
    const onDragLeave = (event: DragEvent): void => {
      // 拖出窗口 / 取消拖拽时 dataTransfer.types 可能已经为空：
      // 只要引导层还在显示，就必须继续计数并收起，避免遮罩卡死。
      if (!hasExternalFiles(event) && !activeRef.current) return
      if (busyRef.current) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0 || event.relatedTarget === null) {
        dragDepthRef.current = 0
        setActive(false)
      }
    }
    const onDrop = (event: DragEvent): void => {
      if (!hasExternalFiles(event)) return
      event.preventDefault()
      dragDepthRef.current = 0
      // 导入中重复拖入直接忽略，但保留加载态。
      if (busyRef.current) {
        setActive(false)
        return
      }
      void handleDrop(event)
    }
    const onDragEnd = (): void => {
      if (busyRef.current) return
      dragDepthRef.current = 0
      setActive(false)
    }
    const onBlur = (): void => {
      dragDepthRef.current = 0
      setActive(false)
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('blur', onBlur)
    }
  }, [handleDrop, setActive])

  // 拖拽 watchdog：拖拽取消 / 离开窗口时若没有收到 dragleave，1.5 秒无 dragover 自动收起。
  useEffect(() => {
    if (!dragActive || busy) return
    const timer = window.setInterval(() => {
      if (Date.now() - lastDragAtRef.current > 1500) {
        dragDepthRef.current = 0
        setActive(false)
      }
    }, 500)
    return () => window.clearInterval(timer)
  }, [dragActive, busy, setActive])

  const overlayVisible = dragActive || busy
  const title = busy
    ? scanning
      ? '正在扫描项目…'
      : packageBusy
        ? '正在导入项目包…'
        : `正在导入 ${importCount} 个文件…`
    : projectId
      ? `松开鼠标，导入到项目“${projectName}”`
      : '请先在顶部选择项目，再拖入文件'

  return (
    <>
      {overlayVisible && (
        <div className="dfm-external-drop" role="presentation" aria-busy={busy}>
          <div className={`dfm-external-drop-card${busy ? ' is-loading' : ''}`}>
            {busy && (
              <div className="dfm-external-drop-loading">
                <Spin size="default" />
              </div>
            )}
            <div className="dfm-external-drop-title">{title}</div>
            {!busy && projectId && (
              <div className="dfm-external-drop-hint">
                文件会复制到项目根目录，可执行 / 脚本文件与系统敏感目录文件会被拒绝
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
