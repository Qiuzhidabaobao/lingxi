// 项目属性条 —— 常驻横条：总负责人 / 对接人 / 参与人员 直接在条上填写，
// 失焦、回车或选择标签后自动保存（写盘到 .designfm/项目信息.txt，外部编辑会同步回来）。
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { App as AntdApp, Card, Input, Select, Space, Typography } from 'antd'
import { api } from '@/api'
import { useAppStore } from '@/store/appStore'
import type { ProjectProperties } from '@shared/types'

const { Text } = Typography

/** 横条上的单个「标签 + 值」字段。 */
function Field({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <Space size={6}>
      <Text type="secondary">{label}</Text>
      {children}
    </Space>
  )
}

export default function PropertyBar(): JSX.Element | null {
  const projectId = useAppStore((s) => s.currentProjectId)
  const [props, setProps] = useState<ProjectProperties | null>(null)
  // 三个可编辑字段的本地草稿：输入时只改草稿，失焦 / 回车 / 选中后写盘
  const [leader, setLeader] = useState('')
  const [contact, setContact] = useState('')
  const [members, setMembers] = useState<string[]>([])
  const { message } = AntdApp.useApp()
  // 保存时以最新属性为基底，避免闭包拿到旧对象
  const propsRef = useRef<ProjectProperties | null>(null)

  // 统一入口：props 变化时同步本地草稿
  const applyProps = (next: ProjectProperties): void => {
    propsRef.current = next
    setProps(next)
    setLeader(next.leader ?? '')
    setContact(next.contact ?? '')
    setMembers(next.members ?? [])
  }

  // 拉取属性 + 订阅外部编辑同步；切换项目或卸载时取消订阅。
  useEffect(() => {
    if (!projectId) {
      propsRef.current = null
      setProps(null)
      return
    }
    let mounted = true
    api.properties.get(projectId).then((r) => {
      if (!mounted) return
      if (r.ok && r.data) applyProps(r.data)
      else if (!r.ok) message.error(r.error ?? '加载项目信息失败')
    })
    const off = window.api.on('properties:changed', (p) => {
      const next = p as ProjectProperties
      if (next && next.projectId === projectId) applyProps(next)
    })
    return () => {
      mounted = false
      off()
    }
  }, [projectId, message])

  if (!projectId) return null

  /** 把某个字段的改动写回项目信息；失败提示但不回滚输入框内容。 */
  const save = async (patch: Partial<ProjectProperties>): Promise<void> => {
    const base = propsRef.current
    if (!projectId || !base) return
    const next: ProjectProperties = { ...base, ...patch, projectId }
    const r = await api.properties.save(projectId, next)
    if (r.ok && r.data) {
      propsRef.current = r.data
      setProps(r.data)
    } else {
      message.error(r.error ?? '保存项目信息失败')
    }
  }

  /** 文本字段失焦 / 回车：内容有变化才保存。 */
  const commitText = (field: 'leader' | 'contact', value: string): void => {
    const base = propsRef.current
    if (!base) return
    const current = (field === 'leader' ? base.leader : base.contact) ?? ''
    if (value.trim() === current.trim()) return
    void save(field === 'leader' ? { leader: value.trim() } : { contact: value.trim() })
  }

  /** 参与人员（标签选择）变化后立即保存。 */
  const commitMembers = (next: string[]): void => {
    setMembers(next)
    const current = propsRef.current?.members ?? []
    if (next.join('\u0000') === current.join('\u0000')) return
    void save({ members: next })
  }

  return (
    <Card size="small" style={{ borderRadius: 8 }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8
        }}
      >
        {props ? (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: '8px 24px'
            }}
          >
            <Field label="项目名">
              <Text strong>{props.name || '未填写'}</Text>
            </Field>
            <Field label="总负责人">
              <Input
                size="small"
                style={{ width: 120 }}
                placeholder="未填写"
                value={leader}
                onChange={(e) => setLeader(e.target.value)}
                onBlur={() => commitText('leader', leader)}
                onPressEnter={() => commitText('leader', leader)}
                aria-label="总负责人"
              />
            </Field>
            <Field label="对接人">
              <Input
                size="small"
                style={{ width: 120 }}
                placeholder="未填写"
                value={contact}
                onChange={(e) => setContact(e.target.value)}
                onBlur={() => commitText('contact', contact)}
                onPressEnter={() => commitText('contact', contact)}
                aria-label="对接人"
              />
            </Field>
            <Field label="参与人员">
              <Select
                mode="tags"
                size="small"
                style={{ width: 220 }}
                placeholder="输入后回车添加"
                value={members}
                onChange={commitMembers}
                tokenSeparators={[',', '，', '、']}
                open={false}
                suffixIcon={null}
                aria-label="参与人员"
              />
            </Field>
          </div>
        ) : (
          <Text type="secondary">项目信息加载中…</Text>
        )}

        <Text type="secondary" style={{ fontSize: 12 }}>
          填写后自动保存
        </Text>
      </div>
    </Card>
  )
}
