import { useState } from 'react'
import { Button } from 'antd'
import { BgColorsOutlined } from '@ant-design/icons'
import AppearanceModal from './AppearanceModal'

/** 「外观」按钮：点击打开外观自定义弹窗 */
export default function AppearanceButton(): JSX.Element {
  const [open, setOpen] = useState(false)

  return (
    <>
      <Button
        size="small"
        icon={<BgColorsOutlined />}
        style={{ float: 'right', marginTop: 11, marginRight: 8 }}
        onClick={() => setOpen(true)}
      >
        外观
      </Button>
      <AppearanceModal open={open} onClose={() => setOpen(false)} />
    </>
  )
}
