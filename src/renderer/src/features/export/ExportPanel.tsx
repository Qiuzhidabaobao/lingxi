// 2026-12-01 · 0.28.2 校验交付版本、资源与实际文件清单。
// 一键导出 —— 渲染端面板。
// 选择导出范围（定稿 / 全部 / 汇总文件夹 / 按标注 / 手动选择）、导出位置与导出项，
// 调用主进程完成打包导出，并展示结果。
// 导出位置默认取当前项目根目录，导出文件夹名称默认按文件标注 / 范围生成，用户可修改。
// 印刷交付（标注名「印刷交付」）要求所有文件为 CMYK：主进程拦截时不建导出目录，
// 只回传不符合的文件，本页整页切换为「印刷交付色彩检查」页，支持重新扫描与重新检查并导出。
import { brandDeliveryRows, deliveryKey } from '@shared/workflow'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Empty,
  Input,
  List,
  Radio,
  Select,
  Space,
  Tag,
  Typography,
  message
} from 'antd'
import {
  ArrowLeftOutlined,
  ExportOutlined,
  FolderOpenOutlined,
  ReloadOutlined,
  SearchOutlined,
  WarningOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import { finalLabelName, finalScopeLabel, printDeliveryLabelName } from '@/utils/industryLabels'
import type {
  ColorMode,
  ExportBlockedFile,
  ExportOptions,
  ExportResult,
  ExportScope,
  FileGroup,
  Label,
  ProjectFile
} from '@shared/types'

const { Text } = Typography

/** 手动选择列表每页条数：文件可能上千，分页渲染避免一次全画导致卡顿。 */
const PAGE_SIZE = 50

/** 文件大小按 KB / MB 显示。 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 KB'
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** 类型显示为扩展名大写（如 AI / PSD / PDF）。 */
function extLabel(ext: string): string {
  const e = (ext || '').replace(/^\./, '')
  return e ? e.toUpperCase() : '未知'
}

/** 色彩检查页的模式标签文案 / 颜色：CMYK 绿、RGB 蓝、灰度默认、混合紫、未知红。 */
const BLOCKED_COLOR_TAGS: Record<ColorMode, { text: string; color?: string }> = {
  CMYK: { text: 'CMYK', color: 'green' },
  RGB: { text: 'RGB', color: 'blue' },
  GRAY: { text: '灰度' },
  MIXED: { text: '混合', color: 'purple' },
  UNKNOWN: { text: '未知', color: 'red' }
}

/** 被拦截文件的色彩模式标签；缺省 / 未识别一律按「未知」红色提示。 */
function BlockedColorModeTag({ mode }: { mode?: ColorMode }): JSX.Element {
  const meta = (mode && BLOCKED_COLOR_TAGS[mode]) || BLOCKED_COLOR_TAGS.UNKNOWN
  return <Tag color={meta.color}>{meta.text}</Tag>
}

export default function ExportPanel(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)
  // 项目列表：用于取当前项目的根目录，一键导出默认放在项目根目录
  const projects = useAppStore((s) => s.projects)

  const [includeLinkedImages, setIncludeLinkedImages] = useState(true)
  const [includeFonts, setIncludeFonts] = useState(false)
  const [includeVersions, setIncludeVersions] = useState(false)
  const [includeTable, setIncludeTable] = useState(true)
  const [targetDir, setTargetDir] = useState<string | null>(null)
  // 导出文件夹名称：默认按导出范围（标注名 / 文件夹名 / 定稿 …）生成，用户可修改
  const [folderName, setFolderName] = useState('')
  // 用户是否手动改过文件夹名称：改过后不再随范围变化自动覆盖
  const [folderNameEdited, setFolderNameEdited] = useState(false)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ExportResult | null>(null)

  // 印刷交付色彩检查页：blockedFiles 非空即整页替换导出表单（不是小弹窗）
  const [blockedFiles, setBlockedFiles] = useState<ExportBlockedFile[] | null>(null)
  // 被拦截时的「导出范围」文案：重试成功后结果卡仍显示正确的范围
  const [pendingScopeText, setPendingScopeText] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [scanning, setScanning] = useState(false)

  // 导出范围相关状态
  const [scope, setScope] = useState<ExportScope>('final')
  const [groups, setGroups] = useState<FileGroup[]>([])
  const [groupId, setGroupId] = useState<string | undefined>(undefined)
  // 标注列表（只读）：供「按标注」选择导出范围
  const [labels, setLabels] = useState<Label[]>([])
  const [labelId, setLabelId] = useState<string | undefined>(undefined)
  const [files, setFiles] = useState<ProjectFile[]>([])
  const [filesLoading, setFilesLoading] = useState(false)
  const [allSelectedIds, setSelectedIds] = useState<string[]>([])
  const [keyword, setKeyword] = useState('')
  const filteredFiles = useMemo(() => {
    const q = keyword.trim().toLowerCase()
    return q ? files.filter(f => f.name.toLowerCase().includes(q)) : files
  }, [files, keyword])
  const selectedIds = useMemo(() => {
    const visible = new Set(filteredFiles.map(file => file.id))
    return allSelectedIds.filter(id => visible.has(id))
  }, [allSelectedIds, filteredFiles])
  const plan = useMemo(() => brandDeliveryRows(files, groups, { scope, fileIds: selectedIds, groupId, labelId }),
    [files, groups, scope, selectedIds, groupId, labelId])
  const [page, setPage] = useState(1)
  // 本次导出实际使用的范围文案：随结果一起展示，改范围后不会与旧结果错位
  const [resultScopeText, setResultScopeText] = useState('')

  // 被色彩检查拦截时的导出参数：检查页「重新检查并导出」原样重发，
  // 避免用户返回改选项后与当前列表错位（导出文件夹名称也一并保留在 options 里）
  const pendingOptionsRef = useRef<ExportOptions | null>(null)

  // 上一次的项目 id：用于区分「切换项目」与「同一项目的根目录加载完成」
  const prevProjectIdRef = useRef<string | null>(currentProjectId)
  // 用户是否通过「选择导出位置」手动改过目录：手动选择后不再被项目根目录覆盖
  const userPickedDirRef = useRef(false)

  /** 当前项目根目录：一键导出默认把导出文件夹放在这里。 */
  const projectRoot = useMemo(
    () => projects.find((p) => p.id === currentProjectId)?.rootPath ?? '',
    [projects, currentProjectId]
  )

  /**
   * 导出文件夹默认名称：
   * - 按标注 → 标注名；指定文件夹 → 文件夹名；
   * - 定稿 → 「定稿」；全部 → 「全部文件」；
   * - 手动选择 → 已选文件的共同标注名，没有共同标注则「导出文件」。
   */
  const defaultFolderName = useMemo(() => {
    if (scope === 'label') return labels.find((l) => l.id === labelId)?.name || '导出文件'
    if (scope === 'group') return groups.find((g) => g.id === groupId)?.name || '导出文件'
    if (scope === 'final') return finalLabelName()
    if (scope === 'all') return '全部文件'

    // scope = selected：逐个求标注交集，全部已选文件都有的标注才算「共同标注」
    if (selectedIds.length === 0) return '导出文件'
    const idSet = new Set(selectedIds)
    const picked = files.filter((f) => idSet.has(f.id))
    if (picked.length === 0) return '导出文件'
    let common: string[] | null = null
    for (const f of picked) {
      common = common === null ? [...f.labelIds] : common.filter((id) => f.labelIds.includes(id))
      if (common.length === 0) return '导出文件'
    }
    const commonSet = new Set(common ?? [])
    return labels.find((l) => commonSet.has(l.id))?.name || '导出文件'
  }, [scope, labelId, groupId, selectedIds, files, labels, groups])

  // 用户未手动改名时，默认名称随导出范围 / 标注 / 文件夹 / 已选文件自动更新
  useEffect(() => {
    if (folderNameEdited) return
    setFolderName(defaultFolderName)
  }, [defaultFolderName, folderNameEdited])

  // 切换项目 / 项目根目录变化：导出位置默认回到项目根目录；
  // 用户在该项目里手动选过的目录优先，不被覆盖
  useEffect(() => {
    const switched = prevProjectIdRef.current !== currentProjectId
    prevProjectIdRef.current = currentProjectId
    if (switched) userPickedDirRef.current = false
    if (userPickedDirRef.current) return
    const root = projectRoot.trim()
    setTargetDir(root || null)
  }, [currentProjectId, projectRoot])

  // 标注是全局的（不按项目区分），进入本页时读一次即可
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const r = await api.labels.list()
        if (cancelled) return
        if (r.ok && r.data) {
          setLabels(r.data)
        } else {
          message.error(r.error || '加载标注列表失败')
        }
      } catch (e) {
        if (!cancelled) message.error(e instanceof Error ? e.message : '加载标注列表失败')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // 切换项目：重新加载文件与汇总文件夹，并清空选择 / 搜索 / 结果 / 色彩检查页
  useEffect(() => {
    if (!currentProjectId) return
    let cancelled = false
    setFilesLoading(true)
    setFiles([])
    setGroups([])
    setSelectedIds([])
    setGroupId(undefined)
    setKeyword('')
    setPage(1)
    setResult(null)
    // 换项目后旧的拦截结果不再属于当前项目，一并清掉
    setBlockedFiles(null)
    pendingOptionsRef.current = null
    setPendingScopeText('')
    // 换项目后导出文件夹名称回到新项目的默认名称
    setFolderNameEdited(false)

    void (async () => {
      try {
        const [filesRes, groupsRes] = await Promise.all([
          api.files.list({ projectId: currentProjectId }),
          api.groups.list(currentProjectId)
        ])
        if (cancelled) return
        if (filesRes.ok && filesRes.data) {
          setFiles(filesRes.data)
        } else {
          message.error(filesRes.error || '加载文件列表失败')
        }
        if (groupsRes.ok && groupsRes.data) setGroups(groupsRes.data)
      } catch (e) {
        if (!cancelled) message.error(e instanceof Error ? e.message : '加载文件列表失败')
      } finally {
        if (!cancelled) setFilesLoading(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [currentProjectId])

  if (!currentProjectId) {
    return <Empty description="请先在左侧选择一个项目" />
  }

  const chooseDir = async (): Promise<void> => {
    const r = await api.export.chooseDir()
    if (r.ok) {
      // 取消选择时保留当前目录（默认是项目根目录），避免误清空
      if (r.data) {
        userPickedDirRef.current = true
        setTargetDir(r.data)
      }
    } else {
      message.error(r.error || '选择目录失败')
    }
  }

  /** 「恢复默认」：清掉手动编辑标记，名称回到按导出范围生成的默认值。 */
  const restoreDefaultFolderName = (): void => {
    setFolderNameEdited(false)
    setFolderName(defaultFolderName)
  }

  /** 勾选 / 取消勾选单个文件（保持勾选顺序，便于主进程按顺序导出）。 */
  const toggleFile = (id: string, checked: boolean): void => {
    setSelectedIds((prev) => {
      if (!checked) return prev.filter((x) => x !== id)
      return prev.includes(id) ? prev : [...prev, id]
    })
  }

  /** 全选：把当前搜索结果里的文件并入已选（保留此前勾选，便于分次挑选）。 */
  const selectAll = (): void => {
    setSelectedIds((prev) => {
      const merged = [...prev]
      const seen = new Set(prev)
      for (const f of filteredFiles) {
        if (seen.has(f.id)) continue
        seen.add(f.id)
        merged.push(f.id)
      }
      return merged
    })
  }

  /** 清空：取消全部勾选。 */
  const clearSelection = (): void => {
    setSelectedIds([])
  }

  /** 仅选「定稿」：用当前搜索结果中的定稿文件替换已选。 */
  const selectFinalOnly = (): void => {
    setSelectedIds(filteredFiles.filter((f) => f.isFinal).map((f) => f.id))
  }

  /** 按当前范围算出结果卡里展示的「导出范围」文案。 */
  const buildScopeText = (): string => {
    if (scope === 'all') return '全部文件'
    if (scope === 'group') {
      return `文件夹「${groups.find((g) => g.id === groupId)?.name ?? ''}」`
    }
    if (scope === 'selected') return `手动选择 ${selectedIds.length} 个`
    if (scope === 'label') return `标注「${labels.find((l) => l.id === labelId)?.name ?? ''}」`
    return finalScopeLabel()
  }

  /** 组装本次导出的 IPC 参数：范围互斥字段只带对应的那个。 */
  const buildOptions = (): ExportOptions => ({
    projectId: currentProjectId,
    expectedDelivery: plan.map(file => deliveryKey(file, file.isFinal)),
    includeLinkedImages,
    includeFonts,
    includeVersions,
    includeTable,
    targetDir: targetDir ?? undefined,
    // 空值交给主进程按标注兜底默认
    exportFolderName: folderName.trim() || undefined,
    scope,
    fileIds: scope === 'selected' ? [...selectedIds] : undefined,
    groupId: scope === 'group' ? groupId : undefined,
    labelId: scope === 'label' ? labelId : undefined
  })

  const run = async (): Promise<void> => {
    if (!targetDir) {
      message.warning('请先选择导出位置')
      return
    }
    // 手动选择 / 指定文件夹 / 按标注 需要额外校验，避免导出空集合
    if (scope === 'selected' && selectedIds.length === 0) {
      message.warning('请至少选择一个要导出的文件')
      return
    }
    if (scope === 'group' && !groupId) {
      message.warning('请先选择一个汇总文件夹')
      return
    }
    if (scope === 'label' && !labelId) {
      message.warning('请先选择标注')
      return
    }

    if (!plan.length) {
      message.warning('当前范围没有可交付文件，请核对筛选或定稿状态')
      return
    }
    const scopeText = buildScopeText()
    const options = buildOptions()

    const hide = message.loading('正在一键导出…', 0)
    setRunning(true)
    try {
      const r = await api.export.run(options)
      hide()
      if (r.ok && r.data) {
        if (r.data.cancelled) return
        // 印刷交付色彩检查未通过：主进程不建导出目录，直接切到独立检查页
        if (r.data.success === false) {
          const blocked = r.data.blockedFiles ?? []
          if (blocked.length > 0) {
            // 原样保存本次参数（含导出文件夹名称），检查页重试时不再读取表单
            pendingOptionsRef.current = options
            setPendingScopeText(scopeText)
            setBlockedFiles(blocked)
            message.warning(r.data.message || '印刷交付色彩检查未通过')
            return
          }
          message.error(r.data.message || '导出失败')
          return
        }
        setResult(r.data)
        setResultScopeText(scopeText)
        if (r.data.zipPath) message.success('导出完成')
        else message.warning(r.data.message || '文件夹已导出，ZIP 未生成')
        if (r.data.archiveWarning) message.warning(r.data.archiveWarning)
      } else {
        message.error(r.error || '导出失败')
      }
    } catch (e) {
      hide()
      message.error(e instanceof Error ? e.message : '导出失败')
    } finally {
      setRunning(false)
    }
  }

  /** 「返回导出」：清掉拦截状态回到导出表单（保留之前已成功的导出结果）。 */
  const backToExport = (): void => {
    pendingOptionsRef.current = null
    setPendingScopeText('')
    setBlockedFiles(null)
  }

  /** 在资源管理器中定位被拦截的文件，方便就地改色彩模式。 */
  const revealBlockedFile = async (fileId: string): Promise<void> => {
    const r = await api.files.reveal(fileId)
    if (!r.ok) message.error(r.error || '打开文件位置失败')
  }

  /** 重新扫描当前项目：刷新磁盘上的色彩模式等解析结果。 */
  const rescanProject = async (): Promise<void> => {
    setScanning(true)
    try {
      const r = await api.projects.scan(currentProjectId)
      if (!r.ok) {
        message.error(r.error || '重新扫描失败')
        return
      }
      // 扫描会更新色彩模式，顺手刷新本地文件列表，返回导出时不是旧数据
      const [filesRes, groupsRes] = await Promise.all([
        api.files.list({ projectId: currentProjectId }),
        api.groups.list(currentProjectId)
      ])
      if (!filesRes.ok || !filesRes.data || !groupsRes.ok || !groupsRes.data) {
        message.error('读取最新交付清单失败，请重新扫描')
        return
      }
      setFiles(filesRes.data)
      setGroups(groupsRes.data)
      message.success('已重新扫描当前项目')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '重新扫描失败')
    } finally {
      setScanning(false)
    }
  }

  /** 「重新检查并导出」：用拦截时保存的参数原样重发，通过则回到正常结果卡。 */
  const retryExport = async (): Promise<void> => {
    const options = pendingOptionsRef.current
    if (!options) {
      message.warning('导出参数已失效，请返回导出重新发起')
      return
    }

    const hide = message.loading('正在重新检查并导出…', 0)
    setRetrying(true)
    try {
      const r = await api.export.run(options)
      hide()
      if (r.ok && r.data) {
        if (r.data.cancelled) return
        if (r.data.success === false) {
          const blocked = r.data.blockedFiles ?? []
          if (blocked.length > 0) {
            // 仍有不符合的文件：只刷新列表，留在检查页
            setBlockedFiles(blocked)
            message.warning(`仍有 ${blocked.length} 个文件不是 CMYK`)
            return
          }
          message.error(r.data.message || '导出失败')
          return
        }
        // 检查通过：展示正常导出结果并关闭检查页
        setResult(r.data)
        setResultScopeText(pendingScopeText)
        backToExport()
        if (r.data.zipPath) message.success('导出完成')
        else message.warning(r.data.message || '文件夹已导出，ZIP 未生成')
        if (r.data.archiveWarning) message.warning(r.data.archiveWarning)
      } else {
        message.error(r.error || '导出失败')
      }
    } catch (e) {
      hide()
      message.error(e instanceof Error ? e.message : '导出失败')
    } finally {
      setRetrying(false)
    }
  }

  // 印刷交付色彩检查页：所有 hooks 均已在上方声明，这里整页替换导出表单，
  // 仍在功能页内容区里渲染（不 portal），顶部项目导航保持可见。
  if (blockedFiles) {
    return (
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <Card
          title={
            <Space size={8}>
              <WarningOutlined style={{ color: '#fa8c16' }} />
              印刷交付色彩检查
            </Space>
          }
          extra={
            <Button icon={<ArrowLeftOutlined />} onClick={backToExport}>
              返回导出
            </Button>
          }
        >
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Alert
              type="error"
              showIcon
              message={`印刷交付要求所有文件为 CMYK，当前 ${blockedFiles.length} 个文件不符合`}
              description={
                <span>
                  导出范围：{pendingScopeText}。请在 AI / PS 中把下列文件转为 CMYK
                  并保存，然后重新扫描项目再重新检查；本次导出不会创建任何导出目录。
                </span>
              }
            />

            <List
              size="small"
              bordered
              dataSource={blockedFiles}
              rowKey={(f) => f.fileId}
              renderItem={(f) => (
                <List.Item
                  actions={[
                    <Button
                      key="reveal"
                      size="small"
                      icon={<FolderOpenOutlined />}
                      onClick={() => void revealBlockedFile(f.fileId)}
                    >
                      打开文件位置
                    </Button>
                  ]}
                >
                  <Space direction="vertical" size={2} style={{ width: '100%' }}>
                    <Space size={8} wrap>
                      <Text strong style={{ wordBreak: 'break-all' }}>
                        {f.name}
                      </Text>
                      <BlockedColorModeTag mode={f.colorMode} />
                    </Space>
                    <Text type="secondary" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                      {f.relativePath}
                    </Text>
                  </Space>
                </List.Item>
              )}
            />

            <Space wrap>
              <Button
                icon={<ReloadOutlined />}
                loading={scanning}
                onClick={() => void rescanProject()}
              >
                重新扫描当前项目
              </Button>
              <Button
                type="primary"
                icon={<ExportOutlined />}
                loading={retrying}
                onClick={() => void retryExport()}
              >
                重新检查并导出
              </Button>
              <Button onClick={backToExport}>返回导出</Button>
            </Space>
          </Space>
        </Card>
      </Space>
    )
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card title="导出说明" size="small">
        <Typography.Paragraph style={{ marginBottom: 8 }}>
          一键导出会把当前项目里「导出范围」选中的文件，连同其链接图片、字体、版本快照等资源整理到目标目录，并可生成清单表格（xlsx）与压缩包（zip）。
        </Typography.Paragraph>
        <Typography.Text type="secondary">
          「{finalLabelName()}」判定：文件带有系统标注「{finalLabelName()}」（绿色标签）即视为
          {finalLabelName()}文件。
        </Typography.Text>
      </Card>

      <Card title="导出范围" size="small" extra={
        <Button size="small" disabled={running} loading={scanning} onClick={() => void rescanProject()}>扫描文件变化</Button>
      }>
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Radio.Group value={scope} onChange={(e) => setScope(e.target.value as ExportScope)}>
            <Space direction="vertical" size={4}>
              <Radio value="final">{finalScopeLabel()}</Radio>
              <Radio value="all">全部文件</Radio>
              <Radio value="group">指定文件夹</Radio>
              <Radio value="label">按标注</Radio>
              <Radio value="selected">手动选择文件</Radio>
            </Space>
          </Radio.Group>
          <details>
            <summary>核对交付清单 · {plan.length} 个文件，定稿使用确认快照，其余使用当前工作稿</summary>
            <List size="small" dataSource={plan} pagination={{ pageSize: 10 }}
              renderItem={file => <List.Item>
                {file.relativePath} · {file.isFinal
                  ? file.approvedVersion
                    ? `定稿快照 ${file.approvedVersion.versionId.slice(0, 8)}（${new Date(file.approvedVersion.confirmedAt).toLocaleString()}）`
                    : '请先确认定稿版本'
                  : file.offline ? '工作稿离线，跳过' : '当前工作稿'}
              </List.Item>} />
          </details>

          {scope === 'group' &&
            (groups.length === 0 ? (
              <Text type="secondary">还没有汇总文件夹，可到「文件库」创建</Text>
            ) : (
              <Select
                style={{ minWidth: 280 }}
                placeholder="请选择汇总文件夹"
                value={groupId}
                onChange={(v) => setGroupId(v)}
                options={groups.map((g) => ({
                  value: g.id,
                  label: `${g.name}(${g.fileIds.length})`
                }))}
              />
            ))}

          {scope === 'label' &&
            (labels.length === 0 ? (
              <Text type="secondary">还没有标注，可到「标注管理」创建</Text>
            ) : (
              <Space direction="vertical" size={4}>
                <Select
                  style={{ minWidth: 280 }}
                  placeholder="请选择标注"
                  value={labelId}
                  onChange={(v) => setLabelId(v)}
                  options={labels.map((l) => ({
                    value: l.id,
                    label: (
                      <Space size={8}>
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: l.color,
                            display: 'inline-block',
                            flexShrink: 0
                          }}
                        />
                        <span>{l.name}</span>
                      </Space>
                    )
                  }))}
                />
                {!labelId && <Text type="warning">请先选择标注</Text>}
                {labelId && labels.find((l) => l.id === labelId)?.name === printDeliveryLabelName() && (
                  <Text type="secondary">该标注属于印刷交付：导出前会检查所有文件是否为 CMYK</Text>
                )}
              </Space>
            ))}

          {scope === 'selected' && (
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Space wrap>
                <Text>
                  已选 <Text strong>{selectedIds.length}</Text> / 共 {filteredFiles.length} 个文件
                  {allSelectedIds.length > selectedIds.length && `，筛选外另有 ${allSelectedIds.length - selectedIds.length} 个已排除`}
                </Text>
                <Button size="small" onClick={selectAll}>
                  全选当前筛选
                </Button>
                <Button size="small" onClick={clearSelection}>
                  清空
                </Button>
                <Button size="small" onClick={selectFinalOnly}>
                  仅选「{finalLabelName()}」
                </Button>
              </Space>

              <Input
                allowClear
                prefix={<SearchOutlined />}
                placeholder="按文件名搜索"
                value={keyword}
                onChange={(e) => {
                  setKeyword(e.target.value)
                  setPage(1)
                }}
                style={{ maxWidth: 320 }}
              />

              <List
                size="small"
                bordered
                rowKey={(f) => f.id}
                loading={filesLoading}
                dataSource={filteredFiles}
                locale={{ emptyText: keyword.trim() ? '没有匹配的文件' : '该项目还没有文件' }}
                pagination={
                  filteredFiles.length > PAGE_SIZE
                    ? {
                        current: page,
                        pageSize: PAGE_SIZE,
                        total: filteredFiles.length,
                        showSizeChanger: false,
                        size: 'small',
                        onChange: (p: number) => setPage(p)
                      }
                    : false
                }
                renderItem={(f) => (
                  <List.Item>
                    <Checkbox
                      checked={selectedIds.includes(f.id)}
                      onChange={(e) => toggleFile(f.id, e.target.checked)}
                      style={{ width: '100%' }}
                    >
                      <Space size={8} wrap>
                        <span style={{ wordBreak: 'break-all' }}>{f.name}</span>
                        <Tag>{extLabel(f.ext)}</Tag>
                        {f.isFinal && <Tag color="success">{finalLabelName()}</Tag>}
                        <Text type="secondary">{formatSize(f.size)}</Text>
                      </Space>
                    </Checkbox>
                  </List.Item>
                )}
              />
            </Space>
          )}
        </Space>
      </Card>

      <Card title="导出选项">
        <Space direction="vertical" size={8}>
          <Checkbox
            checked={includeLinkedImages}
            onChange={(e) => setIncludeLinkedImages(e.target.checked)}
          >
            包含链接图
          </Checkbox>
          <Checkbox checked={includeFonts} onChange={(e) => setIncludeFonts(e.target.checked)}>
            包含本次作品引用的字体
          </Checkbox>
          <Checkbox
            checked={includeVersions}
            onChange={(e) => setIncludeVersions(e.target.checked)}
          >
            包含版本快照
          </Checkbox>
          <Checkbox checked={includeTable} onChange={(e) => setIncludeTable(e.target.checked)}>
            生成清单表格（xlsx）
          </Checkbox>
        </Space>
      </Card>

      <Card title="导出位置">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space wrap>
            <Button icon={<FolderOpenOutlined />} onClick={() => void chooseDir()}>
              选择导出位置
            </Button>
            <Typography.Text type={targetDir ? undefined : 'secondary'}>
              {targetDir || '尚未选择目录'}
            </Typography.Text>
          </Space>

          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <Text>导出文件夹名称</Text>
            <Space wrap>
              <Input
                allowClear
                maxLength={80}
                placeholder={defaultFolderName}
                value={folderName}
                onChange={(e) => {
                  // 手动改过名称后，不再被导出范围变化自动覆盖
                  setFolderNameEdited(true)
                  setFolderName(e.target.value)
                }}
                style={{ maxWidth: 320 }}
              />
              {folderNameEdited && (
                <Button size="small" onClick={restoreDefaultFolderName}>
                  恢复默认
                </Button>
              )}
            </Space>
            <Text type="secondary">
              将创建文件夹「{folderName.trim() || defaultFolderName}」
            </Text>
          </Space>

          {projectRoot && <Text type="secondary">默认位置：{projectRoot}</Text>}
          <Text type="secondary">默认存放在项目根目录，导出文件夹名称可修改</Text>

          <Button
            type="primary"
            icon={<ExportOutlined />}
            loading={running}
            disabled={scanning || filesLoading || !plan.length}
            onClick={() => void run()}
          >
            开始一键导出
          </Button>
        </Space>
      </Card>

      {result && (
        <Card title="导出结果">
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="导出文件数">
                {result.exportedFiles.length}
              </Descriptions.Item>
              <Descriptions.Item label="导出范围">{resultScopeText}</Descriptions.Item>
              <Descriptions.Item label="目标目录" span={2}>
                {result.targetDir}
              </Descriptions.Item>
              {result.zipPath && (
                <Descriptions.Item label="压缩包" span={2}>
                  {result.zipPath}
                </Descriptions.Item>
              )}
              {result.tablePath && (
                <Descriptions.Item label="清单表格" span={2}>
                  {result.tablePath}
                </Descriptions.Item>
              )}
            </Descriptions>

            {result.missingAssets.length > 0 ? (
              <Alert
                type="warning"
                showIcon
                message={`有 ${result.missingAssets.length} 个资源缺失`}
                description={
                  <List
                    size="small"
                    dataSource={result.missingAssets}
                    renderItem={(item) => <List.Item>{item}</List.Item>}
                    style={{ maxHeight: 200, overflow: 'auto' }}
                  />
                }
              />
            ) : (
              <Alert type="success" showIcon message="所有资源均已成功导出" />
            )}

            <Button
              icon={<FolderOpenOutlined />}
              onClick={() => void api.common.openPath(result.targetDir)}
            >
              打开导出目录
            </Button>
          </Space>
        </Card>
      )}
    </Space>
  )
}
