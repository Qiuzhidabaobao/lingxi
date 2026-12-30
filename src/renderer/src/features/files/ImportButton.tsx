import { Button, Dropdown } from 'antd'
import { DownOutlined, FileOutlined, FolderOpenOutlined, ImportOutlined } from '@ant-design/icons'

export const CHOOSE_IMPORT_EVENT = 'dfm:choose-import'

export function ImportButton({ disabled }: { disabled?: boolean }): JSX.Element {
  return (
    <Dropdown disabled={disabled} trigger={['click']} menu={{
      items: [
        { key: 'files', icon: <FileOutlined />, label: '导入文件（可多选）' },
        { key: 'folders', icon: <FolderOpenOutlined />, label: '导入文件夹（可多选）' }
      ],
      onClick: ({ key }) => window.dispatchEvent(new CustomEvent(CHOOSE_IMPORT_EVENT, { detail: key }))
    }}>
      <Button type="primary" disabled={disabled} icon={<ImportOutlined />}
        title="复制到当前项目，按文件夹名或文件类型分类，保留原件">
        导入 <DownOutlined />
      </Button>
    </Dropdown>
  )
}
