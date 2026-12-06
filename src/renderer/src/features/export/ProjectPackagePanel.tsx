// 2026-12-07 · 项目包：把整个项目导出为一个可搬家的 zip，拖回软件即可还原成新项目。
import { useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Empty,
  Space,
  Typography,
  message
} from 'antd'
import { ExportOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type {
  ProjectPackageExportResult,
  ProjectPackageScope
} from '@shared/types'
import './ProjectPackagePanel.css'

const { Text } = Typography

/** 五类导出范围：key 与主进程 ProjectPackageScope 一一对应。 */
const SCOPE_OPTIONS: Array<{
  key: keyof ProjectPackageScope
  title: string
  description: string
}> = [
  {
    key: 'canvas',
    title: '无限画布',
    description: '画板节点、文本、分组与画布素材'
  },
  {
    key: 'files',
    title: '文件库',
    description: '项目目录全部文件、分类、标注、版本快照、汇总文件夹'
  },
  {
    key: 'quotations',
    title: '报价单',
    description: '本项目全部报价单与文件链接'
  },
  {
    key: 'brand',
    title: '品牌资产',
    description: '本项目引用 / 来源的 LOGO、色值、字体、版式与文件'
  },
  {
    key: 'accounting',
    title: '客户对账',
    description: '本项目的订单、客户与收款记录'
  }
]

const DEFAULT_SCOPE: ProjectPackageScope = {
  canvas: true,
  files: true,
  quotations: true,
  brand: true,
  accounting: true
}

/** 体积显示：B / KB / MB / GB。 */
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

/** 从 zip 绝对路径取父目录（组件内不做 Node path，只做字符串处理）。 */
function parentDirOf(zipPath: string): string {
  return zipPath.replace(/[\\/][^\\/]+$/, '')
}

export interface ProjectPackagePanelProps {
  /** 可选：不传时回退到全局当前项目，方便菜单注册表统一渲染。 */
  projectId?: string | null
}

export default function ProjectPackagePanel({
  projectId: projectIdProp
}: ProjectPackagePanelProps): JSX.Element {
  const storeProjectId = useAppStore((state) => state.currentProjectId)
  const projects = useAppStore((state) => state.projects)
  const projectId = projectIdProp || storeProjectId
  const project = useMemo(
    () => projects.find((item) => item.id === projectId),
    [projects, projectId]
  )

  const [scope, setScope] = useState<ProjectPackageScope>(DEFAULT_SCOPE)
  const [exporting, setExporting] = useState(false)
  const [result, setResult] = useState<ProjectPackageExportResult | null>(null)

  // 切换项目后清掉上一个项目的导出结果，避免路径与计数串项目。
  useEffect(() => {
    setResult(null)
  }, [projectId])

  const selectedCount = SCOPE_OPTIONS.filter((option) => scope[option.key]).length
  const hasScope = selectedCount > 0

  const toggleScope = (key: keyof ProjectPackageScope, checked: boolean): void => {
    setScope((prev) => ({ ...prev, [key]: checked }))
  }

  const runExport = async (): Promise<void> => {
    if (!projectId || !hasScope) return
    setExporting(true)
    setResult(null)
    try {
      const payload: ProjectPackageScope = {
        canvas: scope.canvas,
        files: scope.files,
        quotations: scope.quotations,
        brand: scope.brand,
        accounting: scope.accounting
      }
      // 保存对话框由主进程弹出：面板只传项目与范围，不传 targetPath。
      const response = await api.projectPackage.export({ projectId, scope: payload })
      if (!response.ok) {
        message.error(response.error || '导出项目包失败')
        return
      }
      const data = response.data
      if (!data) {
        message.error('导出项目包失败：没有返回结果')
        return
      }
      // 用户在保存对话框里取消：不提示错误，也不显示结果卡。
      if (data.cancelled) return
      if (!data.success) {
        message.error(data.message || '导出项目包失败')
        return
      }
      setResult(data)
      if (data.message) message.warning(data.message)
      else message.success('项目包已导出')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '导出项目包失败')
    } finally {
      setExporting(false)
    }
  }

  const openFolder = async (): Promise<void> => {
    const zipPath = result?.zipPath
    if (!zipPath) {
      message.warning('没有项目包路径，无法打开所在文件夹')
      return
    }
    const parent = parentDirOf(zipPath)
    if (!parent) {
      message.warning('找不到项目包所在文件夹，请手动打开保存位置')
      return
    }
    try {
      const response = await api.common.openPath(parent)
      if (!response.ok) message.error(response.error || '打开文件夹失败')
    } catch (error) {
      message.error(error instanceof Error ? error.message : '打开文件夹失败')
    }
  }

  if (!projectId) {
    return <Empty description="请先在左侧选择一个项目" />
  }

  const warningItems = result ? [...result.missing, ...result.warnings] : []

  return (
    <div className="project-package">
      <Card size="small">
        <Space direction="vertical" size={4} style={{ width: '100%' }}>
          <Text strong className="project-package-title">
            项目包
          </Text>
          <Text type="secondary">
            把整个项目打包成一个 zip，包含无限画布、文件库、报价单、品牌资产、客户对账；可拖回软件还原成新项目。
          </Text>
          {project && (
            <Text type="secondary" className="project-package-hint">
              当前项目：{project.name}
            </Text>
          )}
        </Space>
      </Card>

      <Card
        title="导出范围"
        size="small"
        extra={
          <Space size={4}>
            <Button size="small" type="link" onClick={() => setScope(DEFAULT_SCOPE)}>
              全选
            </Button>
            <Button
              size="small"
              type="link"
              onClick={() =>
                setScope({
                  canvas: false,
                  files: false,
                  quotations: false,
                  brand: false,
                  accounting: false
                })
              }
            >
              全不选
            </Button>
          </Space>
        }
      >
        <div className="project-package-scope-grid">
          {SCOPE_OPTIONS.map((option) => (
            <Checkbox
              key={option.key}
              checked={scope[option.key]}
              onChange={(event) => toggleScope(option.key, event.target.checked)}
            >
              <span className="project-package-scope-item">
                <span className="project-package-scope-name">{option.title}</span>
                <span className="project-package-scope-desc">{option.description}</span>
              </span>
            </Checkbox>
          ))}
        </div>
      </Card>

      <Card title="导出" size="small">
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Space wrap size={12} align="center">
            <Button
              type="primary"
              size="large"
              icon={<ExportOutlined />}
              loading={exporting}
              disabled={!hasScope}
              onClick={() => void runExport()}
            >
              导出项目包
            </Button>
            {hasScope ? (
              <Text type="secondary">导出时会弹出保存位置，已选 {selectedCount} 项范围</Text>
            ) : (
              <Text type="warning">请至少勾选一项导出范围</Text>
            )}
          </Space>
          <Text type="secondary" className="project-package-hint">
            缺失的源文件不会中断导出，会在结果里列出提示。
          </Text>
        </Space>
      </Card>

      {result && (
        <Card
          title="导出结果"
          size="small"
          extra={
            <Button icon={<FolderOpenOutlined />} onClick={() => void openFolder()}>
              打开所在文件夹
            </Button>
          }
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <Alert
              type={warningItems.length > 0 ? 'warning' : 'success'}
              showIcon
              message={warningItems.length > 0 ? '项目包已导出，但有需要注意的条目' : '项目包已导出'}
              description={`总体积 ${formatBytes(result.bytes)}`}
            />

            <Descriptions column={2} size="small" bordered>
              <Descriptions.Item label="项目包" span={2}>
                {result.zipPath ? (
                  <Text copyable className="project-package-path">
                    {result.zipPath}
                  </Text>
                ) : (
                  '未返回路径'
                )}
              </Descriptions.Item>
              <Descriptions.Item label="体积">{formatBytes(result.bytes)}</Descriptions.Item>
              <Descriptions.Item label="文件">
                {result.counts.files} 个（{formatBytes(result.counts.fileBytes)}）
              </Descriptions.Item>
              <Descriptions.Item label="版本快照">{result.counts.versions}</Descriptions.Item>
              <Descriptions.Item label="画布素材">{result.counts.canvasAssets}</Descriptions.Item>
              <Descriptions.Item label="品牌资产">{result.counts.brandAssets}</Descriptions.Item>
              <Descriptions.Item label="报价单">{result.counts.quotations}</Descriptions.Item>
              <Descriptions.Item label="订单">{result.counts.orders}</Descriptions.Item>
              <Descriptions.Item label="客户">{result.counts.customers}</Descriptions.Item>
            </Descriptions>

            {warningItems.length > 0 && (
              <Alert
                type="warning"
                showIcon
                message={`有 ${warningItems.length} 项缺失或提示`}
                description={
                  <ul className="project-package-warnings">
                    {warningItems.slice(0, 10).map((item, index) => (
                      <li key={`${index}-${item}`}>{item}</li>
                    ))}
                    {warningItems.length > 10 && <li>等 {warningItems.length} 项</li>}
                  </ul>
                }
              />
            )}
          </Space>
        </Card>
      )}

      <Card size="small">
        <Text type="secondary" className="project-package-hint">
          把导出的 zip 拖到软件任意页面即可导入；项目会保存到系统「文档」目录并出现在项目列表。普通 zip 仍按文件导入。
        </Text>
      </Card>
    </div>
  )
}
