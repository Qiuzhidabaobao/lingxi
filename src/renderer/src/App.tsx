// 2026-12-03 · 1.0.0 菜单按项目行业拼装，首启向导与启动更新检查接入。
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { Button, Layout, Menu, Select, Empty, message } from 'antd'
import {
  FormOutlined,
  ArrowUpOutlined,
  DeploymentUnitOutlined,
  ProjectOutlined,
  SettingOutlined
} from '@ant-design/icons'
import { useAppStore } from './store/appStore'
import { getFeatureModules, appBars } from './features/registry'
import AppearanceBackground from './appearance/AppearanceBackground'
import SettingsDrawer from './features/settings/SettingsDrawer'
import ExternalFileDrop from './features/files/ExternalFileDrop'
import InfiniteCanvas from './features/canvas/InfiniteCanvas'
import FirstRunWizard from './features/onboarding/FirstRunWizard'
import UpdateChecker from './features/update/UpdateChecker'
import EditorErrorBoundary from './features/editor/EditorErrorBoundary'
import { contrastTextFor, useAppearanceStore } from './appearance/store'
import { api } from './api'
import { DEFAULT_CANVAS_SHORTCUTS, normalizeCanvasShortcuts } from '@shared/canvasShortcuts'
import { canvasEnabledFor, resolveIndustry } from '@shared/industry'
import { EVT, type AppSettings, type ProjectFile, type ScreenshotResult } from '@shared/types'

const DesktopEditor = lazy(() => import('./features/editor/DesktopEditor'))
const { Sider, Content } = Layout

/** 无限画布是沉浸式全屏页：品牌版放在菜单第一项，摄影版默认不挂载。 */
const CANVAS_MENU_ITEM = { key: 'canvas', title: '无限画布', icon: DeploymentUnitOutlined }

export default function App(): JSX.Element {
  const {
    currentProjectId,
    currentProjectName,
    activeFeature,
    canvasShortcuts,
    setCanvasShortcuts,
    setProject,
    setFeature
  } = useAppStore()
  const projects = useAppStore((s) => s.projects)
  const projectsLoading = useAppStore((s) => s.projectsLoading)
  const refreshProjects = useAppStore((s) => s.refreshProjects)
  const {
    bgImage,
    sidebarColor,
    sidebarTextMode,
    sidebarTextColor,
    selectBorderColor,
    contentBgColor
  } = useAppearanceStore()
  const [editor, setEditor] = useState<{ file?: ProjectFile }>()
  useEffect(() => {
    const open = (event: Event) => setEditor({file: (event as CustomEvent<ProjectFile>).detail})
    window.addEventListener('lingxi:open-editor', open)
    return () => window.removeEventListener('lingxi:open-editor', open)
  }, [])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [onboardingOpen, setOnboardingOpen] = useState(false)
  /** 截图覆盖层确认后的裁剪结果；进入画布后由 InfiniteCanvas 导入。 */
  const [pendingScreenshot, setPendingScreenshot] = useState<ScreenshotResult | null>(null)

  /** 当前项目行业：项目级属性，切项目即切方向。 */
  const currentIndustry = resolveIndustry(
    projects.find((project) => project.id === currentProjectId)?.industry
  )
  /** 按行业取菜单；切换项目时自动重算。 */
  const modules = useMemo(() => getFeatureModules(currentIndustry), [currentIndustry])
  const menuModules = modules.filter((module) => module.key !== 'projects')
  const canvasEnabled = canvasEnabledFor(currentIndustry)
  const menuItems = useMemo(
    () => [
      { key: 'editor', title: '灵析编辑器', icon: FormOutlined },
      ...(canvasEnabled ? [CANVAS_MENU_ITEM] : []),
      ...menuModules.map((module) => ({
        key: module.key,
        title: module.title,
        icon: module.icon
      }))
    ],
    [canvasEnabled, menuModules]
  )
  const ActiveFeature = modules.find((module) => module.key === activeFeature)

  // 快捷键保存在主进程设置里：启动时读一次，设置页保存后由 appStore 同步更新。
  useEffect(() => {
    let alive = true
    void api.settings
      .get()
      .then((res) => {
        if (!alive || !res.ok || !res.data) return
        const normalized = normalizeCanvasShortcuts(res.data.canvasShortcuts)
        setCanvasShortcuts(normalized.error ? { ...DEFAULT_CANVAS_SHORTCUTS } : normalized.map)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [setCanvasShortcuts])

  // 全局截图快捷键 / 画布截图按钮确认后，主进程推回裁剪结果：
  // 有项目且当前行业挂载画布时切到画布并交给 InfiniteCanvas 导入；
  // 摄影版默认不挂载画布，截图已在剪贴板里，提示用户即可。
  useEffect(() => {
    return window.api.on(EVT.screenshotResult, (raw) => {
      const payload = raw as ScreenshotResult | null
      if (!payload || typeof payload.dataUrl !== 'string') return
      if (!useAppStore.getState().currentProjectId) {
        message.warning('截图已复制到剪贴板；请先在顶部选择项目')
        return
      }
      if (!canvasEnabled) {
        message.info('截图已复制到剪贴板；当前方向未启用无限画布')
        return
      }
      setPendingScreenshot(payload)
      setFeature('canvas')
    })
  }, [setFeature, canvasEnabled])

  // 切换项目时丢弃上一个项目未消费的截图，避免导入到错误项目。
  useEffect(() => {
    setPendingScreenshot(null)
  }, [currentProjectId])

  // 项目列表存在全局 store 里：启动时拉一次，窗口重新获得焦点时再校准一次
  // （新建 / 改名 / 删除项目后由项目管理页直接写入 store，顶部下拉即时同步）
  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects])

  // 设置：首启向导判断 / 默认方向 / 自动更新开关。设置页保存后重新拉取。
  const reloadSettings = (): void => {
    void api.settings
      .get()
      .then((res) => {
        if (res.ok && res.data) setSettings(res.data)
      })
      .catch(() => undefined)
  }
  useEffect(() => {
    reloadSettings()
  }, [])

  // 首次启动且还没有项目时弹向导；projectsLoading 期间不弹，避免闪一下。
  useEffect(() => {
    if (!settings || projectsLoading) return
    if (settings.onboardingDone !== true && projects.length === 0) setOnboardingOpen(true)
  }, [settings, projects.length, projectsLoading])

  // 项目切换导致方向变化时，把当前页纠正到新行业的可用模块：
  // 品牌版停在「图片管理」或摄影版停在「品牌资产 / 无限画布」都会显示空白，统一回到首个菜单页。
  useEffect(() => {
    const firstMenuKey = modules.find((module) => module.key !== 'projects')?.key ?? 'projects'
    if (activeFeature === 'canvas') {
      if (!canvasEnabled) setFeature(firstMenuKey)
      return
    }
    if (!modules.some((module) => module.key === activeFeature)) {
      setFeature(firstMenuKey)
    }
  }, [activeFeature, canvasEnabled, modules, setFeature])

  useEffect(() => {
    const onFocus = (): void => {
      void refreshProjects()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refreshProjects])

  /**
   * 顶部下拉的选项：项目列表 + 兜底项。
   * 兜底项用于「刚创建项目、列表还没同步到本组件」的极短窗口：用当前项目名占位，
   * 避免 antd Select 在找不到对应 option 时直接把项目 id 当作文本显示（看起来像乱码）。
   */
  const projectOptions = useMemo(() => {
    const options = projects.map((p) => ({ label: p.name, value: p.id }))
    if (currentProjectId && !projects.some((p) => p.id === currentProjectId)) {
      options.unshift({
        label: currentProjectName || '当前项目',
        value: currentProjectId
      })
    }
    return options
  }, [projects, currentProjectId, currentProjectName])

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
  }, [activeFeature, editor])

  const handleBackTop = (): void => {
    contentRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  if (editor) return (
    <EditorErrorBoundary onBack={()=>setEditor(undefined)}>
      <Suspense fallback={<div style={{height:'100vh',background:'#001319'}}/>}>
        <DesktopEditor projectId={currentProjectId} project={currentProjectName}
          file={editor.file} exit={()=>setEditor(undefined)}/>
      </Suspense>
    </EditorErrorBoundary>
  )

  // 无限画布：纯黑全屏，隐藏顶栏、侧栏、项目属性条和其他所有信息，
  // 只保留画布自己的左侧图标操作栏（由 InfiniteCanvas 内部渲染）。
  if (activeFeature === 'canvas' && canvasEnabled) {
    return (
      <div style={{ height: '100vh', width: '100vw', background: '#000', overflow: 'hidden' }}>
        <InfiniteCanvas
          onExit={() => setFeature('files')}
          projectId={currentProjectId}
          shortcuts={canvasShortcuts}
          pendingScreenshot={pendingScreenshot}
          onScreenshotConsumed={() => setPendingScreenshot(null)}
        />
      </div>
    )
  }

  // 全局主题色 = 左侧栏颜色；顶部栏同色，内容区背景色由外观设置决定（默认纯白）
  const theme = sidebarColor
  const topTextColor = contrastTextFor(theme)
  const contentBackground = bgImage ? 'transparent' : contentBgColor
  const textColor = sidebarTextMode === 'custom' ? sidebarTextColor : contrastTextFor(sidebarColor)
  // 浅色左侧栏（默认纯白）时，菜单选中 / 悬停背景改用淡蓝色，避免白底上看不出选中状态
  const darkSidebar = topTextColor === '#ffffff'
  const menuSelectedBg = darkSidebar ? 'rgba(255, 255, 255, 0.18)' : 'rgba(22, 119, 255, 0.10)'
  const menuHoverBg = darkSidebar ? 'rgba(255, 255, 255, 0.08)' : 'rgba(22, 119, 255, 0.06)'
  const menuSelectedColor = darkSidebar ? textColor : '#1677ff'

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
        .dfm-menu .ant-menu-item:hover { background: ${menuHoverBg} !important; }
        .dfm-menu .ant-menu-item-selected { background: ${menuSelectedBg} !important; color: ${menuSelectedColor} !important; }
        .dfm-menu .ant-menu-item-selected .anticon { color: ${menuSelectedColor} !important; }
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
              if (p) useAppStore.getState().openProject(p)
              else setProject(v ?? null, v === currentProjectId ? currentProjectName : '')
            }}
            options={projectOptions}
            showSearch
            optionFilterProp="label"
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
            items={menuItems.map((f) => ({
              key: f.key,
              label: f.title,
              icon: f.icon ? <f.icon /> : undefined
            }))}
            onClick={(e) => {
              if (e.key === 'editor') {
                setEditor({})
                return
              }
              // 无限画布按项目隔离：没有选中项目时先让用户选择项目
              if (e.key === 'canvas' && !currentProjectId) {
                message.warning('请先在顶部选择项目，再进入无限画布')
                return
              }
              setFeature(e.key)
            }}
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
              {activeFeature !== 'accounting' && appBars.map((b) => (
                <div key={b.key} style={{ marginBottom: 16 }}>
                  <b.component />
                </div>
              ))}
              {ActiveFeature ? (
                <ActiveFeature.component key={activeFeature === 'projects' ? 'projects' : currentProjectId} projectId={currentProjectId} />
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

      <SettingsDrawer
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onReplayOnboarding={() => {
          setSettingsOpen(false)
          setOnboardingOpen(true)
        }}
        onSettingsSaved={reloadSettings}
      />

      <FirstRunWizard
        open={onboardingOpen}
        onClose={() => setOnboardingOpen(false)}
        onDone={(industry) => {
          setSettings((prev) => ({
            ...(prev ?? { thumbAutoCleanDays: 30 }),
            defaultIndustry: industry,
            onboardingDone: true
          }))
          void refreshProjects()
        }}
      />

      <UpdateChecker />

      <ExternalFileDrop projectId={currentProjectId} projectName={currentProjectName} />
    </div>
  )
}
