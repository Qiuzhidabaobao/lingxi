import { useMemo, useState } from 'react'
import { Button, Modal, message } from 'antd'
import { SendOutlined } from '@ant-design/icons'
import { api } from '@/api'
import type { ProjectFile } from '@shared/types'
import { retouchOrder } from '@shared/workflow'

interface Props {
  rows: readonly ProjectFile[]
  disabled?: boolean
  picker?: boolean
  onSent?: () => void
}

export function RetouchButton({ rows, disabled, picker, onSent }: Props): JSX.Element {
  const queue = useMemo(() => retouchOrder(rows), [rows])
  const [launching, setLaunching] = useState(false)
  async function send() {
    if (disabled || launching || !queue.length) return
    setLaunching(true)
    try {
      const result = await api.designEditor.launchStudio(queue[0], queue)
      if (!result.ok) throw Error(result.error || '请检查独立编辑器是否已安装')
      onSent?.()
      message.success('已发送 ' + queue.length + ' 张，修好后可在编辑器左下角点「保存并下一张」')
    } catch (error) {
      Modal.error({ title: '无法启动顺序修图', zIndex: 2200,
        content: error instanceof Error ? error.message : '请检查独立编辑器是否已安装' })
    } finally {
      setLaunching(false)
    }
  }
  return (
    <Button icon={<SendOutlined />} type={picker ? 'primary' : 'default'} disabled={disabled || !queue.length} loading={launching}
      title="按当前列表顺序发送终选为「选中」的在线可编辑图片，RAW＋JPG 配对优先使用 RAW"
      onClick={() => void send()}>
      {picker ? '发送到编辑器' : '开始修图'}（{queue.length} 张）
    </Button>
  )
}
