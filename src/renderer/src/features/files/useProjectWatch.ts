import { useEffect } from 'react'
import { EVT } from '@shared/types'
import { api } from '@/api'

export function useProjectWatch(projectId: string | null | undefined): void {
  useEffect(() => {
    if (!projectId) return
    let disposed = false
    let running = false
    let dirty = false
    const refresh = async (): Promise<void> => {
      dirty = true
      if (running || disposed) return
      running = true
      try {
        while (dirty && !disposed) {
          dirty = false
          const result = await api.projects.scan(projectId, true)
          if (!disposed && result.ok) {
            window.dispatchEvent(new CustomEvent('dfm:files-imported', { detail: { projectId } }))
          }
        }
      } catch (error) {
        console.warn('项目变化检查失败', error)
      } finally {
        running = false
      }
    }
    const off = window.api.on(EVT.projectDirty, (id, interrupted) => {
      if (id !== projectId) return
      if (interrupted) window.addEventListener('focus', refresh)
      void refresh()
    })
    // 先监听再校准一次，覆盖页面关闭期间或首次加载期间发生的变化。
    void api.projects.watch(projectId, true).then(result => {
      if (disposed) return
      if (!result.ok) window.addEventListener('focus', refresh)
      void refresh()
    }).catch(() => undefined)
    return () => {
      disposed = true
      off()
      window.removeEventListener('focus', refresh)
      void api.projects.watch(projectId, false).catch(() => undefined)
    }
  }, [projectId])
}
