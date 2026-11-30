// 一键导出 —— 渲染端面板。
// 选择导出位置、勾选导出项，调用主进程完成「定稿文件」打包导出，并展示结果。
import { useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Descriptions,
  Empty,
  List,
  Space,
  Typography,
  message
} from 'antd'
import { ExportOutlined, FolderOpenOutlined } from '@ant-design/icons'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { ExportResult } from '@shared/types'

export default function ExportPanel(): JSX.Element {
  const currentProjectId = useAppStore((s) => s.currentProjectId)

  const [includeLinkedImages, setIncludeLinkedImages] = useState(true)
  const [includeFonts, setIncludeFonts] = useState(true)
  const [includeVersions, setIncludeVersions] = useState(false)
  const [includeTable, setIncludeTable] = useState(true)
  const [targetDir, setTargetDir] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<ExportResult | null>(null)

  if (!currentProjectId) {
    return <Empty description="请先在左侧选择一个项目" />
  }

  const chooseDir = async (): Promise<void> => {
    const r = await api.export.chooseDir()
    if (r.ok) {
      setTargetDir(r.data ?? null)
    } else {
      message.error(r.error || '选择目录失败')
    }
  }

  const run = async (): Promise<void> => {
    if (!targetDir) {
      message.warning('请先选择导出位置')
      return
    }
    const hide = message.loading('正在一键导出…', 0)
    setRunning(true)
    try {
      const r = await api.export.run({
        projectId: currentProjectId,
        includeLinkedImages,
        includeFonts,
        includeVersions,
        includeTable,
        targetDir
      })
      hide()
      if (r.ok && r.data) {
        setResult(r.data)
        message.success('导出完成')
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

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Card title="导出说明" size="small">
        <Typography.Paragraph style={{ marginBottom: 8 }}>
          一键导出会把当前项目里所有标注为「定稿」的文件，连同其链接图片、字体、版本快照等资源整理到目标目录，并可生成定稿清单表格（xlsx）与压缩包（zip）。
        </Typography.Paragraph>
        <Typography.Text type="secondary">
          「定稿」判定：文件带有系统标注「定稿」（绿色标签）即视为定稿文件。
        </Typography.Text>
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
            包含字体
          </Checkbox>
          <Checkbox
            checked={includeVersions}
            onChange={(e) => setIncludeVersions(e.target.checked)}
          >
            包含版本快照
          </Checkbox>
          <Checkbox checked={includeTable} onChange={(e) => setIncludeTable(e.target.checked)}>
            生成定稿清单表格（xlsx）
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
          <Button
            type="primary"
            icon={<ExportOutlined />}
            loading={running}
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
