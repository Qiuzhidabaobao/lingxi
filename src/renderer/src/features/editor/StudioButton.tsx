import { useState } from 'react'
import { Button, message } from 'antd'
import { EditOutlined } from '@ant-design/icons'
import { api } from '@/api'

export async function openInStudio(id: string, selection?: string[]) {
  try {
    const result = await api.designEditor.launchStudio(id, selection, selection ? 'library' : undefined)
    if (!result.ok) throw Error(result.error || '无法启动灵析编辑器')
  } catch (error) {
    message.error(error instanceof Error ? error.message : '无法启动灵析编辑器')
  }
}

interface Props {
  id: string
  small?: boolean
  compact?: boolean
  selection?: string[]
}

export default function StudioButton({ id, small, compact, selection }: Props) {
  const [loading, setLoading] = useState(false)
  const label = selection ? '按顺序修图（' + selection.length + ' 张）' : '用灵析编辑器打开'
  const title = selection ? '按当前列表顺序将勾选的原图发送到灵析编辑器' : '用灵析编辑器打开原文件'
  return <Button size={small ? 'small' : 'middle'} loading={loading} icon={<EditOutlined />}
    aria-label={label} title={title} onDoubleClick={event => event.stopPropagation()}
    onClick={async event => {
      event.stopPropagation()
      if (loading) return
      setLoading(true)
      try { await openInStudio(id, selection) } finally { setLoading(false) }
    }}>{compact ? '修图' : label}</Button>
}
