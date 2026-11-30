import { useCallback, useEffect, useState } from 'react'
import { Card, Form, Input, Button, Space, Modal, message, Table, Tooltip } from 'antd'
import {
  FolderOpenOutlined,
  PlusOutlined,
  EditOutlined,
  DeleteOutlined,
  SyncOutlined,
  CheckCircleOutlined
} from '@ant-design/icons'
import type { TableColumnsType } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { Project } from '@shared/types'

interface CreateFormValues {
  name: string
  rootPath: string
  description?: string
}

export default function ProjectManager(): JSX.Element {
  const { currentProjectId, setProject } = useAppStore()

  // 项目
  const [projects, setProjects] = useState<Project[]>([])
  const [leaders, setLeaders] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(false)
  const [createForm] = Form.useForm<CreateFormValues>()
  const [editForm] = Form.useForm<CreateFormValues>()
  const [editing, setEditing] = useState<Project | null>(null)

  /** 并行读取每个项目的项目属性，取出「负责人」（失败留空） */
  const loadLeaders = useCallback(async (list: Project[]): Promise<void> => {
    const map: Record<string, string> = {}
    await Promise.all(
      list.map(async (p) => {
        try {
          const r = await api.properties.get(p.id)
          map[p.id] = r.ok && r.data ? r.data.leader || '' : ''
        } catch {
          map[p.id] = ''
        }
      })
    )
    setLeaders(map)
  }, [])

  const loadProjects = useCallback(async () => {
    setLoading(true)
    try {
      const r = await api.projects.list()
      if (!r.ok || !r.data) {
        message.error(r.error || '加载项目列表失败')
        return
      }
      setProjects(r.data)
      await loadLeaders(r.data)
    } finally {
      setLoading(false)
    }
  }, [loadLeaders])

  useEffect(() => {
    void loadProjects()
  }, [loadProjects])

  // ---------------- 项目操作 ----------------
  const chooseFolder = async (): Promise<void> => {
    const r = await api.common.openFolder()
    if (r.ok && r.data) createForm.setFieldValue('rootPath', r.data)
    else if (!r.ok) message.error(r.error || '选择文件夹失败')
  }

  const onFinishCreate = async (values: CreateFormValues): Promise<void> => {
    const r = await api.projects.create({
      name: values.name,
      rootPath: values.rootPath,
      description: values.description?.trim() || undefined
    })
    if (!r.ok || !r.data) {
      message.error(r.error || '创建项目失败')
      return
    }
    message.success('项目创建成功')
    createForm.resetFields()
    await loadProjects()
  }

  const openEdit = (p: Project): void => {
    setEditing(p)
    editForm.setFieldsValue({ name: p.name, rootPath: p.rootPath, description: p.description })
  }

  const onFinishEdit = async (values: CreateFormValues): Promise<void> => {
    if (!editing) return
    const r = await api.projects.update(editing.id, {
      name: values.name,
      rootPath: values.rootPath,
      description: values.description?.trim() || undefined
    })
    if (!r.ok || !r.data) {
      message.error(r.error || '更新项目失败')
      return
    }
    message.success('项目已更新')
    if (currentProjectId === editing.id) setProject(editing.id, r.data.name)
    setEditing(null)
    await loadProjects()
  }

  const rescan = async (p: Project): Promise<void> => {
    const r = await api.projects.scan(p.id)
    if (!r.ok || !r.data) {
      message.error(r.error || '扫描失败')
      return
    }
    message.success(
      `扫描完成：共 ${r.data.fileCount} 个文件，${r.data.finalCount} 个定稿，` +
        `${r.data.versionCount} 个版本，${r.data.categoryCount} 个分类`
    )
    await loadProjects()
  }

  const removeProject = (p: Project): void => {
    Modal.confirm({
      title: '确认删除项目？',
      content: `将删除项目「${p.name}」及其分类、文件与版本记录（不会删除源文件）。`,
      okText: '删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      onOk: async () => {
        const r = await api.projects.remove(p.id)
        if (!r.ok) {
          message.error(r.error || '删除项目失败')
          return
        }
        message.success('项目已删除')
        if (currentProjectId === p.id) setProject(null, '')
        await loadProjects()
      }
    })
  }

  const columns: TableColumnsType<Project> = [
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      width: 180,
      ellipsis: true
    },
    {
      title: '文件地址',
      dataIndex: 'rootPath',
      key: 'rootPath',
      ellipsis: true
    },
    {
      title: '最后修改时间',
      key: 'updatedAt',
      width: 180,
      render: (_, p) => (p.updatedAt ? new Date(p.updatedAt).toLocaleString('zh-CN') : '-')
    },
    {
      title: '负责人',
      key: 'leader',
      width: 120,
      ellipsis: true,
      render: (_, p) => leaders[p.id] || '-'
    },
    {
      title: '',
      key: 'action',
      width: 150,
      align: 'right',
      render: (_, p) => {
        const isCurrent = currentProjectId === p.id
        return (
          <Space size={0}>
            <Tooltip title={isCurrent ? '当前项目' : '设为当前'}>
              <Button
                size="small"
                type="text"
                disabled={isCurrent}
                icon={<CheckCircleOutlined />}
                onClick={() => setProject(p.id, p.name)}
              />
            </Tooltip>
            <Tooltip title="编辑">
              <Button
                size="small"
                type="text"
                icon={<EditOutlined />}
                onClick={() => openEdit(p)}
              />
            </Tooltip>
            <Tooltip title="重新扫描">
              <Button
                size="small"
                type="text"
                icon={<SyncOutlined />}
                onClick={() => void rescan(p)}
              />
            </Tooltip>
            <Tooltip title="删除">
              <Button
                size="small"
                type="text"
                danger
                icon={<DeleteOutlined />}
                onClick={() => removeProject(p)}
              />
            </Tooltip>
          </Space>
        )
      }
    }
  ]

  return (
    <div>
      {/* 新建项目 */}
      <Card title="新建项目" style={{ marginBottom: 16 }}>
        <Form form={createForm} layout="vertical" onFinish={onFinishCreate}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <Form.Item
              name="name"
              label="项目名称"
              rules={[{ required: true, message: '请输入项目名称' }]}
            >
              <Input placeholder="项目名称" style={{ width: 200 }} />
            </Form.Item>
            <Form.Item
              name="rootPath"
              label="源文件目录"
              rules={[{ required: true, message: '请输入或选择源文件目录' }]}
            >
              <Input
                placeholder="源文件目录（绝对路径）"
                style={{ width: 340 }}
                addonAfter={
                  <Button type="text" size="small" icon={<FolderOpenOutlined />} onClick={chooseFolder}>
                    选择
                  </Button>
                }
              />
            </Form.Item>
            <Form.Item name="description" label="描述">
              <Input.TextArea placeholder="描述（可选）" style={{ width: 260 }} rows={1} />
            </Form.Item>
            <Form.Item>
              <Button type="primary" htmlType="submit" icon={<PlusOutlined />}>
                创建项目
              </Button>
            </Form.Item>
          </div>
        </Form>
      </Card>

      {/* 项目列表 */}
      <Card title="项目列表">
        <Table<Project>
          rowKey="id"
          loading={loading}
          columns={columns}
          dataSource={projects}
          scroll={{ x: 900 }}
          pagination={false}
          locale={{ emptyText: '暂无项目，请先创建' }}
        />
      </Card>

      {/* 编辑项目弹窗 */}
      <Modal
        title="编辑项目"
        open={!!editing}
        onCancel={() => setEditing(null)}
        onOk={() => editForm.submit()}
        okText="保存"
        cancelText="取消"
        forceRender
      >
        <Form form={editForm} layout="vertical" onFinish={onFinishEdit}>
          <Form.Item
            name="name"
            label="项目名称"
            rules={[{ required: true, message: '请输入项目名称' }]}
          >
            <Input placeholder="项目名称" />
          </Form.Item>
          <Form.Item
            name="rootPath"
            label="源文件目录"
            rules={[{ required: true, message: '请输入或选择源文件目录' }]}
          >
            <Input placeholder="源文件目录（绝对路径）" />
          </Form.Item>
          <Form.Item name="description" label="描述">
            <Input.TextArea placeholder="描述（可选）" rows={3} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  )
}
