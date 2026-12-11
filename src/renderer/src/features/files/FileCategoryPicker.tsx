import { useState, type CSSProperties } from 'react'
import { Button, Input, Modal, Select, Space, message } from 'antd'

export type CreateFileCategory = (name: string, parentId: string | null) => Promise<string>

interface Props {
  options: { value: string; label: string }[]
  value: string[]
  onChange: (ids: string[]) => void
  onCreate: CreateFileCategory
  loading?: boolean
  size?: 'small'
  style?: CSSProperties
}

export default function FileCategoryPicker({
  options, value, onChange, onCreate, loading, size, style
}: Props): JSX.Element {
  const [creating, setCreating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState('')
  const [parentId, setParentId] = useState<string | null>(null)

  async function create(): Promise<void> {
    if (saving || !name.trim()) return
    setSaving(true)
    try {
      const id = await onCreate(name.trim(), parentId)
      onChange([...new Set([...value, id])])
      setCreating(false)
    } catch (error) {
      message.error(error instanceof Error ? error.message : '创建分类失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Select
        mode="multiple"
        size={size}
        style={{ width: '100%', ...style }}
        value={value}
        options={options}
        placeholder="选择分类"
        aria-label="文件分类"
        allowClear
        showSearch
        maxTagCount="responsive"
        optionFilterProp="label"
        loading={loading}
        disabled={loading || saving}
        onChange={onChange}
        popupRender={menu => (
          <>
            {menu}
            <Button
              block
              type="link"
              onMouseDown={event => event.preventDefault()}
              onClick={event => {
                event.stopPropagation()
                setName('')
                setParentId(null)
                setCreating(true)
              }}
            >新建分类</Button>
          </>
        )}
        open={creating ? false : undefined}
      />
      {creating && (
        <Modal
          open
          title="新建分类"
          okText="创建并选中"
          cancelText="取消"
          confirmLoading={saving}
          okButtonProps={{ disabled: !name.trim() }}
          maskClosable={!saving}
          closable={!saving}
          keyboard={!saving}
          onCancel={() => { if (!saving) setCreating(false) }}
          onOk={() => void create()}
        >
          <Space direction="vertical" style={{ width: '100%' }}>
            <Input autoFocus aria-label="分类名称" placeholder="分类名称" value={name}
              disabled={saving} onChange={event => setName(event.target.value)} onPressEnter={() => void create()} />
            <Select
              aria-label="父级分类"
              style={{ width: '100%' }}
              value={parentId ?? ''}
              disabled={saving}
              options={[{ value: '', label: '顶级分类' }, ...options]}
              showSearch
              optionFilterProp="label"
              onChange={id => setParentId(id || null)}
            />
          </Space>
        </Modal>
      )}
    </>
  )
}
