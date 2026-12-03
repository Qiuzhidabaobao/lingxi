// 文件库右键菜单 + 对应的操作弹窗。
// 菜单只负责「发出动作」，具体弹窗集中渲染一份（FileActionsDialogs），
// 避免每个文件行都挂一组 Modal 造成不必要的挂载开销。
import { useEffect, useState, type ReactNode } from 'react'
import { App as AntdApp, Dropdown, Input, Modal, Select, Space, Typography, type MenuProps } from 'antd'
import {
  BranchesOutlined,
  CopyOutlined,
  DeleteOutlined,
  EditOutlined,
  FolderOpenOutlined,
  FolderOutlined,
  NodeIndexOutlined,
  TagsOutlined
} from '@ant-design/icons'
import { api } from '@/api'
import type { AiLinkUsage, Label, ProjectFile } from '@shared/types'

const { Text } = Typography

/** 需要弹窗确认的动作。 */
export type FileDialogAction = 'labels' | 'category' | 'version' | 'rename' | 'delete'
/** 右键菜单里的全部动作（复制 / 移动直接用原生流程，不需要弹窗）。 */
export type FileMenuAction = FileDialogAction | 'copy-version' | 'copy-branch' | 'move'

/** 下拉选项（分类用）。 */
export interface ActionOption {
  value: string
  label: string
}

interface FileActionsMenuProps {
  file: ProjectFile
  onAction: (file: ProjectFile, action: FileMenuAction) => void
  children: ReactNode
}

/**
 * 包住文件卡片 / 文件行：右键弹出快捷菜单。
 * 用 Dropdown 的 contextMenu 触发，不拦截左键单击 / 双击 / 悬浮预览的事件流。
 */
export function FileActionsMenu({ file, onAction, children }: FileActionsMenuProps): JSX.Element {
  const items: MenuProps['items'] = [
    { key: 'labels', label: '设置标签…', icon: <TagsOutlined /> },
    { key: 'category', label: '设置分类…', icon: <FolderOutlined /> },
    { key: 'copy-version', label: '复制（增加版本号）', icon: <CopyOutlined /> },
    { key: 'copy-branch', label: '复制（增加分支）', icon: <BranchesOutlined /> },
    { key: 'version', label: '增加节点（创建版本）', icon: <NodeIndexOutlined /> },
    { type: 'divider' },
    { key: 'rename', label: '重命名…', icon: <EditOutlined /> },
    { key: 'move', label: '移动位置…', icon: <FolderOpenOutlined /> },
    { type: 'divider' },
    { key: 'delete', label: '删除文件', icon: <DeleteOutlined />, danger: true }
  ]
  return (
    <Dropdown
      trigger={['contextMenu']}
      menu={{
        items,
        onClick: ({ key }) => onAction(file, key as FileMenuAction)
      }}
    >
      <div style={{ minWidth: 0 }}>{children}</div>
    </Dropdown>
  )
}

interface FileActionsDialogsProps {
  request: { file: ProjectFile; action: FileDialogAction } | null
  labels: Label[]
  categoryOptions: ActionOption[]
  onClose: () => void
  /** 操作成功（标签 / 分类 / 版本 / 重命名）后刷新列表。 */
  onChanged: () => void
  /** 删除成功后把文件从列表移除。 */
  onRemoved: (fileId: string) => void
}

/** 集中渲染右键菜单用到的弹窗（同一时间只会打开一个）。 */
export function FileActionsDialogs({
  request,
  labels,
  categoryOptions,
  onClose,
  onChanged,
  onRemoved
}: FileActionsDialogsProps): JSX.Element {
  const { message } = AntdApp.useApp()
  const [busy, setBusy] = useState(false)
  const [labelDraft, setLabelDraft] = useState<string[]>([])
  const [categoryDraft, setCategoryDraft] = useState<string[]>([])
  const [versionNote, setVersionNote] = useState('')
  const [renameName, setRenameName] = useState('')

  // 每次打开新动作时重置草稿
  useEffect(() => {
    if (!request) return
    setBusy(false)
    setLabelDraft([...request.file.labelIds])
    setCategoryDraft(request.file.categoryIds ?? [])
    setVersionNote('')
    setRenameName(request.file.name)
  }, [request])

  if (!request) return <></>

  const { file, action } = request

  const wrap = async (task: () => Promise<void>): Promise<void> => {
    setBusy(true)
    try {
      await task()
    } finally {
      setBusy(false)
    }
  }

  const saveLabels = (): void => {
    void wrap(async () => {
      const r = await api.files.setLabels(file.id, labelDraft)
      if (!r.ok) {
        message.error(r.error || '设置标签失败')
        return
      }
      message.success('标签已更新')
      onChanged()
      onClose()
    })
  }

  const saveCategory = (): void => {
    void wrap(async () => {
      const r = await api.files.setCategories(file.id, categoryDraft)
      if (!r.ok) {
        message.error(r.error || '设置分类失败')
        return
      }
      message.success('分类已更新')
      onChanged()
      onClose()
    })
  }

  const createVersion = (): void => {
    void wrap(async () => {
      const r = await api.files.createVersion(file.id, versionNote.trim() || undefined)
      if (!r.ok || !r.data) {
        message.error(r.error || '创建版本失败')
        return
      }
      message.success(`已创建版本节点 v${r.data.versionNo}`)
      onChanged()
      onClose()
    })
  }

  const renameFile = (): void => {
    void wrap(async () => {
      const r = await api.files.rename(file.id, renameName)
      if (!r.ok || !r.data) {
        message.error(r.error || '重命名失败')
        return
      }
      message.success(`已重命名为「${r.data.name}」`)
      onChanged()
      onClose()
    })
  }

  /**
   * 删除被 AI 链接引用的文件：主进程默认拒绝，这里再确认一次并列出使用方。
   * 「确认删除」走 force=true；取消则直接关掉删除弹窗，回到文件列表。
   */
  const confirmBlockedDelete = (target: ProjectFile, usages: AiLinkUsage[]): void => {
    Modal.confirm({
      title: '该文件仍被 AI 使用',
      width: 460,
      content: (
        <div>
          <div style={{ marginBottom: 8 }}>
            删除「{target.name}」后，下列 AI 文件里的链接会失效，需要在 Illustrator 里重新链接。
          </div>
          <div style={{ maxHeight: 220, overflowY: 'auto' }}>
            {usages.map((usage) => (
              <div
                key={usage.fileId}
                style={{
                  display: 'flex',
                  alignItems: 'baseline',
                  gap: 12,
                  padding: '3px 0'
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div
                    style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {usage.fileName}
                  </div>
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {usage.relativePath}
                  </Text>
                </div>
                {usage.count > 1 && <Text type="secondary">×{usage.count}</Text>}
              </div>
            ))}
          </div>
        </div>
      ),
      okText: '确认删除',
      cancelText: '取消删除',
      okButtonProps: { danger: true },
      onOk: async () => {
        const forced = await api.files.remove(target.id, true)
        if (!forced.ok) {
          message.error(forced.error || '删除文件失败')
          return
        }
        message.success(`已把「${target.name}」移入回收站`)
        onRemoved(target.id)
        onClose()
      },
      onCancel: () => onClose()
    })
  }

  const deleteFile = (): void => {
    void wrap(async () => {
      const r = await api.files.remove(file.id)
      if (!r.ok) {
        const usages = r.data?.usages
        if (usages && usages.length > 0) {
          confirmBlockedDelete(file, usages)
          return
        }
        message.error(r.error || '删除文件失败')
        return
      }
      message.success(`已把「${file.name}」移入回收站`)
      onRemoved(file.id)
      onClose()
    })
  }

  return (
    <>
      <Modal
        title="设置文件标签"
        open={action === 'labels'}
        onOk={saveLabels}
        onCancel={onClose}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          {file.name}
        </Text>
        <Select
          mode="multiple"
          allowClear
          style={{ width: '100%' }}
          placeholder="选择标签（可多选）"
          optionFilterProp="label"
          value={labelDraft}
          options={labels.map((l) => ({ value: l.id, label: l.name }))}
          onChange={(ids: string[]) => setLabelDraft(ids)}
        />
      </Modal>

      <Modal
        title="设置文件分类"
        open={action === 'category'}
        onOk={saveCategory}
        onCancel={onClose}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          {file.name}
        </Text>
        <Select
          mode="multiple"
          allowClear
          showSearch
          optionFilterProp="label"
          maxTagCount="responsive"
          style={{ width: '100%' }}
          placeholder="选择分类（可多选、可清除）"
          value={categoryDraft}
          options={categoryOptions}
          onChange={(v?: string[]) => setCategoryDraft(Array.isArray(v) ? v : [])}
        />
      </Modal>

      <Modal
        title="增加节点（创建版本）"
        open={action === 'version'}
        onOk={createVersion}
        onCancel={onClose}
        okText="创建"
        cancelText="取消"
        confirmLoading={busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
          为「{file.name}」保存一份当前内容的版本快照，可随时还原。
        </Text>
        <Input
          placeholder="版本备注（可选）"
          maxLength={100}
          value={versionNote}
          onChange={(e) => setVersionNote(e.target.value)}
          onPressEnter={createVersion}
        />
      </Modal>

      <Modal
        title="重命名文件"
        open={action === 'rename'}
        onOk={renameFile}
        onCancel={onClose}
        okText="保存"
        cancelText="取消"
        confirmLoading={busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Input
            value={renameName}
            maxLength={200}
            placeholder="新的文件名（不含扩展名时自动沿用原扩展名）"
            onChange={(e) => setRenameName(e.target.value)}
            onPressEnter={renameFile}
          />
          <Text type="secondary" style={{ fontSize: 12 }}>
            只重命名磁盘文件，不移动所在文件夹。
          </Text>
        </Space>
      </Modal>

      <Modal
        title="删除文件"
        open={action === 'delete'}
        onOk={deleteFile}
        onCancel={onClose}
        okText="删除"
        cancelText="取消"
        okButtonProps={{ danger: true }}
        confirmLoading={busy}
        maskClosable={!busy}
        destroyOnHidden
      >
        <Space direction="vertical" size={8} style={{ width: '100%' }}>
          <Text>
            将把「{file.name}」移入系统回收站（可从回收站还原），并清除它的版本快照、缩略图缓存和汇总文件夹引用。
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            源文件所在的项目目录：文件被移出后重新扫描也不会再出现在文件库中。
          </Text>
        </Space>
      </Modal>
    </>
  )
}
