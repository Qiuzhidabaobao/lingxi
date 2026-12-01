// 2026-12-01 · 0.29.0 支持从报价跳转到关联制作交付记录。
import { create } from 'zustand'
import { api } from '@/api'
import { DEFAULT_CANVAS_SHORTCUTS } from '@shared/canvasShortcuts'
import type { CanvasShortcutMap, Project } from '@shared/types'

interface AppState {
  currentProjectId: string | null
  currentProjectName: string
  activeFeature: string
  accountingOrderId: string | null
  /** 全局项目列表：顶部「切换项目」下拉与项目管理页共用，避免各自缓存导致不同步。 */
  projects: Project[]
  projectsLoading: boolean
  /** 无限画布快捷键：App 启动时读取设置，设置页保存后同步过来。 */
  canvasShortcuts: CanvasShortcutMap
  setProject: (id: string | null, name?: string) => void
  setFeature: (key: string) => void
  showAccountingOrder: (id: string) => void
  setCanvasShortcuts: (map: CanvasShortcutMap) => void
  /** 直接用已知列表更新（项目管理页加载 / 新建 / 编辑后调用，避免重复请求）。 */
  setProjects: (list: Project[]) => void
  /** 从主进程重新拉取项目列表，并校正当前选中项目（被删除则清空、改名则同步名称）。 */
  refreshProjects: () => Promise<Project[]>
}

export const useAppStore = create<AppState>((set) => ({
  currentProjectId: null,
  currentProjectName: '',
  activeFeature: 'projects',
  accountingOrderId: null,
  projects: [],
  projectsLoading: false,
  canvasShortcuts: { ...DEFAULT_CANVAS_SHORTCUTS },
  setProject: (id, name = '') => set({ currentProjectId: id, currentProjectName: name }),
  setFeature: (key) => set({ activeFeature: key, accountingOrderId: null }),
  showAccountingOrder: (id) => set({ activeFeature: 'accounting', accountingOrderId: id }),
  setCanvasShortcuts: (map) => set({ canvasShortcuts: map }),
  setProjects: (list) => set({ projects: list }),
  refreshProjects: async () => {
    set({ projectsLoading: true })
    try {
      const r = await api.projects.list()
      if (!r.ok || !Array.isArray(r.data)) {
        set({ projectsLoading: false })
        return []
      }
      const list = r.data
      set((state) => {
        const current = state.currentProjectId
          ? list.find((p) => p.id === state.currentProjectId)
          : undefined
        // 当前项目已被删除：清空选择，避免顶部下拉显示一个不存在的项目 id
        if (state.currentProjectId && !current) {
          return {
            projects: list,
            projectsLoading: false,
            currentProjectId: null,
            currentProjectName: ''
          }
        }
        return {
          projects: list,
          projectsLoading: false,
          currentProjectName: current ? current.name : state.currentProjectName
        }
      })
      return list
    } catch {
      set({ projectsLoading: false })
      return []
    }
  }
}))
