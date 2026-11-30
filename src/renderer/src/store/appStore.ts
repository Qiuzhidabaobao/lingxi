import { create } from 'zustand'

interface AppState {
  currentProjectId: string | null
  currentProjectName: string
  activeFeature: string
  setProject: (id: string | null, name?: string) => void
  setFeature: (key: string) => void
}

export const useAppStore = create<AppState>((set) => ({
  currentProjectId: null,
  currentProjectName: '',
  activeFeature: 'projects',
  setProject: (id, name = '') => set({ currentProjectId: id, currentProjectName: name }),
  setFeature: (key) => set({ activeFeature: key })
}))
