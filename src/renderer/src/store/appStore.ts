// 2026-12-02 · 0.31.2 记住退出时的项目，下次启动自动恢复。
import { CH } from '@shared/types'
import { projectHome } from '@shared/workflow'
import { create } from 'zustand'
import { api } from '@/api'
import { DEFAULT_CANVAS_SHORTCUTS } from '@shared/canvasShortcuts'
import type { CanvasShortcutMap, Project } from '@shared/types'

/** 上次选中的项目：只存 id 与名称，启动时再用主进程项目列表校验是否仍存在。 */
const LAST_PROJECT_KEY = 'dfm-last-project'

interface LastProject {
  id: string
  name: string
}

function readLastProject(): LastProject | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.localStorage.getItem(LAST_PROJECT_KEY)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const value = parsed as Partial<LastProject>
    if (typeof value.id !== 'string' || !value.id) return null
    return { id: value.id, name: typeof value.name === 'string' ? value.name : '' }
  } catch {
    return null
  }
}

function writeLastProject(id: string | null, name = ''): void {
  if (typeof window === 'undefined') return
  try {
    if (!id) {
      window.localStorage.removeItem(LAST_PROJECT_KEY)
      return
    }
    window.localStorage.setItem(LAST_PROJECT_KEY, JSON.stringify({ id, name }))
  } catch {
    // localStorage 不可用时只影响记忆功能，不影响项目操作
  }
}

const initialLastProject = readLastProject()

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
  openProject: (project: Project) => void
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
  // 启动时先恢复上次项目；refreshProjects 会用主进程列表校验，已删除则自动清空。
  currentProjectId: initialLastProject?.id ?? null,
  currentProjectName: initialLastProject?.name ?? '',
  activeFeature: 'projects',
  accountingOrderId: null,
  projects: [],
  projectsLoading: false,
  canvasShortcuts: { ...DEFAULT_CANVAS_SHORTCUTS },
  openProject: (project) => {
    writeLastProject(project.id, project.name)
    void window.api.invoke(CH.projectVisited,project.id).catch(()=>{})
    set({ currentProjectId: project.id, currentProjectName: project.name,
      activeFeature: projectHome(project.industry), accountingOrderId: null })
  },
  setProject: (id, name = '') => {
    writeLastProject(id, name)
    set({ currentProjectId: id, currentProjectName: name })
  },
  setFeature: (key) => set({ activeFeature: key, accountingOrderId: null }),
  showAccountingOrder: (id) => set({ activeFeature: 'accounting', accountingOrderId: id }),
  setCanvasShortcuts: (map) => set({ canvasShortcuts: map }),
  setProjects: (list) =>
    set((state) => {
      const current = state.currentProjectId
        ? list.find((project) => project.id === state.currentProjectId)
        : undefined
      // 项目在别处被删除：同步清空记忆，避免下次启动又尝试恢复一个不存在的项目。
      if (state.currentProjectId && !current) {
        writeLastProject(null)
        return { projects: list, currentProjectId: null, currentProjectName: '' }
      }
      // 项目改名：顶部下拉立即用新名称，同时更新记忆。
      if (current && current.name !== state.currentProjectName) {
        writeLastProject(current.id, current.name)
        return { projects: list, currentProjectName: current.name }
      }
      return { projects: list }
    }),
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
          writeLastProject(null)
          return {
            projects: list,
            projectsLoading: false,
            currentProjectId: null,
            currentProjectName: ''
          }
        }
        if (current && current.name !== state.currentProjectName) {
          writeLastProject(current.id, current.name)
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
