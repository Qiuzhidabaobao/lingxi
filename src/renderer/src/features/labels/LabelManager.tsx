import { useCallback, useEffect, useState } from 'react'
import {
  App,
  Button,
  Card,
  ColorPicker,
  Divider,
  Empty,
  Input,
  List,
  Modal,
  Space,
  Typography
} from 'antd'
import { DeleteOutlined, EditOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons'
import { api } from '@/api'
import type { Label } from '@shared/types'

const FINAL_NAME = '定稿'

export default function LabelManager(): JSX.Element {
  const { message, modal } = App.useApp()
  const [labels, setLabels] = useState<Label[]>([])
  const [loading, setLoading] = useState(false)

  const [newName, setNewName] = useState('')
  const [newColor, setNewColor] = useState('#1677ff')
  const [newDesc, setNewDesc] = useState('')
  const [creating, setCreating] = useState(false)

  const [editing, setEditing] = useState<Label | null>(null)
  const [editName, setEditName] = useState('')
  const [editColor, setEditColor] = useState('#1677ff')
  const [editDesc, setEditDesc] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.labels.list()
      if (r.ok && r.data) {
        setLabels(r.data)
      } else {
        message.error(r.error || '加载标注失败')
      }
    } finally {
      setLoading(false)
    }
  }, [message])

  useEffect(() => {
    void load()
  }, [load])

  const systemLabels = labels.filter((l) => l.kind === 'system').sort((a, b) => a.order - b.order)
  const customLabels = labels.filter((l) => l.kind === 'custom').sort((a, b) => a.order - b.order)

  async function handleCreate(): Promise<void> {
    const name = newName.trim()
    if (!name) {
      message.warning('请输入标注名称')
      return
    }
    setCreating(true)
    try {
      const r = await api.labels.create({
        name,
        color: newColor,
        description: newDesc.trim() || undefined
      })
      if (r.ok) {
        setNewName('')
        setNewDesc('')
        setNewColor('#1677ff')
        message.success('已新增标注')
        await load()
      } else {
        message.error(r.error || '新增标注失败')
      }
    } finally {
      setCreating(false)
    }
  }

  function openEdit(l: Label): void {
    setEditing(l)
    setEditName(l.name)
    setEditColor(l.color)
    setEditDesc(l.description || '')
  }

  async function handleSaveEdit(): Promise<void> {
    if (!editing) return
    const name = editName.trim()
    if (!name) {
      message.warning('请输入标注名称')
      return
    }
    setSaving(true)
    try {
      const r = await api.labels.update(editing.id, {
        name,
        color: editColor,
        description: editDesc.trim() || undefined
      })
      if (r.ok) {
        message.success('已保存标注')
        setEditing(null)
        await load()
      } else {
        message.error(r.error || '保存标注失败')
      }
    } finally {
      setSaving(false)
    }
  }

  function handleDelete(l: Label): void {
    modal.confirm({
      title: '删除标注',
      content: `确定删除标注「${l.name}」吗？`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      async onOk() {
        const r = await api.labels.remove(l.id)
        if (r.ok) {
          message.success('已删除标注')
          await load()
        } else {
          message.error(r.error || '删除标注失败')
        }
      }
    })
  }

  function handleReset(): void {
    modal.confirm({
      title: '恢复默认标注',
      content: '将删除现有系统标注并恢复为内置默认标注，自定义标注会保留。确定继续吗？',
      okText: '恢复',
      cancelText: '取消',
      async onOk() {
        const r = await api.labels.resetDefaults()
        if (r.ok) {
          message.success('已恢复默认标注')
          await load()
        } else {
          message.error(r.error || '恢复默认标注失败')
        }
      }
    })
  }

  function renderItem(l: Label): JSX.Element {
    return (
      <List.Item
        actions={[
          <Button
            key="edit"
            size="small"
            icon={<EditOutlined />}
            onClick={() => openEdit(l)}
          >
            编辑
          </Button>,
          <Button
            key="del"
            size="small"
            danger
            icon={<DeleteOutlined />}
            disabled={l.name === FINAL_NAME}
            onClick={() => handleDelete(l)}
          >
            删除
          </Button>
        ]}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span
            style={{
              width: 12,
              height: 12,
              borderRadius: '50%',
              background: l.color,
              display: 'inline-block',
              flexShrink: 0
            }}
          />
          <div>
            <Typography.Text strong>{l.name}</Typography.Text>
            {l.description ? (
              <div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {l.description}
                </Typography.Text>
              </div>
            ) : null}
          </div>
        </div>
      </List.Item>
    )
  }

  return (
    <Card title="标注管理" loading={loading}>
      <Typography.Text type="secondary">
        标注为「定稿」的文件可被一键导出。
      </Typography.Text>

      <div style={{ margin: '16px 0' }}>
        <Space wrap>
          <Input
            placeholder="标注名称"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            style={{ width: 180 }}
            onPressEnter={() => void handleCreate()}
          />
          <ColorPicker
            value={newColor}
            onChange={(c) => setNewColor(c.toHexString())}
            showText
          />
          <Input
            placeholder="描述（可选）"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            style={{ width: 220 }}
            onPressEnter={() => void handleCreate()}
          />
          <Button
            type="primary"
            icon={<PlusOutlined />}
            loading={creating}
            onClick={() => void handleCreate()}
          >
            新增自定义标注
          </Button>
          <Button icon={<ReloadOutlined />} onClick={handleReset}>
            恢复默认标注
          </Button>
        </Space>
      </div>

      <Divider orientation="left">默认标注</Divider>
      <List
        dataSource={systemLabels}
        rowKey="id"
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无默认标注" /> }}
        renderItem={renderItem}
      />

      <Divider orientation="left">自定义标注</Divider>
      <List
        dataSource={customLabels}
        rowKey="id"
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无自定义标注" /> }}
        renderItem={renderItem}
      />

      <Modal
        open={!!editing}
        title="编辑标注"
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void handleSaveEdit()}
        onCancel={() => setEditing(null)}
      >
        <Space direction="vertical" style={{ width: '100%' }} size="middle">
          <div>
            <Typography.Text>名称</Typography.Text>
            <Input
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              style={{ marginTop: 6 }}
            />
          </div>
          <div>
            <Typography.Text>颜色</Typography.Text>
            <div style={{ marginTop: 6 }}>
              <ColorPicker
                value={editColor}
                onChange={(c) => setEditColor(c.toHexString())}
                showText
              />
            </div>
          </div>
          <div>
            <Typography.Text>描述</Typography.Text>
            <Input
              value={editDesc}
              onChange={(e) => setEditDesc(e.target.value)}
              style={{ marginTop: 6 }}
            />
          </div>
        </Space>
      </Modal>
    </Card>
  )
}
