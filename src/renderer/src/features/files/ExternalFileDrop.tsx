// 选择器与拖放共用导入流程。拖入的 ZIP 优先识别项目包，明确选择的文件按原件复制。
import { EVT } from '@shared/types'
import { CHOOSE_IMPORT_EVENT } from './ImportButton'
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
        <div style={{ marginTop: 8, opacity: 0.65 }}>共 {items.length} 项，仅显示前 {MAX_FAILURE_ITEMS} 项</div>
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
  const [copied, setCopied] = useState(0)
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

  useEffect(() => window.api.on(EVT.importProgress, (id, count, indexing) => {
    if (!busyRef.current || id !== projectIdRef.current || typeof count !== 'number') return
    setCopied(count)
    setScanning(indexing === true)
  }), [])

  const handleImport = useCallback(
    async (input: DragEvent | 'files' | 'folders'): Promise<void> => {
      if (busyRef.current) return
      const targetProjectId = projectIdRef.current
      dragDepthRef.current = 0
      const zipPaths: string[] = []
      const regularPaths: string[] = []
      const localFailures: ExternalImportFailure[] = []
      if (typeof input === 'string') {
        if (!targetProjectId) return void message.warning('请先选择项目')
        busyRef.current = true
        try {
          const result = await api.files.chooseImport(input)
          if (!result.ok) return void message.error(result.error || '无法打开选择窗口')
          if (!result.data?.length) return
          for (const path of result.data) regularPaths.push(path)
        } catch (err) {
          message.error(errorText(err, '选择文件失败'))
          return
        } finally {
          busyRef.current = false
        }
      } else {
        const transfer = input.dataTransfer
        if (!transfer?.files.length) {
          setActive(false)
          message.warning('请从资源管理器拖入文件或文件夹')
          return
        }
        const items = Array.from(transfer.items).filter(item => item.kind === 'file')
        for (const [index, file] of Array.from(transfer.files).entries()) {
          const path = window.api.getPathForFile(file)
          if (!path) localFailures.push({ name: file.name || '未命名文件', reason: NO_PATH_REASON })
          else if (ZIP_PATTERN.test(path) && !items[index]?.webkitGetAsEntry()?.isDirectory) zipPaths.push(path)
          else regularPaths.push(path)
        }
      }

      // 没有 zip 时保持原逻辑：拖入普通文件必须先选项目。
      if (!targetProjectId && zipPaths.length === 0) {
        setActive(false)
        message.warning('请先在顶部选择项目，再拖入文件')
        return
      }

      if (!regularPaths.length && !zipPaths.length) {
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
      setCopied(0)
      setScanning(false)
      setPackageBusy(zipPaths.length > 0)
      setActive(true)

      const importedPackages: ImportedPackageInfo[] = []
      const failures: ExternalImportFailure[] = [...localFailures]
      const warnings: string[] = []
      const pendingRegular = regularPaths
      let hadRegularImport = false

      try {
        // 多个 zip 按顺序处理：项目包解压 / 建项目较重，避免并发写同一个数据目录。
        for (const zipPath of zipPaths) {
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
          for (const warning of data.warnings ?? []) warnings.push(warning)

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
            try {
              const res = await api.files.importExternal(targetProjectId, pendingRegular)
              if (!res.ok) {
                // 已有项目包成功弹窗时只用轻提示，避免两个弹窗互相压住。
                if (importedPackages.length > 0) {
                  message.error(res.error || '导入文件失败')
                } else {
                  modal.error({ title: '导入失败', content: res.error || '未知错误' })
                }
              } else if (res.data) {
                const { imported, directories, failed, scanError } = res.data
                for (const failure of failed) failures.push(failure)
                if (imported || directories) {
                  hadRegularImport = true
                  window.dispatchEvent(new CustomEvent(FILES_IMPORTED_EVENT, {
                    detail: { projectId: targetProjectId }
                  }))
                  if (scanError) {
                    message.warning('文件已复制，扫描失败，请点击「扫描文件变化」')
                  } else {
                    const folders = directories ? `、${directories} 个文件夹` : ''
                    message.success(`已导入 ${imported} 个文件${folders}，原件已保留`)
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
                    message="以下项目未导入"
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
            title: hadRegularImport ? '部分内容未导入' : '没有可导入的内容',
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
        setCopied(0)
        setActive(false)
      }
    },
    [message, modal, setActive]
  )

  useEffect(() => {
    const choose = (event: Event): void => {
      const kind = (event as CustomEvent).detail
      if (kind === 'files' || kind === 'folders') void handleImport(kind)
    }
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
      void handleImport(event)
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

    window.addEventListener(CHOOSE_IMPORT_EVENT, choose)
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener(CHOOSE_IMPORT_EVENT, choose)
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('blur', onBlur)
    }
  }, [handleImport, setActive])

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
        : copied ? `已复制 ${copied} 个文件，正在继续导入…` : '正在复制文件和文件夹…'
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
                保留原件和文件夹层级，按文件夹名或文件类型分类，同名副本自动编号
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
