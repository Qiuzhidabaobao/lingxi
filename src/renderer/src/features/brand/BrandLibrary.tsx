// 品牌资产库 —— LOGO / 色值 / 字体 / 标准版式的统一管理页。
// 版本只追加不覆盖：项目引用绑定具体版本，母版更新后由用户在「项目引用」区主动同步。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  Alert,
  App,
  Button,
  Card,
  Collapse,
  Descriptions,
  Empty,
  Input,
  List,
  Modal,
  Select,
  Space,
  Spin,
  Tabs,
  Tag,
  Typography
} from 'antd'
import {
  DeleteOutlined,
  FileImageOutlined,
  FilePdfOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  HistoryOutlined,
  ImportOutlined,
  LinkOutlined,
  PlusOutlined,
  ReloadOutlined,
  ScanOutlined,
  SearchOutlined,
  SyncOutlined,
  UploadOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type {
  BrandAsset,
  BrandAssetKind,
  BrandAssetVersion,
  BrandLogoCandidate,
  BrandReference,
  BrandReferencesResult,
  ProjectFile
} from '@shared/types'

const { Text, Paragraph } = Typography

const KIND_ORDER: BrandAssetKind[] = ['logo', 'color', 'font', 'layout']

const KIND_LABELS: Record<BrandAssetKind, string> = {
  logo: 'LOGO',
  color: '色值',
  font: '字体',
  layout: '标准版式'
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

/** 「从项目中选择文件」时允许导入为 LOGO 的扩展名。 */
const LOGO_FILE_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.svg',
  '.webp',
  '.ai',
  '.psd',
  '.pdf'
])

const PREVIEW_BOX: CSSProperties = {
  height: 110,
  borderRadius: 8,
  background: '#fafafa',
  border: '1px solid #f0f0f0',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  overflow: 'hidden',
  marginBottom: 8,
  padding: 8,
  textAlign: 'center'
}

const COLOR_INPUT_STYLE: CSSProperties = {
  width: 38,
  height: 32,
  padding: 0,
  border: '1px solid #d9d9d9',
  borderRadius: 6,
  background: 'transparent',
  cursor: 'pointer',
  flex: '0 0 auto'
}

interface FileFilter {
  name: string
  extensions: string[]
}

/** 时间显示与文件库保持一致。 */
function formatTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '-'
  return d.toLocaleString('zh-CN', { hour12: false })
}

function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** 去掉文件扩展名，用作导入 LOGO 时的资产名称。 */
function baseNameOf(path: string): string {
  const name = fileNameOf(path)
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

function stripExtension(name: string, ext: string): string {
  const suffix = (ext || '').toLowerCase()
  if (suffix && name.toLowerCase().endsWith(suffix)) {
    return name.slice(0, name.length - suffix.length)
  }
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
}

function normalizeExt(ext: string): string {
  const value = (ext || '').trim().toLowerCase()
  if (!value) return ''
  return value.startsWith('.') ? value : `.${value}`
}

function extLabel(ext: string): string {
  return normalizeExt(ext).replace(/^\./, '').toUpperCase() || '未知'
}

/** 文件大小按 KB / MB 显示。 */
function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 KB'
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(1)} KB`
}

/** 当前版本自动识别出的品牌色，最多展示 6 个。 */
function paletteOf(asset: BrandAsset): string[] {
  const palette = currentVersionOf(asset)?.palette ?? []
  return palette.filter((hex) => isValidHexColor(hex)).slice(0, 6)
}

function isValidHexColor(value: string): boolean {
  return HEX_COLOR_RE.test(value.trim())
}

/** 原生 color 输入只接受 #RRGGBB，非法输入时回退默认色，避免控件报错。 */
function colorInputValue(value: string): string {
  const v = value.trim()
  return HEX_COLOR_RE.test(v) ? v : '#1677ff'
}

function currentVersionOf(asset: BrandAsset): BrandAssetVersion | undefined {
  return asset.versions.find((v) => v.version === asset.currentVersion)
}

/** 按资产类型限制「选择文件」弹窗中的扩展名。 */
function fileFiltersFor(kind: BrandAssetKind): FileFilter[] {
  if (kind === 'font') {
    return [{ name: '字体文件', extensions: ['ttf', 'otf', 'woff', 'woff2'] }]
  }
  if (kind === 'logo') {
    return [
      {
        name: 'LOGO 文件',
        extensions: ['png', 'jpg', 'jpeg', 'svg', 'webp', 'ai', 'psd', 'pdf']
      }
    ]
  }
  return [
    {
      name: '版式文件',
      extensions: ['pdf', 'png', 'jpg', 'jpeg', 'svg']
    }
  ]
}

/** 图片类预览：通过自定义协议读取资产版本，加载失败时隐藏图片并展示占位。 */
function ImagePreview({ asset }: { asset: BrandAsset }): JSX.Element {
  const [failed, setFailed] = useState(false)
  if (failed) {
    return (
      <div style={PREVIEW_BOX}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          暂无预览
        </Text>
      </div>
    )
  }
  return (
    <div style={PREVIEW_BOX}>
      <img
        src={`lingxi-brand://asset/${asset.id}@${asset.currentVersion}${
          asset.kind === 'logo' ? '?preview=1' : ''
        }`}
        alt={asset.name}
        loading="lazy"
        decoding="async"
        onError={() => setFailed(true)}
        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain' }}
      />
    </div>
  )
}

/** 字体预览：取版本文件 dataURL 动态注册 @font-face，取不到时退化为显示字体名称。 */
function FontPreview({ asset }: { asset: BrandAsset }): JSX.Element {
  const [dataUrl, setDataUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const version = currentVersionOf(asset)
  const fontName = version?.fontName?.trim() || asset.name
  const family = `BrandFont-${asset.id}`

  useEffect(() => {
    let cancelled = false
    setDataUrl(null)
    setFailed(false)
    void (async () => {
      try {
        const r = await api.brand.assetDataUrl(asset.id, asset.currentVersion)
        if (cancelled) return
        if (r.ok && r.data?.dataUrl) setDataUrl(r.data.dataUrl)
        else setFailed(true)
      } catch {
        if (!cancelled) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [asset.id, asset.currentVersion])

  useEffect(() => {
    if (!dataUrl) return
    const style = document.createElement('style')
    style.id = `lingxi-brand-font-${asset.id}`
    style.textContent = `@font-face{font-family:'${family}';src:url(${dataUrl});font-display:swap;}`
    document.head.appendChild(style)
    return () => {
      style.remove()
    }
  }, [dataUrl, family, asset.id])

  if (!dataUrl) {
    return (
      <div style={{ ...PREVIEW_BOX, flexDirection: 'column', gap: 4 }}>
        <Text strong style={{ fontSize: 18 }}>
          {fontName}
        </Text>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {failed ? '字体预览不可用' : '字体加载中…'}
        </Text>
      </div>
    )
  }

  return (
    <div style={{ ...PREVIEW_BOX, flexDirection: 'column', gap: 4 }}>
      <div style={{ fontFamily: `'${family}', sans-serif`, fontSize: 20, lineHeight: 1.4 }}>
        品牌字体示例 Aa 灵析管理
      </div>
      <Text type="secondary" style={{ fontSize: 12 }}>
        {fontName}
      </Text>
    </div>
  )
}

function AssetPreview({ asset }: { asset: BrandAsset }): JSX.Element {
  if (asset.kind === 'color') {
    const version = currentVersionOf(asset)
    const raw = version?.colorValue?.trim() ?? ''
    const color = isValidHexColor(raw) ? raw : '#d9d9d9'
    return (
      <div style={PREVIEW_BOX}>
        <Space size={12} align="center">
          <span
            style={{
              width: 64,
              height: 64,
              borderRadius: 8,
              background: color,
              border: '1px solid rgba(0, 0, 0, 0.08)',
              display: 'inline-block'
            }}
          />
          <Text code>{raw || '未设置色值'}</Text>
        </Space>
      </div>
    )
  }
  if (asset.kind === 'font') return <FontPreview asset={asset} />
  return <ImagePreview asset={asset} />
}

/** 资产范围：当前项目 / 其他项目合并资产。 */
type BrandScope = 'project' | 'other'

/** 资产卡片网格：自适应列宽，窄窗口自动单列。 */
const ASSET_GRID_STYLE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))',
  gap: 16
}

/** 屏外卡片跳过布局与绘制，避免一次性渲染大量卡片。 */
const ASSET_CARD_STYLE = {
  contentVisibility: 'auto',
  containIntrinsicSize: '460px'
} as CSSProperties

interface AssetCardProps {
  asset: BrandAsset
  historyOpen: boolean
  canReference: boolean
  projectLabel?: string
  onToggleHistory: (assetId: string) => void
  onOpenVersion: (asset: BrandAsset) => void
  onOpenReference: (asset: BrandAsset) => void
  onRemove: (asset: BrandAsset) => void
  onSupplement: () => void
  onCopyHex: (hex: string) => void
}

/**
 * 单个资产卡片：props 均为原始值或父组件稳定回调，
 * 配合 memo 让打开弹窗 / 切换范围等状态变化不再重渲染全部卡片。
 */
const AssetCard = memo(function AssetCard({
  asset,
  historyOpen,
  canReference,
  projectLabel,
  onToggleHistory,
  onOpenVersion,
  onOpenReference,
  onRemove,
  onSupplement,
  onCopyHex
}: AssetCardProps): JSX.Element {
  const palette = asset.kind === 'logo' ? paletteOf(asset) : []
  return (
    <Card
      size="small"
      title={<span style={{ fontWeight: 600 }}>{asset.name}</span>}
      extra={
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          v{asset.currentVersion}
        </Tag>
      }
      style={ASSET_CARD_STYLE}
    >
      <AssetPreview key={`${asset.id}@${asset.currentVersion}`} asset={asset} />

      {projectLabel ? (
        <div style={{ marginBottom: 8 }}>
          <Tag color="purple" style={{ marginInlineEnd: 0 }}>
            来源项目：{projectLabel}
          </Tag>
        </div>
      ) : null}

      {asset.kind === 'logo' ? (
        <div style={{ marginBottom: 8 }}>
          {palette.length > 0 ? (
            <Space size={[6, 6]} wrap>
              {palette.map((hex, index) => (
                <button
                  key={`${hex}-${index}`}
                  type="button"
                  title={`${hex}（点击复制）`}
                  onClick={() => onCopyHex(hex)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 4,
                    padding: '2px 6px 2px 2px',
                    borderRadius: 6,
                    border: '1px solid #f0f0f0',
                    background: '#fff',
                    cursor: 'pointer'
                  }}
                >
                  <span
                    style={{
                      width: 16,
                      height: 16,
                      borderRadius: 4,
                      background: hex,
                      display: 'inline-block'
                    }}
                  />
                  <span style={{ fontSize: 11, fontFamily: 'monospace' }}>{hex}</span>
                </button>
              ))}
            </Space>
          ) : (
            <div>
              <Text type="secondary" style={{ fontSize: 12 }}>
                未识别到色值，可从项目或其它位置补充 LOGO 文件
              </Text>
              <div style={{ marginTop: 4 }}>
                <Button size="small" type="link" style={{ padding: 0 }} onClick={onSupplement}>
                  补充 LOGO 文件
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : null}

      <Paragraph type="secondary" style={{ marginBottom: 0, minHeight: 22 }} ellipsis={{ rows: 2 }}>
        {asset.description || '暂无描述'}
      </Paragraph>

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 8,
          margin: '8px 0'
        }}
      >
        <Tag style={{ marginInlineEnd: 0 }}>当前版本 v{asset.currentVersion}</Tag>
        <Text type="secondary" style={{ fontSize: 12 }}>
          更新于 {formatTime(asset.updatedAt)}
        </Text>
      </div>

      <Space wrap size={[8, 8]}>
        <Button size="small" icon={<UploadOutlined />} onClick={() => onOpenVersion(asset)}>
          新增版本
        </Button>
        <Button
          size="small"
          icon={<LinkOutlined />}
          disabled={!canReference}
          title={!canReference ? '请先在顶部选择项目' : undefined}
          onClick={() => onOpenReference(asset)}
        >
          引用到当前项目
        </Button>
        <Button size="small" icon={<HistoryOutlined />} onClick={() => onToggleHistory(asset.id)}>
          版本历史
        </Button>
        <Button size="small" danger icon={<DeleteOutlined />} onClick={() => onRemove(asset)}>
          删除
        </Button>
      </Space>

      <Collapse
        ghost
        size="small"
        style={{ marginTop: 8 }}
        activeKey={historyOpen ? ['history'] : []}
        onChange={() => onToggleHistory(asset.id)}
        items={[
          {
            key: 'history',
            label: `版本历史（${asset.versions.length}）`,
            children:
              asset.versions.length > 0 ? (
                <List
                  size="small"
                  dataSource={[...asset.versions].sort((a, b) => b.version - a.version)}
                  rowKey={(v) => String(v.version)}
                  renderItem={(v) => (
                    <List.Item style={{ paddingInline: 0 }}>
                      <Space direction="vertical" size={2} style={{ width: '100%' }}>
                        <Space size={8} wrap>
                          <Tag color={v.version === asset.currentVersion ? 'green' : undefined}>
                            v{v.version}
                          </Tag>
                          <Text type="secondary" style={{ fontSize: 12 }}>
                            {formatTime(v.createdAt)}
                          </Text>
                          {v.version === asset.currentVersion ? <Tag color="blue">当前</Tag> : null}
                        </Space>
                        {v.note ? <Text style={{ fontSize: 12 }}>{v.note}</Text> : null}
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {[v.colorValue, v.fontName, v.fileName].filter(Boolean).join(' · ') || '—'}
                        </Text>
                      </Space>
                    </List.Item>
                  )}
                />
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无版本" />
              )
          }
        ]}
      />
    </Card>
  )
})

export default function BrandLibrary(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)
  const currentProjectName = useAppStore((s) => s.currentProjectName)
  const projects = useAppStore((s) => s.projects)
  const { message, modal } = App.useApp()

  // ---------------- 资产列表 ----------------
  const [assets, setAssets] = useState<BrandAsset[]>([])
  const [assetsLoading, setAssetsLoading] = useState(true)
  const [activeKind, setActiveKind] = useState<BrandAssetKind>('logo')
  // 页面视图范围：默认只看当前项目，其它项目资产收纳在「其他资产」。
  const [scope, setScope] = useState<BrandScope>('project')
  const [historyOpenIds, setHistoryOpenIds] = useState<Set<string>>(new Set())

  // ---------------- 项目引用 ----------------
  // 同时记录数据所属项目，避免快速切换项目时把上一项目的结果误当成当前项目的引用。
  const [refsState, setRefsState] = useState<{
    projectId: string
    data: BrandReferencesResult
  } | null>(null)
  const [refsLoading, setRefsLoading] = useState(false)
  const [refsError, setRefsError] = useState<string | null>(null)
  const [refsToken, setRefsToken] = useState(0)
  const [syncingIds, setSyncingIds] = useState<Set<string>>(new Set())
  const [batchSyncing, setBatchSyncing] = useState(false)
  // 已提示过的「项目 + 过期版本组合」，避免加载后反复弹同一个确认框。
  const remindedKeyRef = useRef('')

  // ---------------- LOGO 自动识别 ----------------
  const [logoCandidates, setLogoCandidates] = useState<BrandLogoCandidate[]>([])
  const [discovering, setDiscovering] = useState(false)
  const [discoveryDone, setDiscoveryDone] = useState(false)
  const [candidateOpen, setCandidateOpen] = useState(false)
  const [importingCandidateIds, setImportingCandidateIds] = useState<Set<string>>(new Set())
  const [importingAllCandidates, setImportingAllCandidates] = useState(false)
  // 记录已自动识别过的项目 id：同一项目只识别一次，切换项目后重置。
  const discoveryProjectRef = useRef<string | null>(null)
  // 识别请求序号：项目切换时丢弃旧项目的结果，避免串项目。
  const discoveryTokenRef = useRef(0)

  // ---------------- 弹窗状态 ----------------
  const [exporting, setExporting] = useState(false)
  const [picking, setPicking] = useState(false)

  const [createOpen, setCreateOpen] = useState(false)
  const [createMode, setCreateMode] = useState<'create' | 'import-logo'>('create')
  const [createKind, setCreateKind] = useState<BrandAssetKind>('logo')
  const [createName, setCreateName] = useState('')
  const [createDesc, setCreateDesc] = useState('')
  const [createColor, setCreateColor] = useState('#1677ff')
  const [createFile, setCreateFile] = useState('')
  const [createFontName, setCreateFontName] = useState('')
  const [creating, setCreating] = useState(false)

  // 从当前项目文件库补充 LOGO。
  const [projectFileOpen, setProjectFileOpen] = useState(false)
  const [projectFiles, setProjectFiles] = useState<ProjectFile[]>([])
  const [projectFilesLoading, setProjectFilesLoading] = useState(false)
  const [projectFileKeyword, setProjectFileKeyword] = useState('')
  const [projectImportingId, setProjectImportingId] = useState<string | null>(null)
  // 无 palette 时的「补充 LOGO 文件」来源选择。
  const [logoSourceOpen, setLogoSourceOpen] = useState(false)

  const [versionAsset, setVersionAsset] = useState<BrandAsset | null>(null)
  const [versionFile, setVersionFile] = useState('')
  const [versionColor, setVersionColor] = useState('#1677ff')
  const [versionFontName, setVersionFontName] = useState('')
  const [versionNote, setVersionNote] = useState('')
  const [addingVersion, setAddingVersion] = useState(false)

  const [referenceAsset, setReferenceAsset] = useState<BrandAsset | null>(null)
  const [referenceLabel, setReferenceLabel] = useState('项目引用')
  const [referencing, setReferencing] = useState(false)

  const refsData = refsState && refsState.projectId === currentProjectId ? refsState.data : null
  const outdatedRefs = refsData?.outdated ?? []
  const pendingCandidates = useMemo(
    () => logoCandidates.filter((c) => !c.importedAssetId),
    [logoCandidates]
  )

  const loadAssets = useCallback(async (): Promise<BrandAsset[]> => {
    setAssetsLoading(true)
    try {
      const r = await api.brand.list()
      if (r.ok && r.data) {
        setAssets(r.data.assets)
        return r.data.assets
      }
      message.error(r.error || '加载品牌资产失败')
    } catch (e) {
      message.error(e instanceof Error ? e.message : '加载品牌资产失败')
    } finally {
      setAssetsLoading(false)
    }
    return []
  }, [message])

  useEffect(() => {
    void loadAssets()
  }, [loadAssets])

  // 项目 id -> 项目名，供「其他资产」分组标题与来源标签使用。
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const project of projects) map.set(project.id, project.name)
    return map
  }, [projects])

  // 当前项目范围：手动创建的资产（无 sourceProjectId）与来源即当前项目的资产。
  const projectScopeAssets = useMemo(
    () =>
      assets.filter(
        (asset) => !asset.sourceProjectId || asset.sourceProjectId === currentProjectId
      ),
    [assets, currentProjectId]
  )

  // 其他项目范围：带来源项目且不是当前项目的资产。
  const otherProjectAssets = useMemo(
    () =>
      assets.filter(
        (asset) => Boolean(asset.sourceProjectId) && asset.sourceProjectId !== currentProjectId
      ),
    [assets, currentProjectId]
  )

  const scopedAssets = useMemo(
    () => (scope === 'other' ? otherProjectAssets : projectScopeAssets),
    [scope, otherProjectAssets, projectScopeAssets]
  )

  // 当前范围的资产按类型分组，组内按最近更新时间倒序。
  const groupedAssets = useMemo(() => {
    const map: Record<BrandAssetKind, BrandAsset[]> = {
      logo: [],
      color: [],
      font: [],
      layout: []
    }
    for (const asset of [...scopedAssets].sort((a, b) => b.updatedAt - a.updatedAt)) {
      map[asset.kind].push(asset)
    }
    return map
  }, [scopedAssets])

  // 其他项目资产按来源项目分组，供「其他资产」范围的项目卡片区使用。
  const otherGroups = useMemo(() => {
    const map = new Map<string, BrandAsset[]>()
    for (const asset of [...otherProjectAssets].sort((a, b) => b.updatedAt - a.updatedAt)) {
      const projectId = asset.sourceProjectId
      if (!projectId) continue
      const list = map.get(projectId)
      if (list) list.push(asset)
      else map.set(projectId, [asset])
    }
    return Array.from(map, ([projectId, groupAssets]) => ({
      projectId,
      projectName: projectNameById.get(projectId) ?? '未知项目',
      assets: groupAssets
    }))
  }, [otherProjectAssets, projectNameById])

  // 「其他资产」下拉选项上的数量。
  const otherAssetCount = otherProjectAssets.length

  const assetMap = useMemo(() => {
    const map = new Map<string, BrandAsset>()
    for (const asset of assets) map.set(asset.id, asset)
    return map
  }, [assets])

  // 「从项目中选择文件」：只列出可作为 LOGO 的扩展名，并按文件名搜索。
  const filteredProjectFiles = useMemo(() => {
    const list = projectFiles.filter((file) => LOGO_FILE_EXTENSIONS.has(normalizeExt(file.ext)))
    const keyword = projectFileKeyword.trim().toLowerCase()
    return keyword ? list.filter((file) => file.name.toLowerCase().includes(keyword)) : list
  }, [projectFiles, projectFileKeyword])

  /** 批量导入候选 LOGO；只由用户显式触发，不再自动导入。 */
  const importLogoCandidates = useCallback(
    async (list: BrandLogoCandidate[]): Promise<void> => {
      const targets = list.filter((c) => !c.importedAssetId)
      if (targets.length === 0) return
      setImportingAllCandidates(true)
      const imported = new Map<string, string>()
      let failed = 0
      for (const candidate of targets) {
        try {
          const r = await api.brand.importLogo({ fileId: candidate.fileId })
          if (r.ok && r.data) imported.set(candidate.fileId, r.data.id)
          else failed += 1
        } catch {
          failed += 1
        }
      }
      setImportingAllCandidates(false)
      if (imported.size > 0) {
        setLogoCandidates((prev) =>
          prev.map((c) => {
            const assetId = imported.get(c.fileId)
            return assetId ? { ...c, importedAssetId: assetId } : c
          })
        )
        message.success(`已导入 ${imported.size} 个 LOGO 并提取色值`)
        await loadAssets()
        setRefsToken((v) => v + 1)
      }
      if (failed > 0) message.error(`${failed} 个 LOGO 导入失败`)
    },
    [loadAssets, message]
  )

  /** 识别当前项目的 LOGO 文件；只展示候选，是否导入交由用户决定。 */
  const runDiscovery = useCallback(
    async (notifyEmpty = false): Promise<void> => {
      const projectId = currentProjectId
      if (!projectId) {
        setLogoCandidates([])
        setDiscoveryDone(true)
        return
      }
      const token = discoveryTokenRef.current + 1
      discoveryTokenRef.current = token
      setDiscovering(true)
      try {
        const r = await api.brand.discoverLogos(projectId)
        // 扫描期间切换了项目：丢弃旧项目的结果。
        if (discoveryTokenRef.current !== token) return
        if (!r.ok || !r.data) {
          message.error(r.error || '识别 LOGO 文件失败')
          return
        }
        const candidates = r.data
        setLogoCandidates(candidates)
        if (notifyEmpty) {
          if (candidates.length === 0) message.info('文件库里没有找到 logo 命名的文件')
          else if (candidates.every((c) => c.importedAssetId)) message.info('未发现新的 LOGO 文件')
        }
      } catch (e) {
        if (discoveryTokenRef.current !== token) return
        message.error(e instanceof Error ? e.message : '识别 LOGO 文件失败')
      } finally {
        if (discoveryTokenRef.current === token) {
          setDiscovering(false)
          setDiscoveryDone(true)
        }
      }
    },
    [currentProjectId, message]
  )

  // 切换项目时重置识别状态、范围与弹窗，避免上一项目的候选 / 文件混入新项目。
  useEffect(() => {
    discoveryTokenRef.current += 1
    discoveryProjectRef.current = null
    setScope('project')
    setLogoCandidates([])
    setDiscoveryDone(false)
    setCandidateOpen(false)
    setLogoSourceOpen(false)
    setProjectFileKeyword('')
  }, [currentProjectId])

  // 每个项目首次加载完成后自动识别一次；ref 记录项目 id，资产刷新不会重复扫描。
  useEffect(() => {
    if (assetsLoading) return
    if (!currentProjectId) {
      setLogoCandidates([])
      setDiscoveryDone(true)
      return
    }
    if (discoveryProjectRef.current === currentProjectId) return
    discoveryProjectRef.current = currentProjectId
    void runDiscovery()
  }, [assetsLoading, currentProjectId, runDiscovery])

  const loadProjectFiles = useCallback(
    async (projectId: string): Promise<void> => {
      setProjectFilesLoading(true)
      try {
        const r = await api.files.list({ projectId })
        if (r.ok && r.data) {
          setProjectFiles(r.data)
        } else {
          setProjectFiles([])
          message.error(r.error || '加载项目文件失败')
        }
      } catch (e) {
        setProjectFiles([])
        message.error(e instanceof Error ? e.message : '加载项目文件失败')
      } finally {
        setProjectFilesLoading(false)
      }
    },
    [message]
  )

  // 切换项目时关闭「从项目中选择文件」，避免把上一项目的文件列表带过去。
  useEffect(() => {
    setProjectFileOpen(false)
  }, [currentProjectId])

  // 切换项目时清空提示记录，让新项目加载完成后仍能提醒一次。
  useEffect(() => {
    remindedKeyRef.current = ''
  }, [currentProjectId])

  useEffect(() => {
    if (!currentProjectId) {
      setRefsState(null)
      setRefsLoading(false)
      setRefsError(null)
      return
    }
    let cancelled = false
    const projectId = currentProjectId
    setRefsLoading(true)
    setRefsError(null)
    void (async () => {
      try {
        const r = await api.brand.references(projectId)
        if (cancelled) return
        if (r.ok && r.data) {
          setRefsState({ projectId, data: r.data })
        } else {
          setRefsState(null)
          setRefsError(r.error || '加载项目引用失败')
          message.error(r.error || '加载项目引用失败')
        }
      } catch (e) {
        if (!cancelled) {
          const detail = e instanceof Error ? e.message : '加载项目引用失败'
          setRefsState(null)
          setRefsError(detail)
          message.error(detail)
        }
      } finally {
        if (!cancelled) setRefsLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [currentProjectId, refsToken, message])

  /** 逐个同步引用（后端要求按引用 id 同步），失败计数后统一提示。 */
  const syncReferences = useCallback(
    async (ids: string[], batch = false): Promise<void> => {
      if (ids.length === 0) return
      if (batch) setBatchSyncing(true)
      setSyncingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.add(id)
        return next
      })
      let ok = 0
      let failed = 0
      for (const id of ids) {
        try {
          const r = await api.brand.syncReference(id)
          if (r.ok) ok += 1
          else failed += 1
        } catch {
          failed += 1
        }
      }
      setSyncingIds((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      if (batch) setBatchSyncing(false)
      if (ok > 0) message.success(`已同步 ${ok} 个品牌引用`)
      if (failed > 0) message.error(`${failed} 个品牌引用同步失败`)
      setRefsToken((v) => v + 1)
    },
    [message]
  )

  // 加载后发现过期引用：弹一次确认，确认后逐个同步。
  useEffect(() => {
    if (!currentProjectId || !refsState || refsState.projectId !== currentProjectId) return
    const outdated = refsState.data.outdated
    if (outdated.length === 0) return
    const key = `${currentProjectId}:${outdated
      .map((r) => `${r.id}@${r.currentVersion}`)
      .sort()
      .join('|')}`
    if (remindedKeyRef.current === key) return
    remindedKeyRef.current = key
    const ids = outdated.map((r) => r.id)
    const count = ids.length
    modal.confirm({
      title: '检测到品牌资产有新版本',
      content: `检测到 ${count} 个品牌资产有新版本，是否同步项目内引用？同步后这些引用会绑定到最新版本。`,
      okText: '全部同步',
      cancelText: '稍后处理',
      async onOk() {
        await syncReferences(ids, true)
      }
    })
  }, [currentProjectId, refsState, modal, syncReferences])

  const syncAll = (): void => {
    void syncReferences(
      outdatedRefs.map((r) => r.id),
      true
    )
  }

  const handleUnreference = (ref: BrandReference): void => {
    const assetName =
      assetMap.get(ref.assetId)?.name ??
      refsData?.outdated.find((o) => o.id === ref.id)?.assetName ??
      '该品牌资产'
    modal.confirm({
      title: '取消引用',
      content: `确定取消「${assetName}」在当前项目中的引用吗？不会影响品牌资产本身。`,
      okText: '取消引用',
      okButtonProps: { danger: true },
      cancelText: '保留',
      async onOk() {
        const r = await api.brand.unreference(ref.id)
        if (r.ok) {
          message.success('已取消引用')
          setRefsToken((v) => v + 1)
        } else {
          message.error(r.error || '取消引用失败')
        }
      }
    })
  }

  const handleRemoveAsset = useCallback(
    (asset: BrandAsset): void => {
      modal.confirm({
        title: '删除品牌资产',
        content: `确定删除「${asset.name}」吗？其全部版本与项目内引用会一并删除，且不可恢复。`,
        okText: '删除',
        okButtonProps: { danger: true },
        cancelText: '取消',
        async onOk() {
          const r = await api.brand.remove(asset.id)
          if (!r.ok) {
            message.error(r.error || '删除品牌资产失败')
            return
          }
          message.success(`已删除「${asset.name}」`)
          await loadAssets()
          setRefsToken((v) => v + 1)
        }
      })
    },
    [loadAssets, message, modal]
  )

  const handleOpenExportedPath = async (path: string): Promise<void> => {
    try {
      const r = await api.common.openPath(path)
      if (!r.ok) message.error(r.error || '打开路径失败')
      else if (r.data) message.error(r.data)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '打开路径失败')
    }
  }

  const handleExportPdf = async (): Promise<void> => {
    setExporting(true)
    try {
      const r = await api.brand.exportPdf(currentProjectId ?? undefined)
      if (!r.ok) {
        message.error(r.error || '导出品牌规范 PDF 失败')
        return
      }
      if (r.data?.canceled) {
        message.info('已取消导出')
        return
      }
      const path = r.data?.path
      message.success({
        content: (
          <Space size={8}>
            <span>品牌规范 PDF 已导出</span>
            {path ? (
              <Button
                type="link"
                size="small"
                style={{ padding: 0 }}
                onClick={() => void handleOpenExportedPath(path)}
              >
                打开路径
              </Button>
            ) : null}
          </Space>
        ),
        duration: 8
      })
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导出品牌规范 PDF 失败')
    } finally {
      setExporting(false)
    }
  }

  const pickFile = async (
    kind: BrandAssetKind,
    onPicked: (path: string) => void
  ): Promise<void> => {
    setPicking(true)
    try {
      const r = await api.common.openFile(fileFiltersFor(kind))
      if (!r.ok) {
        message.error(r.error || '选择文件失败')
        return
      }
      if (r.data) onPicked(r.data)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '选择文件失败')
    } finally {
      setPicking(false)
    }
  }

  // ---------------- LOGO 补充 / 导入 ----------------
  const copyHexColor = useCallback(
    async (hex: string): Promise<void> => {
      try {
        if (!navigator.clipboard) {
          message.warning(`请手动复制 ${hex}`)
          return
        }
        await navigator.clipboard.writeText(hex)
        message.success(`已复制 ${hex}`)
      } catch {
        message.warning(`复制失败，请手动复制 ${hex}`)
      }
    },
    [message]
  )

  const openLogoSupplement = useCallback((): void => {
    setLogoSourceOpen(true)
  }, [])

  const openProjectFileModal = (): void => {
    const projectId = currentProjectId
    if (!projectId) {
      message.warning('请先在顶部选择项目')
      return
    }
    setProjectFileKeyword('')
    setProjectFiles([])
    setProjectFileOpen(true)
    void loadProjectFiles(projectId)
  }

  const importProjectFile = async (file: ProjectFile): Promise<void> => {
    setProjectImportingId(file.id)
    try {
      const name = stripExtension(file.name, file.ext)
      const r = await api.brand.importLogo({ fileId: file.id, name })
      const asset = r.data
      if (!r.ok || !asset) {
        message.error(r.error || '导入 LOGO 失败')
        return
      }
      message.success(`已导入「${name}」并提取色值`)
      setProjectFileOpen(false)
      setLogoCandidates((prev) =>
        prev.map((c) =>
          c.fileId === file.id ? { ...c, importedAssetId: asset.id } : c
        )
      )
      await loadAssets()
      setRefsToken((v) => v + 1)
      void runDiscovery()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导入 LOGO 失败')
    } finally {
      setProjectImportingId(null)
    }
  }

  const importOneCandidate = async (candidate: BrandLogoCandidate): Promise<void> => {
    if (candidate.importedAssetId) return
    setImportingCandidateIds((prev) => {
      const next = new Set(prev)
      next.add(candidate.fileId)
      return next
    })
    try {
      const r = await api.brand.importLogo({ fileId: candidate.fileId })
      const asset = r.data
      if (!r.ok || !asset) {
        message.error(r.error || '导入 LOGO 失败')
        return
      }
      message.success(`已导入「${candidate.name}」并提取色值`)
      setLogoCandidates((prev) =>
        prev.map((c) =>
          c.fileId === candidate.fileId ? { ...c, importedAssetId: asset.id } : c
        )
      )
      await loadAssets()
      setRefsToken((v) => v + 1)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导入 LOGO 失败')
    } finally {
      setImportingCandidateIds((prev) => {
        const next = new Set(prev)
        next.delete(candidate.fileId)
        return next
      })
    }
  }

  const openOtherLogoImport = (): void => {
    setCreateMode('import-logo')
    setCreateKind('logo')
    setCreateName('')
    setCreateDesc('')
    setCreateColor('#1677ff')
    setCreateFile('')
    setCreateFontName('')
    setCreateOpen(true)
  }

  // ---------------- 新建资产 ----------------
  const openCreateModal = (): void => {
    setCreateMode('create')
    setCreateKind('logo')
    setCreateName('')
    setCreateDesc('')
    setCreateColor('#1677ff')
    setCreateFile('')
    setCreateFontName('')
    setCreateOpen(true)
  }

  const handleCreateKindChange = (kind: BrandAssetKind): void => {
    setCreateKind(kind)
    // 切换类型后旧文件 / 字体名不再适用，避免提交出与类型不符的数据。
    setCreateFile('')
    setCreateFontName('')
  }

  /** 从其他位置导入 LOGO：复用新建弹窗的选文件流程，走 importLogo 以自动提取色值。 */
  const handleExternalLogoImport = async (): Promise<void> => {
    if (!createFile) {
      message.warning('请选择 LOGO 文件')
      return
    }
    setCreating(true)
    try {
      const name = createName.trim() || baseNameOf(createFile)
      const r = await api.brand.importLogo({ filePath: createFile, name })
      const asset = r.data
      if (!r.ok || !asset) {
        message.error(r.error || '导入 LOGO 失败')
        return
      }
      message.success('已导入 LOGO 并提取色值')
      setCreateOpen(false)
      await loadAssets()
      setRefsToken((v) => v + 1)
      void runDiscovery()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '导入 LOGO 失败')
    } finally {
      setCreating(false)
    }
  }

  const handleCreate = async (): Promise<void> => {
    if (createMode === 'import-logo') {
      await handleExternalLogoImport()
      return
    }
    const name = createName.trim()
    if (!name) {
      message.warning('请输入资产名称')
      return
    }
    let colorValue: string | undefined
    if (createKind === 'color') {
      if (!isValidHexColor(createColor)) {
        message.warning('请输入合法的十六进制色值，如 #1677FF')
        return
      }
      colorValue = createColor.trim().toUpperCase()
    } else if (!createFile) {
      message.warning('请选择资产文件')
      return
    }
    setCreating(true)
    try {
      const r = await api.brand.create({
        kind: createKind,
        name,
        description: createDesc.trim() || undefined,
        filePath: createKind === 'color' ? undefined : createFile,
        colorValue,
        fontName: createKind === 'font' ? createFontName.trim() || undefined : undefined
      })
      if (!r.ok) {
        message.error(r.error || '创建品牌资产失败')
        return
      }
      message.success(`已创建品牌资产「${name}」`)
      setActiveKind(createKind)
      setCreateOpen(false)
      await loadAssets()
    } catch (e) {
      message.error(e instanceof Error ? e.message : '创建品牌资产失败')
    } finally {
      setCreating(false)
    }
  }

  // ---------------- 新增版本 ----------------
  const openVersionModal = useCallback((asset: BrandAsset): void => {
    const version = currentVersionOf(asset)
    setVersionAsset(asset)
    setVersionFile('')
    setVersionColor(
      version && version.colorValue && isValidHexColor(version.colorValue)
        ? version.colorValue.toUpperCase()
        : '#1677ff'
    )
    setVersionFontName(version?.fontName || '')
    setVersionNote('')
  }, [])

  const handleAddVersion = async (): Promise<void> => {
    const asset = versionAsset
    if (!asset) return
    let colorValue: string | undefined
    if (asset.kind === 'color') {
      if (!isValidHexColor(versionColor)) {
        message.warning('请输入合法的十六进制色值，如 #1677FF')
        return
      }
      colorValue = versionColor.trim().toUpperCase()
    } else if (!versionFile) {
      message.warning('请选择新版本文件')
      return
    }
    setAddingVersion(true)
    try {
      const r = await api.brand.addVersion({
        assetId: asset.id,
        filePath: asset.kind === 'color' ? undefined : versionFile,
        colorValue,
        fontName: asset.kind === 'font' ? versionFontName.trim() || undefined : undefined,
        note: versionNote.trim() || undefined
      })
      if (!r.ok) {
        message.error(r.error || '新增版本失败')
        return
      }
      message.success(
        r.data ? `已新增版本 v${r.data.currentVersion}` : `已为「${asset.name}」新增版本`
      )
      setVersionAsset(null)
      await loadAssets()
      // 当前版本变化后，项目内引用可能变为过期，刷新引用区。
      setRefsToken((v) => v + 1)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '新增版本失败')
    } finally {
      setAddingVersion(false)
    }
  }

  // ---------------- 引用到项目 ----------------
  const openReferenceModal = useCallback(
    (asset: BrandAsset): void => {
      if (!currentProjectId) {
        message.warning('请先在顶部选择项目')
        return
      }
      setReferenceAsset(asset)
      setReferenceLabel('项目引用')
    },
    [currentProjectId, message]
  )

  const handleReference = async (): Promise<void> => {
    const asset = referenceAsset
    const projectId = currentProjectId
    if (!asset) return
    if (!projectId) {
      message.warning('请先在顶部选择项目')
      return
    }
    setReferencing(true)
    try {
      const label = referenceLabel.trim() || '项目引用'
      const r = await api.brand.reference(projectId, asset.id, label)
      if (!r.ok) {
        message.error(r.error || '引用失败')
        return
      }
      message.success(`已引用「${asset.name}」到当前项目`)
      setReferenceAsset(null)
      setRefsToken((v) => v + 1)
    } catch (e) {
      message.error(e instanceof Error ? e.message : '引用失败')
    } finally {
      setReferencing(false)
    }
  }

  const toggleHistory = useCallback((assetId: string): void => {
    setHistoryOpenIds((prev) => {
      const next = new Set(prev)
      if (next.has(assetId)) next.delete(assetId)
      else next.add(assetId)
      return next
    })
  }, [])

  /** 切换资产范围：离开当前项目范围时关闭项目内弹窗。 */
  const handleScopeChange = useCallback((next: BrandScope): void => {
    setScope(next)
    if (next === 'other') {
      setCandidateOpen(false)
      setLogoSourceOpen(false)
    }
  }, [])

  const renderAssetGroup = (kind: BrandAssetKind): JSX.Element => {
    if (assetsLoading) {
      return (
        <div style={{ padding: '32px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      )
    }
    const list = groupedAssets[kind]
    if (list.length === 0) {
      if (kind === 'logo') {
        if (!discoveryDone) {
          return (
            <div style={{ padding: '32px 0', textAlign: 'center' }}>
              <Spin />
            </div>
          )
        }
        if (pendingCandidates.length > 0) {
          return (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description={`文件库中有 ${pendingCandidates.length} 个 LOGO 文件待导入`}
            >
              <Button type="primary" onClick={() => setCandidateOpen(true)}>
                查看并导入
              </Button>
            </Empty>
          )
        }
        return (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="文件库里没有找到 logo 命名的文件"
          >
            <Space direction="vertical" size={8} align="center">
              <Space wrap>
                <Button
                  type="primary"
                  icon={<FolderOutlined />}
                  disabled={!currentProjectId}
                  title={!currentProjectId ? '请先在顶部选择项目' : undefined}
                  onClick={openProjectFileModal}
                >
                  从项目中选择文件
                </Button>
                <Button icon={<ImportOutlined />} onClick={openOtherLogoImport}>
                  从其他位置选择文件
                </Button>
              </Space>
              {!currentProjectId ? (
                <Text type="secondary" style={{ fontSize: 12 }}>
                  请先在顶部选择项目，才能从项目中选择文件
                </Text>
              ) : null}
            </Space>
          </Empty>
        )
      }
      return (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={`暂无${KIND_LABELS[kind]}资产`}
        />
      )
    }
    return (
      <div style={ASSET_GRID_STYLE}>
        {list.map((asset) => (
          <AssetCard
            key={asset.id}
            asset={asset}
            historyOpen={historyOpenIds.has(asset.id)}
            canReference={Boolean(currentProjectId)}
            onToggleHistory={toggleHistory}
            onOpenVersion={openVersionModal}
            onOpenReference={openReferenceModal}
            onRemove={handleRemoveAsset}
            onSupplement={openLogoSupplement}
            onCopyHex={copyHexColor}
          />
        ))}
      </div>
    )
  }

  /** 其他项目资产：按来源项目分组的卡片区，不与当前项目的 Tabs 混排。 */
  const renderOtherAssets = (): JSX.Element => {
    if (assetsLoading) {
      return (
        <div style={{ padding: '32px 0', textAlign: 'center' }}>
          <Spin />
        </div>
      )
    }
    if (otherGroups.length === 0) {
      return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="其他项目暂无品牌资产" />
    }
    return (
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        {otherGroups.map((group) => (
          <Card
            key={group.projectId}
            size="small"
            title={`${group.projectName}（${group.assets.length}）`}
          >
            <div style={ASSET_GRID_STYLE}>
              {group.assets.map((asset) => (
                <AssetCard
                  key={asset.id}
                  asset={asset}
                  historyOpen={historyOpenIds.has(asset.id)}
                  canReference={Boolean(currentProjectId)}
                  projectLabel={group.projectName}
                  onToggleHistory={toggleHistory}
                  onOpenVersion={openVersionModal}
                  onOpenReference={openReferenceModal}
                  onRemove={handleRemoveAsset}
                  onSupplement={openLogoSupplement}
                  onCopyHex={copyHexColor}
                />
              ))}
            </div>
          </Card>
        ))}
      </Space>
    )
  }

  const renderReference = (ref: BrandReference): JSX.Element => {
    const asset = assetMap.get(ref.assetId)
    const outdatedInfo = refsData?.outdated.find((o) => o.id === ref.id)
    const name = asset?.name ?? outdatedInfo?.assetName ?? '未知资产'
    const currentVersion = asset?.currentVersion ?? outdatedInfo?.currentVersion ?? ref.assetVersion
    const isOutdated = outdatedInfo !== undefined || currentVersion > ref.assetVersion
    const kind = asset?.kind ?? outdatedInfo?.assetKind
    return (
      <List.Item
        actions={[
          ...(isOutdated
            ? [
                <Button
                  key="sync"
                  type="link"
                  size="small"
                  icon={<SyncOutlined />}
                  loading={syncingIds.has(ref.id)}
                  onClick={() => void syncReferences([ref.id])}
                >
                  同步到最新版
                </Button>
              ]
            : []),
          <Button key="remove" type="link" size="small" danger onClick={() => handleUnreference(ref)}>
            取消引用
          </Button>
        ]}
      >
        <List.Item.Meta
          title={
            <Space size={8} wrap>
              <Text strong>{name}</Text>
              {kind ? <Tag>{KIND_LABELS[kind]}</Tag> : null}
              {isOutdated ? <Tag color="orange">已过期</Tag> : <Tag color="green">最新</Tag>}
            </Space>
          }
          description={
            <Space size={16} wrap>
              <Text type="secondary">
                绑定版本 <Text strong>v{ref.assetVersion}</Text>
              </Text>
              <Text type="secondary">
                当前版本 <Text strong>v{currentVersion}</Text>
              </Text>
              <Text type="secondary">引用位置：{ref.label || '未填写'}</Text>
            </Space>
          }
        />
      </List.Item>
    )
  }

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card
        title="品牌资产库"
        extra={
          <Space wrap size={8}>
            <Select<BrandScope>
              value={scope}
              onChange={handleScopeChange}
              style={{ minWidth: 180 }}
              options={[
                {
                  value: 'project',
                  label: currentProjectName ? `当前项目：${currentProjectName}` : '当前项目'
                },
                { value: 'other', label: `其他资产（${otherAssetCount}）` }
              ]}
            />
            <Button
              type="primary"
              icon={<FilePdfOutlined />}
              loading={exporting}
              onClick={() => void handleExportPdf()}
            >
              导出品牌规范 PDF
            </Button>
          </Space>
        }
      >
        {scope === 'project' && pendingCandidates.length > 0 && groupedAssets.logo.length > 0 ? (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message={`文件库发现 ${pendingCandidates.length} 个新的 LOGO 文件`}
            action={
              <Space wrap>
                <Button size="small" onClick={() => setCandidateOpen(true)}>
                  查看并导入
                </Button>
                <Button
                  size="small"
                  type="primary"
                  loading={importingAllCandidates}
                  onClick={() => void importLogoCandidates(pendingCandidates)}
                >
                  全部导入
                </Button>
              </Space>
            }
          />
        ) : null}

        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 8
          }}
        >
          <Text type="secondary">
            {scope === 'other'
              ? '这些资产来自其它项目，合并展示，不会混入当前项目'
              : '当前项目：LOGO / 色值 / 字体 / 标准版式统一管理；其它项目资产收纳在「其他资产」范围'}
          </Text>
          {scope === 'project' ? (
            <Space wrap>
              <Button
                icon={<ScanOutlined />}
                loading={discovering}
                disabled={assetsLoading}
                onClick={() => void runDiscovery(true)}
              >
                自动识别 LOGO
              </Button>
              <Button type="primary" ghost icon={<PlusOutlined />} onClick={openCreateModal}>
                新建资产
              </Button>
            </Space>
          ) : null}
        </div>

        {scope === 'other' ? (
          renderOtherAssets()
        ) : (
          <Tabs
            activeKey={activeKind}
            onChange={(key) => setActiveKind(key as BrandAssetKind)}
            items={KIND_ORDER.map((kind) => ({
              key: kind,
              label: `${KIND_LABELS[kind]}（${groupedAssets[kind].length}）`,
              children: renderAssetGroup(kind)
            }))}
          />
        )}
      </Card>

      <Card
        title="项目引用"
        extra={
          <Space wrap>
            {refsData ? (
              <Tag color={outdatedRefs.length > 0 ? 'orange' : 'green'}>
                {outdatedRefs.length > 0 ? `${outdatedRefs.length} 个待同步` : '全部为最新'}
              </Tag>
            ) : null}
            <Button
              icon={<SyncOutlined />}
              loading={batchSyncing}
              disabled={!refsData || outdatedRefs.length === 0}
              onClick={syncAll}
            >
              全部同步
            </Button>
          </Space>
        }
      >
        {!currentProjectId ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="先在顶部选择项目" />
        ) : refsData ? (
          <>
            <Descriptions
              size="small"
              column={3}
              style={{ marginBottom: 12 }}
              items={[
                {
                  key: 'total',
                  label: '引用数量',
                  children: `${refsData.references.length} 条`
                },
                {
                  key: 'outdated',
                  label: '过期引用',
                  children: (
                    <Tag color={outdatedRefs.length > 0 ? 'orange' : 'green'}>
                      {outdatedRefs.length}
                    </Tag>
                  )
                },
                {
                  key: 'rule',
                  label: '绑定规则',
                  children: '引用绑定版本，同步后升级'
                }
              ]}
            />
            <List
              dataSource={refsData.references}
              rowKey="id"
              loading={refsLoading}
              locale={{
                emptyText: (
                  <Empty
                    image={Empty.PRESENTED_IMAGE_SIMPLE}
                    description="当前项目还没有引用任何品牌资产"
                  />
                )
              }}
              renderItem={renderReference}
            />
          </>
        ) : refsLoading ? (
          <div style={{ padding: '24px 0', textAlign: 'center' }}>
            <Spin />
          </div>
        ) : refsError ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={refsError}>
            <Button icon={<ReloadOutlined />} onClick={() => setRefsToken((v) => v + 1)}>
              重试
            </Button>
          </Empty>
        ) : (
          <div style={{ padding: '24px 0', textAlign: 'center' }}>
            <Spin />
          </div>
        )}
      </Card>

      {/* 文件库 LOGO 候选 */}
      <Modal
        open={candidateOpen}
        title="文件库中的 LOGO 文件"
        width={720}
        onCancel={() => setCandidateOpen(false)}
        footer={[
          <Button key="close" onClick={() => setCandidateOpen(false)}>
            关闭
          </Button>,
          <Button
            key="all"
            type="primary"
            loading={importingAllCandidates}
            disabled={pendingCandidates.length === 0}
            onClick={() => void importLogoCandidates(pendingCandidates)}
          >
            全部导入
          </Button>
        ]}
      >
        <List
          dataSource={logoCandidates}
          rowKey="fileId"
          loading={discovering}
          pagination={logoCandidates.length > 8 ? { pageSize: 8, size: 'small' } : false}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="文件库里没有找到 logo 命名的文件"
              />
            )
          }}
          renderItem={(candidate) => (
            <List.Item
              actions={[
                candidate.importedAssetId ? (
                  <Tag key="imported" color="green">
                    已导入
                  </Tag>
                ) : (
                  <Button
                    key="import"
                    size="small"
                    type="primary"
                    ghost
                    loading={importingCandidateIds.has(candidate.fileId)}
                    onClick={() => void importOneCandidate(candidate)}
                  >
                    导入
                  </Button>
                )
              ]}
            >
              <List.Item.Meta
                avatar={<FileImageOutlined style={{ fontSize: 20, color: '#1677ff' }} />}
                title={candidate.name}
                description={
                  <Space size={12} wrap>
                    <Text type="secondary">{candidate.projectName || '未知项目'}</Text>
                    <Tag>{extLabel(candidate.ext)}</Tag>
                    <Text type="secondary">{formatSize(candidate.size)}</Text>
                    <Text type="secondary">{formatTime(candidate.mtime)}</Text>
                  </Space>
                }
              />
            </List.Item>
          )}
        />
      </Modal>

      {/* 从当前项目文件库补充 LOGO */}
      <Modal
        open={projectFileOpen}
        title="从项目中选择 LOGO 文件"
        width={640}
        footer={null}
        onCancel={() => setProjectFileOpen(false)}
        destroyOnHidden
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Input
            allowClear
            prefix={<SearchOutlined />}
            placeholder="搜索文件名"
            value={projectFileKeyword}
            onChange={(e) => setProjectFileKeyword(e.target.value)}
          />
          <List
            dataSource={filteredProjectFiles}
            rowKey="id"
            loading={projectFilesLoading}
            pagination={
              filteredProjectFiles.length > 8 ? { pageSize: 8, size: 'small' } : false
            }
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="当前项目没有可导入的 LOGO 图片 / 源文件"
                />
              )
            }}
            renderItem={(file) => (
              <List.Item
                actions={[
                  <Button
                    key="import"
                    size="small"
                    type="primary"
                    ghost
                    loading={projectImportingId === file.id}
                    onClick={() => void importProjectFile(file)}
                  >
                    导入
                  </Button>
                ]}
              >
                <List.Item.Meta
                  avatar={<FileImageOutlined style={{ fontSize: 20, color: '#1677ff' }} />}
                  title={file.name}
                  description={
                    <Space size={12} wrap>
                      <Tag>{extLabel(file.ext)}</Tag>
                      <Text type="secondary">{formatSize(file.size)}</Text>
                      <Text type="secondary">{formatTime(file.mtime)}</Text>
                    </Space>
                  }
                />
              </List.Item>
            )}
          />
        </Space>
      </Modal>

      {/* 补充 LOGO 文件的来源选择 */}
      <Modal
        open={logoSourceOpen}
        title="补充 LOGO 文件"
        footer={null}
        onCancel={() => setLogoSourceOpen(false)}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Button
            block
            type="primary"
            icon={<FolderOutlined />}
            disabled={!currentProjectId}
            onClick={() => {
              setLogoSourceOpen(false)
              openProjectFileModal()
            }}
          >
            从项目中选择文件
          </Button>
          {!currentProjectId ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              请先在顶部选择项目，才能从项目中选择文件
            </Text>
          ) : null}
          <Button
            block
            icon={<ImportOutlined />}
            onClick={() => {
              setLogoSourceOpen(false)
              openOtherLogoImport()
            }}
          >
            从其他位置选择文件
          </Button>
        </Space>
      </Modal>

      {/* 新建资产 */}
      <Modal
        open={createOpen}
        title={createMode === 'import-logo' ? '从其他位置导入 LOGO' : '新建品牌资产'}
        okText={createMode === 'import-logo' ? '导入' : '创建'}
        cancelText="取消"
        confirmLoading={creating}
        onOk={() => void handleCreate()}
        onCancel={() => {
          if (!creating) setCreateOpen(false)
        }}
        destroyOnHidden
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          {createMode === 'import-logo' ? (
            <Alert
              type="info"
              showIcon
              message="导入后会自动提取 LOGO 色值"
              description="选择文件后可填写名称（留空则使用文件名），系统会读取图片中的主要品牌色。"
            />
          ) : null}

          <div>
            <Text>资产类型</Text>
            <Select<BrandAssetKind>
              style={{ width: '100%', marginTop: 6 }}
              value={createKind}
              disabled={createMode === 'import-logo'}
              onChange={handleCreateKindChange}
              options={KIND_ORDER.map((kind) => ({
                value: kind,
                label: KIND_LABELS[kind]
              }))}
            />
          </div>

          <div>
            <Text>
              {createMode === 'import-logo' ? '资产名称（可选，默认使用文件名）' : '资产名称'}
            </Text>
            <Input
              style={{ marginTop: 6 }}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
              placeholder="如 主 LOGO / 品牌主色 / 标题字体"
              maxLength={60}
            />
          </div>

          {createMode === 'create' ? (
            <div>
              <Text>描述（可选）</Text>
              <Input.TextArea
                style={{ marginTop: 6 }}
                rows={2}
                value={createDesc}
                onChange={(e) => setCreateDesc(e.target.value)}
                placeholder="用途说明，如用于封面与包装"
              />
            </div>
          ) : null}

          {createKind === 'color' ? (
            <div>
              <Text>色值（#RRGGBB）</Text>
              <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                <Input
                  value={createColor}
                  onChange={(e) => setCreateColor(e.target.value)}
                  placeholder="#1677FF"
                  maxLength={7}
                  style={{ flex: 1 }}
                />
                <input
                  type="color"
                  aria-label="选择色值"
                  value={colorInputValue(createColor)}
                  onChange={(e) => setCreateColor(e.target.value.toUpperCase())}
                  style={COLOR_INPUT_STYLE}
                />
              </div>
            </div>
          ) : (
            <div>
              <Text>{createKind === 'font' ? '字体文件' : createKind === 'logo' ? 'LOGO 文件' : '版式文件'}</Text>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  marginTop: 6,
                  flexWrap: 'wrap'
                }}
              >
                <Button
                  icon={<FolderOpenOutlined />}
                  loading={picking}
                  onClick={() => void pickFile(createKind, setCreateFile)}
                >
                  选择文件
                </Button>
                <Text type="secondary" style={{ wordBreak: 'break-all' }}>
                  {createFile ? fileNameOf(createFile) : '未选择文件'}
                </Text>
              </div>
            </div>
          )}

          {createKind === 'font' ? (
            <div>
              <Text>字体名称（可选）</Text>
              <Input
                style={{ marginTop: 6 }}
                value={createFontName}
                onChange={(e) => setCreateFontName(e.target.value)}
                placeholder="如 思源黑体"
                maxLength={60}
              />
            </div>
          ) : null}
        </Space>
      </Modal>

      {/* 新增版本 */}
      <Modal
        open={versionAsset !== null}
        title={versionAsset ? `新增版本 · ${versionAsset.name}` : '新增版本'}
        okText="追加版本"
        cancelText="取消"
        confirmLoading={addingVersion}
        onOk={() => void handleAddVersion()}
        onCancel={() => {
          if (!addingVersion) setVersionAsset(null)
        }}
        destroyOnHidden
      >
        {versionAsset ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Alert
              type="info"
              showIcon
              message="只追加版本，不覆盖旧版本"
              description="新版本会生成独立文件，项目内已有引用仍绑定原版本，需要手动同步后才会升级。"
            />

            {versionAsset.kind === 'color' ? (
              <div>
                <Text>新色值（#RRGGBB）</Text>
                <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
                  <Input
                    value={versionColor}
                    onChange={(e) => setVersionColor(e.target.value)}
                    placeholder="#1677FF"
                    maxLength={7}
                    style={{ flex: 1 }}
                  />
                  <input
                    type="color"
                    aria-label="选择新色值"
                    value={colorInputValue(versionColor)}
                    onChange={(e) => setVersionColor(e.target.value.toUpperCase())}
                    style={COLOR_INPUT_STYLE}
                  />
                </div>
              </div>
            ) : (
              <div>
                <Text>新版本文件</Text>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    marginTop: 6,
                    flexWrap: 'wrap'
                  }}
                >
                  <Button
                    icon={<FolderOpenOutlined />}
                    loading={picking}
                    onClick={() => void pickFile(versionAsset.kind, setVersionFile)}
                  >
                    选择文件
                  </Button>
                  <Text type="secondary" style={{ wordBreak: 'break-all' }}>
                    {versionFile ? fileNameOf(versionFile) : '未选择文件'}
                  </Text>
                </div>
              </div>
            )}

            {versionAsset.kind === 'font' ? (
              <div>
                <Text>字体名称（可选）</Text>
                <Input
                  style={{ marginTop: 6 }}
                  value={versionFontName}
                  onChange={(e) => setVersionFontName(e.target.value)}
                  placeholder="如 思源黑体"
                  maxLength={60}
                />
              </div>
            ) : null}

            <div>
              <Text>版本备注（可选）</Text>
              <Input.TextArea
                style={{ marginTop: 6 }}
                rows={2}
                value={versionNote}
                onChange={(e) => setVersionNote(e.target.value)}
                placeholder="如 调整 LOGO 圆角比例"
              />
            </div>
          </Space>
        ) : null}
      </Modal>

      {/* 引用到当前项目 */}
      <Modal
        open={referenceAsset !== null}
        title="引用到当前项目"
        okText="引用"
        cancelText="取消"
        confirmLoading={referencing}
        onOk={() => void handleReference()}
        onCancel={() => {
          if (!referencing) setReferenceAsset(null)
        }}
        destroyOnHidden
      >
        {referenceAsset ? (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <div>
              <Text>引用资产</Text>
              <div style={{ marginTop: 6 }}>
                <Text strong>{referenceAsset.name}</Text>
                <Tag color="blue" style={{ marginLeft: 8 }}>
                  v{referenceAsset.currentVersion}
                </Tag>
              </div>
            </div>

            <div>
              <Text>引用位置</Text>
              <Input
                style={{ marginTop: 6 }}
                value={referenceLabel}
                onChange={(e) => setReferenceLabel(e.target.value)}
                placeholder="如 项目封面 / 包装版式"
                maxLength={40}
                onPressEnter={() => void handleReference()}
              />
            </div>

            <Text type="secondary" style={{ fontSize: 12 }}>
              引用会绑定当前版本 v{referenceAsset.currentVersion}，母版更新后可在「项目引用」区同步。
            </Text>
          </Space>
        ) : null}
      </Modal>
    </Space>
  )
}
