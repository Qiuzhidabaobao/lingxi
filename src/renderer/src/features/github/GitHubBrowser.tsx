// GitHub 开源资源浏览 / 下载 / 导入 —— 渲染端组件
import { useState } from 'react'
import {
  Alert,
  Breadcrumb,
  Button,
  Empty,
  Input,
  Segmented,
  Space,
  Spin,
  Table,
  message
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import {
  ArrowLeftOutlined,
  DownloadOutlined,
  FileOutlined,
  FolderOutlined,
  ScanOutlined,
  SearchOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { GitHubFileEntry, GitHubSearchResult } from '@shared/types'

// 可导入到项目的扩展名：AI / PDF / EPS / 图片 / 字体
const IMPORTABLE_EXTS = new Set<string>([
  '.ai',
  '.pdf',
  '.eps',
  '.jpg',
  '.jpeg',
  '.png',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.tif',
  '.tiff',
  '.ico',
  '.psd',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.eot'
])

function isImportable(entry: GitHubFileEntry): boolean {
  return entry.type === 'file' && !!entry.ext && IMPORTABLE_EXTS.has(entry.ext)
}

function formatSize(size?: number): string {
  if (size == null || size <= 0) return '-'
  const units = ['B', 'KB', 'MB', 'GB']
  let n = size
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i === 0 || n >= 10 ? 0 : 1)} ${units[i]}`
}

interface BrowsingRepo {
  owner: string
  repo: string
  fullName: string
}

export default function GitHubBrowser(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)

  // 搜索
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<'repos' | 'code'>('repos')
  const [searching, setSearching] = useState(false)
  const [searched, setSearched] = useState(false)
  const [results, setResults] = useState<GitHubSearchResult[]>([])

  // 浏览
  const [browsing, setBrowsing] = useState<BrowsingRepo | null>(null)
  const [currentPath, setCurrentPath] = useState('')
  const [entries, setEntries] = useState<GitHubFileEntry[]>([])
  const [loadingEntries, setLoadingEntries] = useState(false)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)

  // 导入
  const [downloading, setDownloading] = useState<string | null>(null)
  const [importedPath, setImportedPath] = useState<string | null>(null)

  if (!currentProjectId) {
    return <Empty description="请先选择一个项目" />
  }

  const doSearch = async (): Promise<void> => {
    if (!query.trim()) {
      message.warning('请输入搜索关键词')
      return
    }
    setSearching(true)
    setSearched(true)
    try {
      const r = await api.github.search(query.trim(), kind)
      if (r.ok && r.data) {
        setResults(r.data)
      } else {
        message.error(r.error || '搜索失败')
        setResults([])
      }
    } finally {
      setSearching(false)
    }
  }

  const loadEntries = async (owner: string, repo: string, path: string): Promise<void> => {
    setLoadingEntries(true)
    try {
      const r = await api.github.contents(owner, repo, path || undefined)
      if (r.ok && r.data) {
        setEntries(r.data)
      } else {
        message.error(r.error || '读取目录失败')
        setEntries([])
      }
    } finally {
      setLoadingEntries(false)
    }
  }

  const browse = async (fullName: string): Promise<void> => {
    const [owner, repo] = fullName.split('/')
    if (!owner || !repo) {
      message.error('仓库名称格式错误')
      return
    }
    setBrowsing({ owner, repo, fullName })
    setCurrentPath('')
    setSelectedFile(null)
    setImportedPath(null)
    await loadEntries(owner, repo, '')
  }

  const backToSearch = (): void => {
    setBrowsing(null)
    setCurrentPath('')
    setEntries([])
    setSelectedFile(null)
    setImportedPath(null)
  }

  const navTo = (path: string): void => {
    if (!browsing) return
    setCurrentPath(path)
    setSelectedFile(null)
    void loadEntries(browsing.owner, browsing.repo, path)
  }

  const doImport = async (entry: GitHubFileEntry): Promise<void> => {
    if (!browsing) return
    if (!currentProjectId) {
      message.error('请先选择一个项目')
      return
    }
    setDownloading(entry.path)
    try {
      const r = await api.github.download({
        projectId: currentProjectId,
        owner: browsing.owner,
        repo: browsing.repo,
        path: entry.path,
        name: entry.name
      })
      if (r.ok && r.data) {
        setImportedPath(r.data.relativePath)
        message.success(`已导入：${r.data.relativePath}`)
      } else {
        message.error(r.error || '导入失败')
      }
    } finally {
      setDownloading(null)
    }
  }

  const doScan = async (): Promise<void> => {
    if (!currentProjectId) return
    const r = await api.projects.scan(currentProjectId)
    if (r.ok) {
      message.success('扫描完成')
    } else {
      message.error(r.error || '扫描失败')
    }
  }

  const resultColumns: ColumnsType<GitHubSearchResult> = [
    { title: '仓库', dataIndex: 'fullName', key: 'fullName', ellipsis: true },
    {
      title: 'Stars',
      dataIndex: 'stars',
      key: 'stars',
      width: 90,
      render: (v?: number) => (v == null ? '-' : String(v))
    },
    {
      title: '描述',
      dataIndex: 'description',
      key: 'description',
      ellipsis: true,
      render: (v?: string) => v || '-'
    },
    {
      title: '操作',
      key: 'action',
      width: 120,
      render: (_, r) => (
        <Button type="link" size="small" onClick={() => void browse(r.fullName)}>
          浏览仓库
        </Button>
      )
    }
  ]

  const fileColumns: ColumnsType<GitHubFileEntry> = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      render: (name: string, r) => (
        <Space size={8}>
          {r.type === 'dir' ? (
            <FolderOutlined style={{ color: '#1677ff' }} />
          ) : (
            <FileOutlined style={{ color: '#8c8c8c' }} />
          )}
          <span>{name}</span>
        </Space>
      )
    },
    {
      title: '大小',
      dataIndex: 'size',
      key: 'size',
      width: 110,
      render: (s: number | undefined, r) => (r.type === 'dir' ? '-' : formatSize(s))
    },
    {
      title: '操作',
      key: 'action',
      width: 150,
      render: (_, r) =>
        isImportable(r) ? (
          <Button
            type="link"
            size="small"
            icon={<DownloadOutlined />}
            loading={downloading === r.path}
            onClick={(e) => {
              e.stopPropagation()
              void doImport(r)
            }}
          >
            导入到项目
          </Button>
        ) : null
    }
  ]

  // 面包屑：根为仓库，逐级为子目录
  const pathSegments = currentPath ? currentPath.split('/').filter(Boolean) : []
  const breadcrumbItems = [
    {
      title: (
        <a onClick={() => navTo('')}>
          {pathSegments.length === 0 ? browsing?.fullName : browsing?.repo}
        </a>
      )
    },
    ...pathSegments.map((seg, i) => {
      const p = pathSegments.slice(0, i + 1).join('/')
      return { title: <a onClick={() => navTo(p)}>{seg}</a> }
    })
  ]

  return (
    <div style={{ background: '#fff', padding: 16, borderRadius: 8 }}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {/* 搜索栏 */}
        <Space wrap>
          <Space.Compact>
            <Input
              style={{ width: 320 }}
              placeholder="输入仓库关键词，例如 adobe / ai-scripts"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onPressEnter={() => void doSearch()}
              allowClear
            />
            <Button
              type="primary"
              icon={<SearchOutlined />}
              loading={searching}
              onClick={() => void doSearch()}
            >
              搜索
            </Button>
          </Space.Compact>
          <Segmented
            value={kind}
            onChange={(v) => setKind(v as 'repos' | 'code')}
            options={[
              { label: '仓库', value: 'repos' },
              { label: '代码', value: 'code' }
            ]}
          />
        </Space>

        {browsing ? (
          <>
            {/* 浏览工具栏 */}
            <Space>
              <Button size="small" icon={<ArrowLeftOutlined />} onClick={backToSearch}>
                返回搜索结果
              </Button>
              <Breadcrumb items={breadcrumbItems} />
            </Space>

            {importedPath && (
              <Alert
                type="success"
                showIcon
                message={`已导入：${importedPath}`}
                action={
                  <Button size="small" icon={<ScanOutlined />} onClick={() => void doScan()}>
                    立即扫描
                  </Button>
                }
              />
            )}

            <Spin spinning={loadingEntries}>
              {entries.length === 0 && !loadingEntries ? (
                <Empty description="该目录为空" />
              ) : (
                <Table<GitHubFileEntry>
                  size="small"
                  rowKey="path"
                  columns={fileColumns}
                  dataSource={entries}
                  pagination={false}
                  onRow={(r) => ({
                    onClick: () => {
                      if (r.type === 'dir') navTo(r.path)
                      else setSelectedFile(r.path)
                    },
                    style: {
                      cursor: 'pointer',
                      background: selectedFile === r.path ? '#e6f4ff' : undefined
                    }
                  })}
                />
              )}
            </Spin>
          </>
        ) : (
          <Spin spinning={searching}>
            {results.length === 0 ? (
              <Empty description={searched ? '无搜索结果' : '输入关键词搜索 GitHub 仓库或代码'} />
            ) : (
              <Table<GitHubSearchResult>
                size="small"
                rowKey={(_, i) => String(i)}
                columns={resultColumns}
                dataSource={results}
                pagination={false}
              />
            )}
          </Spin>
        )}
      </Space>
    </div>
  )
}
