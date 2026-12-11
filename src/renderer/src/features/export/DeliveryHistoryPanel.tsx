import { useEffect, useState } from 'react'
import { Alert, Button, Collapse, Empty, List, Space, Spin, Tag, message } from 'antd'
import type { DeliveryBatch } from '@shared/types'
import { api } from '@/api'

export default function DeliveryHistoryPanel({ projectId }: { projectId: string }): JSX.Element {
  const [batches, setBatches] = useState<DeliveryBatch[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    api.export.deliveryHistory(projectId).then(result => {
      if (!active) return
      if (result.ok && result.data) setBatches(result.data)
      else setError(result.error || '读取交付记录失败')
    }).catch(() => {
      if (active) setError('读取交付记录失败')
    }).finally(() => {
      if (active) setLoading(false)
    })
    return () => { active = false }
  }, [projectId])

  async function run(action: () => Promise<void>): Promise<void> {
    setBusy(true)
    try {
      await action()
    } catch (error) {
      message.error(error instanceof Error ? error.message : '操作失败')
    } finally {
      setBusy(false)
    }
  }

  if (loading) return <Spin />
  if (error) return <Alert type="error" message={error} showIcon />
  if (!batches.length) return <Empty description="暂无交付记录" />

  return (
    <Collapse items={batches.map(batch => ({
      key: batch.id,
      label: (
        <Space wrap>
          <strong>{batch.name}</strong>
          <span>{new Date(batch.exportedAt).toLocaleString()}</span>
          <Tag color={batch.deliveredAt ? 'green' : undefined}>{batch.deliveredAt ? '已交付' : '已导出'}</Tag>
        </Space>
      ),
      children: (
        <>
          <Space wrap>
            <Button disabled={busy} onClick={() => void run(async () => {
              const result = await api.export.openDeliveryArchive(projectId, batch.id)
              if (!result.ok) throw new Error(result.error)
            })}>打开归档文件夹</Button>
            {!batch.deliveredAt && (
              <Button disabled={busy} onClick={() => void run(async () => {
                const result = await api.export.markDeliverySent(projectId, batch.id)
                const updated = result.data
                if (!result.ok || !updated) throw new Error(result.error || '标记交付失败')
                setBatches(current => current.map(item => item.id === batch.id ? updated : item))
              })}>标记已交付</Button>
            )}
            {batch.deliveredAt && <span>交付于 {new Date(batch.deliveredAt).toLocaleString()}</span>}
          </Space>
          <List
            dataSource={batch.files}
            rowKey="fileId"
            renderItem={file => (
              <List.Item actions={[
                <Button key="copy" disabled={busy} onClick={() => void run(async () => {
                  const result = await api.export.copyDeliverySource(projectId, batch.id, file.fileId)
                  if (!result.ok) throw new Error(result.error)
                  if (result.data) message.success('已另存源稿副本')
                })}>另存该版</Button>
              ]}>
                <List.Item.Meta
                  title={file.sourcePath}
                  description={file.versionId ? `定稿快照 · ${file.exportedPath}` : `导出时的副本 · ${file.exportedPath}`}
                />
              </List.Item>
            )}
          />
        </>
      )
    }))} />
  )
}
