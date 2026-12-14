// 分类管理 —— 树形分类的创建、改名、调整父级与删除。
// 分类以「按钮」形式展示：鼠标悬浮时操作图标从按钮右侧划入（样式见 styles.css）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  App,
  Button,
  Card,
  Empty,
  Input,
  Modal,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography
} from 'antd'
import {
  DeleteOutlined,
  EditOutlined,
  FolderOutlined,
  PlusOutlined,
  ReloadOutlined,
  SubnodeOutlined
} from '@ant-design/icons'
import CategoryPlanButton from './CategoryPlanButton'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { Category } from '@shared/types'

const { Text } = Typography

interface CategoryRow {
  category: Category
  depth: number
}

interface ParentOption {
  label: string
  value: string
}

const ROOT_PARENT_OPTION: ParentOption = { label: '顶级分类', value: '' }

/** 把分类按 parentId 组装成带缩进层级的扁平行列表，父级缺失 / 成环时也能兜底展示。 */
function buildCategoryRows(categories: Category[]): CategoryRow[] {
  const ids = new Set(categories.map((c) => c.id))
  const childrenByParent = new Map<string | null, Category[]>()

  for (const category of categories) {
    const parentKey = category.parentId && ids.has(category.parentId) ? category.parentId : null
    const siblings = childrenByParent.get(parentKey)
    if (siblings) siblings.push(category)
    else childrenByParent.set(parentKey, [category])
  }

  for (const siblings of childrenByParent.values()) {
    siblings.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh'))
  }

  const rows: CategoryRow[] = []
  const visited = new Set<string>()

  const walk = (parentId: string | null, depth: number): void => {
    for (const category of childrenByParent.get(parentId) ?? []) {
      if (visited.has(category.id)) continue
      visited.add(category.id)
      rows.push({ category, depth })
      walk(category.id, depth + 1)
    }
  }

  walk(null, 0)

  // 数据异常（如父子级互相指向）时，把未遍历到的分类按根级补上，避免其无法被管理。
  for (const category of categories) {
    if (visited.has(category.id)) continue
    visited.add(category.id)
    rows.push({ category, depth: 0 })
    walk(category.id, 1)
  }

  return rows
}

/** 收集某个分类的全部后代 id（用于编辑父级时排除自身与子树，避免形成环）。 */
function collectDescendantIds(categories: Category[], rootId: string): Set<string> {
  const descendants = new Set<string>()
  const stack = [rootId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const category of categories) {
      if (category.parentId === current && !descendants.has(category.id)) {
        descendants.add(category.id)
        stack.push(category.id)
      }
    }
  }
  return descendants
}

/** 父级下拉中的层级展示：子级用非断行空格缩进 + 拐角符号。 */
function formatParentLabel(name: string, depth: number): string {
  return depth > 0 ? `${'\u00A0\u00A0'.repeat(depth)}└ ${name}` : name
}

export default function CategoryManager(): JSX.Element {
  const projectId = useAppStore((s) => s.currentProjectId)
  const { message, modal } = App.useApp()

  const [categories, setCategories] = useState<Category[]>([])
  const [loading, setLoading] = useState(false)

  const [newName, setNewName] = useState('')
  const [newParentId, setNewParentId] = useState('')
  const [creating, setCreating] = useState(false)

  const [editing, setEditing] = useState<Category | null>(null)
  const [editName, setEditName] = useState('')
  const [editParentId, setEditParentId] = useState('')
  const [saving, setSaving] = useState(false)

  // 只采纳最后一次请求的结果，避免快速切换项目时旧数据回填。
  const requestRef = useRef(0)
  const projectIdRef = useRef<string | null>(projectId)

  const load = useCallback(
    async (pid: string): Promise<void> => {
      // 切换项目后，旧项目仍在途的刷新不再落地。
      if (projectIdRef.current !== pid) return
      const requestId = requestRef.current + 1
      requestRef.current = requestId
      setLoading(true)
      try {
        const result = await api.categories.list(pid)
        if (requestId !== requestRef.current || projectIdRef.current !== pid) return
        if (result.ok && result.data) {
          setCategories(result.data)
        } else {
          setCategories([])
          message.error(result.error || '加载分类失败')
        }
      } catch {
        if (requestId === requestRef.current && projectIdRef.current === pid) {
          setCategories([])
          message.error('加载分类失败')
        }
      } finally {
        if (requestId === requestRef.current && projectIdRef.current === pid) setLoading(false)
      }
    },
    [message]
  )

  useEffect(() => {
    const switched = projectIdRef.current !== projectId
    projectIdRef.current = projectId

    if (switched) {
      setEditing(null)
      setNewName('')
      setNewParentId('')
      setCategories([])
    }

    if (!projectId) {
      requestRef.current += 1
      setLoading(false)
      return
    }
    void load(projectId)
  }, [projectId, load])

  const rows = useMemo(() => buildCategoryRows(categories), [categories])

  const parentOptions = useMemo<ParentOption[]>(
    () => [
      ROOT_PARENT_OPTION,
      ...rows.map(({ category, depth }) => ({
        label: formatParentLabel(category.name, depth),
        value: category.id
      }))
    ],
    [rows]
  )

  const editParentOptions = useMemo<ParentOption[]>(() => {
    if (!editing) return parentOptions
    const forbidden = collectDescendantIds(categories, editing.id)
    forbidden.add(editing.id)
    return [
      ROOT_PARENT_OPTION,
      ...rows
        .filter(({ category }) => !forbidden.has(category.id))
        .map(({ category, depth }) => ({
          label: formatParentLabel(category.name, depth),
          value: category.id
        }))
    ]
  }, [categories, editing, parentOptions, rows])

  const handleCreate = async (): Promise<void> => {
    if (!projectId) return
    const name = newName.trim()
    if (!name) {
      message.warning('请输入分类名称')
      return
    }
    setCreating(true)
    try {
      const result = await api.categories.create({
        projectId,
        name,
        parentId: newParentId || null
      })
      if (result.ok && result.data) {
        setNewName('')
        message.success(`已新增分类「${result.data.name}」`)
        await load(projectId)
      } else {
        message.error(result.error || '新增分类失败')
      }
    } catch {
      message.error('新增分类失败')
    } finally {
      setCreating(false)
    }
  }

  const openEdit = (category: Category): void => {
    setEditing(category)
    setEditName(category.name)
    setEditParentId(category.parentId ?? '')
  }

  const handleSaveEdit = async (): Promise<void> => {
    if (!editing || !projectId) return
    const name = editName.trim()
    if (!name) {
      message.warning('请输入分类名称')
      return
    }
    setSaving(true)
    try {
      const result = await api.categories.update(editing.id, {
        name,
        parentId: editParentId || null
      })
      if (result.ok) {
        message.success('分类已保存')
        setEditing(null)
        await load(projectId)
      } else {
        message.error(result.error || '保存分类失败')
      }
    } catch {
      message.error('保存分类失败')
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = (category: Category): void => {
    if (!projectId) return
    modal.confirm({
      title: '删除分类',
      content: `确定删除分类「${category.name}」吗？其下子分类会一并删除，相关文件将变为「未分类」。`,
      okText: '删除',
      cancelText: '取消',
      okButtonProps: { danger: true },
      onOk: async () => {
        try {
          const result = await api.categories.remove(category.id)
          if (result.ok) {
            message.success('分类已删除')
            await load(projectId)
          } else {
            message.error(result.error || '删除分类失败')
          }
        } catch {
          message.error('删除分类失败')
        }
      }
    })
  }

  if (!projectId) {
    return (
      <Card title="分类管理">
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description="请先在顶部选择一个项目"
          style={{ padding: '40px 0' }}
        />
      </Card>
    )
  }

  return (
    <Card
      title="分类管理"
      extra={
        <Space size={10}>
          <Text type="secondary" style={{ fontSize: 12 }}>
            共 {rows.length} 个分类
          </Text>
          <CategoryPlanButton key={projectId} projectId={projectId} onApplied={() => void load(projectId)} />
          <Button
            size="small"
            icon={<ReloadOutlined />}
            loading={loading}
            onClick={() => void load(projectId)}
          >
            刷新
          </Button>
        </Space>
      }
    >
      <Text type="secondary">
        想批量整理文件，点击「自动分类」预览效果。也可以在下方新建分类，悬停可修改或删除。
      </Text>

      <div className="category-toolbar">
        <div className="category-toolbar-title">新增分类</div>
        <Space wrap size={10}>
          <Input
            placeholder="分类名称"
            value={newName}
            maxLength={40}
            allowClear
            style={{ width: 200 }}
            onChange={(event) => setNewName(event.target.value)}
            onPressEnter={() => void handleCreate()}
          />
          <Select
            value={newParentId}
            options={parentOptions}
            style={{ width: 230 }}
            placeholder="父级分类"
            onChange={(value: string) => setNewParentId(value)}
          />
          <Button
            type="primary"
            icon={<PlusOutlined />}
            loading={creating}
            onClick={() => void handleCreate()}
          >
            添加
          </Button>
        </Space>
      </div>

      <Spin spinning={loading}>
        <div className="category-tree">
          {rows.length === 0 ? (
            <Empty
              image={Empty.PRESENTED_IMAGE_SIMPLE}
              description="暂无分类，先在上方新增一个吧"
            />
          ) : (
            rows.map(({ category, depth }) => (
              <div
                className="category-row"
                key={category.id}
                style={{ paddingInlineStart: depth * 22 }}
              >
                <div className="category-chip">
                  <Button
                    className="category-chip-btn"
                    icon={depth > 0 ? <SubnodeOutlined /> : <FolderOutlined />}
                    title={category.name}
                  >
                    <span className="category-chip-name">{category.name}</span>
                    {category.kind === 'system' ? (
                      <Tag className="category-chip-tag" bordered={false}>
                        自动
                      </Tag>
                    ) : null}
                  </Button>

                  <div className="category-chip-actions">
                    <Tooltip title="修改">
                      <Button
                        type="text"
                        size="small"
                        className="category-action-btn"
                        icon={<EditOutlined />}
                        aria-label={`修改分类 ${category.name}`}
                        onClick={() => openEdit(category)}
                      />
                    </Tooltip>
                    <Tooltip title="删除">
                      <Button
                        type="text"
                        size="small"
                        className="category-action-btn category-action-danger"
                        icon={<DeleteOutlined />}
                        aria-label={`删除分类 ${category.name}`}
                        onClick={() => handleDelete(category)}
                      />
                    </Tooltip>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </Spin>

      <Modal
        open={!!editing}
        title="修改分类"
        okText="保存"
        cancelText="取消"
        confirmLoading={saving}
        onOk={() => void handleSaveEdit()}
        onCancel={() => setEditing(null)}
      >
        <Space direction="vertical" size={14} style={{ width: '100%' }}>
          <div>
            <Text type="secondary">分类名称</Text>
            <Input
              autoFocus
              value={editName}
              maxLength={40}
              style={{ marginTop: 6 }}
              onChange={(event) => setEditName(event.target.value)}
              onPressEnter={() => void handleSaveEdit()}
            />
          </div>
          <div>
            <Text type="secondary">父级分类</Text>
            <Select
              value={editParentId}
              options={editParentOptions}
              style={{ width: '100%', marginTop: 6 }}
              onChange={(value: string) => setEditParentId(value)}
            />
          </div>
          {editing?.kind === 'system' ? (
            <Text type="secondary" style={{ fontSize: 12 }}>
              该分类由扫描自动生成，可在此改名或调整父级。
            </Text>
          ) : null}
        </Space>
      </Modal>
    </Card>
  )
}
