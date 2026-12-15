import { useCallback, useEffect, useRef } from 'react'

// 一批图片只触发一次 React 更新。用首张图开始计时，持续滚动也不推迟刷新。
export function useThumbnailRefresh(refresh: () => void) {
  const timer = useRef<number | null>(null)
  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current)
    timer.current = null
  }, [])
  useEffect(() => cancel, [cancel])
  const schedule = useCallback(() => {
    if (timer.current !== null) return
    timer.current = window.setTimeout(() => {
      timer.current = null
      refresh()
    }, 60)
  }, [refresh])
  return { schedule, cancel }
}
