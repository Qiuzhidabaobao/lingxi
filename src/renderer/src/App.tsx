import { useEffect, useRef, useState } from 'react'
import { Button, Layout, Menu, Select, Empty } from 'antd'
import { ArrowUpOutlined, ProjectOutlined, SettingOutlined } from '@ant-design/icons'
import { api } from './api'
import { useAppStore } from './store/appStore'
import { featureModules, appBars } from './features/registry'
import AppearanceBackground from './appearance/AppearanceBackground'
import SettingsDrawer from './features/settings/SettingsDrawer'
import { contrastTextFor, useAppearanceStore } from './appearance/store'
import type { Project } from '@shared/types'

const { Sider, Content } = Layout

/** 左侧菜单只展示功能页，项目管理由顶部栏按钮进入 */
const menuModules = featureModules.filter((f) => f.key !== 'projects')

/**
 * 把 #rrggbb 与白色按比例混合：whiteRatio 为白色占比（0~1）。
 * 用于由左侧栏主题色推导内容区的浅色调；解析失败时回退到中性浅灰。
 */
function mixWithWhite(color: string, whiteRatio: number): string {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(color.trim())
  if (!match) return '#f5f5f5'
  const ratio = Math.min(1, Math.max(0, whiteRatio))
  const mixChannel = (offset: number): string => {
    const channel = parseInt(match[1].slice(offset, offset + 2), 16)
    return Math.round(channel + (255 - channel) * ratio)
      .toString(16)
      .padStart(2, '0')
  }
  return `#${mixChannel(0)}${mixChannel(2)}${mixChannel(4)}`
}

export default function App(): JSX.Element {
  const { currentProjectId, activeFeature, setProject, setFeature } = useAppStore()
  const { bgImage, sidebarColor, sidebarTextMode, sidebarTextColor, selectBorderColor } =
    useAppearanceStore()
  const [projects, setProjects] = useState<Project[]>([])
  const [settingsOpen, setSettingsOpen] = useState(false)

  useEffect(() => {
    api.projects.list().then((r) => {
      if (r.ok && r.data) setProjects(r.data)
    })
  }, [])

  // 回到顶部：滚动超过约一屏后出现，固定在右下角，不遮挡内容操作
  const contentRef = useRef<HTMLDivElement>(null)
  const [showBackTop, setShowBackTop] = useState(false)

  useEffect(() => {
    const el = contentRef.current
    if (!el) return
    const onScroll = (): void => {
      setShowBackTop(el.scrollTop > Math.max(320, el.clientHeight * 0.6))
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    onScroll()
    return () => el.removeEventListener('scroll', onScroll)
  }, [activeFeature])

  const handleBackTop = (): void => {
    contentRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const ActiveFeature = featureModules.find((f) => f.key === activeFeature)

  // 全局主题色 = 左侧栏颜色；顶部栏同色，内容区用其浅色调保证可读
  const theme = sidebarColor
  const topTextColor = contrastTextFor(theme)
  const contentBackground = bgImage ? 'transparent' : mixWithWhite(theme, 0.92)
  const textColor = sidebarTextMode === 'custom' ? sidebarTextColor : contrastTextFor(sidebarColor)

  return (
    <div
      style={{
        height: '100vh',
        display: 'flex',
        flexDirection: 'column',
        background: 'transparent',
        position: 'relative',
        zIndex: 1
      }}
    >
      <AppearanceBackground />
      <style>{`
        .dfm-menu.ant-menu { background: transparent !important; border: none !important; }
        .dfm-menu .ant-menu-item { color: ${textColor} !important; }
        .dfm-menu .ant-menu-item .anticon { color: ${textColor} !important; }
        .dfm-menu .ant-menu-item-selected { background: rgba(255, 255, 255, 0.18) !important; }
        .dfm-select-wrap .ant-select-selector { background: #fff !important; border-color: ${selectBorderColor} !important; }
        .dfm-topbar .ant-btn { float: none !important; margin-top: 0 !important; margin-right: 0 !important; }
        .dfm-topbar .dfm-settings-btn.ant-btn:hover { background: rgba(128, 128, 128, 0.18) !important; color: ${topTextColor} !important; }
      `}</style>

      {/* 顶部栏：项目管理入口 + 项目选择 + 右上角设置图标 */}
      <div
        className="dfm-topbar"
        style={{
          flex: '0 0 56px',
          height: 56,
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          padding: '0 16px',
          background: theme,
          color: topTextColor,
          borderBottom: '1px solid rgba(0, 0, 0, 0.08)',
          position: 'relative',
          zIndex: 2
        }}
      >
        <Button
          icon={<ProjectOutlined />}
          type={activeFeature === 'projects' ? 'primary' : 'default'}
          onClick={() => setFeature('projects')}
        >
          项目管理
        </Button>
        <div style={{ flex: 1, minWidth: 0 }} />
        <div className="dfm-select-wrap" style={{ width: 220 }}>
          <Select
            style={{ width: '100%' }}
            placeholder="选择项目"
            value={currentProjectId ?? undefined}
            onChange={(v) => {
              const p = projects.find((x) => x.id === v)
              setProject(v ?? null, p?.name)
            }}
            options={projects.map((p) => ({ label: p.name, value: p.id }))}
          />
        </div>
        <Button
          className="dfm-settings-btn"
          type="text"
          icon={<SettingOutlined />}
          aria-label="设置"
          title="设置"
          onClick={() => setSettingsOpen(true)}
          style={{
            color: topTextColor,
            fontSize: 18,
            width: 36,
            height: 36,
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}
        />
      </div>

      <Layout style={{ flex: 1, minHeight: 0, background: 'transparent' }}>
        <Sider
          width={230}
          theme="dark"
          className="dfm-sidebar"
          style={{ background: theme, overflow: 'auto' }}
        >
          <Menu
            className="dfm-menu"
            theme="dark"
            mode="inline"
            selectedKeys={[activeFeature]}
            style={{ paddingTop: 8 }}
            items={menuModules.map((f) => ({
              key: f.key,
              label: f.title,
              icon: f.icon ? <f.icon /> : undefined
            }))}
            onClick={(e) => setFeature(e.key)}
          />
        </Sider>
        <Layout
          style={{ background: 'transparent', position: 'relative', zIndex: 1, minHeight: 0 }}
        >
          <Content
            style={{
              position: 'relative',
              minHeight: 0,
              overflow: 'hidden',
              background: contentBackground
            }}
          >
            <div ref={contentRef} style={{ height: '100%', overflow: 'auto', padding: 16 }}>
              {appBars.map((b) => (
                <div key={b.key} style={{ marginBottom: 16 }}>
                  <b.component />
                </div>
              ))}
              {ActiveFeature ? (
                <ActiveFeature.component />
              ) : (
                <Empty description="功能模块加载中…" />
              )}
            </div>
          </Content>
        </Layout>
      </Layout>

      {showBackTop && (
        <Button
          type="primary"
          shape="circle"
          icon={<ArrowUpOutlined />}
          onClick={handleBackTop}
          title="回到顶部"
          aria-label="回到顶部"
          style={{
            position: 'fixed',
            right: 28,
            bottom: 28,
            zIndex: 100,
            boxShadow: '0 6px 16px rgba(0, 0, 0, 0.18)'
          }}
        />
      )}

      <SettingsDrawer open={settingsOpen} onClose={() => setSettingsOpen(false)} />
    </div>
  )
}
