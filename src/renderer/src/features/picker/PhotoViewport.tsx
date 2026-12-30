import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import type { ProjectFile } from '@shared/types'

const PHOTO_ID = 'application/x-lingxi-photo-id'
const fit = { x: 0, y: 0, scale: 1 }

export function dragPhoto(event: DragEvent, id: string): void {
  event.dataTransfer.effectAllowed = 'copy'
  event.dataTransfer.setData(PHOTO_ID, id)
}

export function compareDrop(onDrop: (id: string) => void) {
  return {
    onDragOver(event: DragEvent) {
      if (!event.dataTransfer.types.includes(PHOTO_ID)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    },
    onDrop(event: DragEvent) {
      const id = event.dataTransfer.getData(PHOTO_ID)
      if (!id) return
      event.preventDefault()
      event.stopPropagation()
      onDrop(id)
    }
  }
}

/** 变换只作用于图片显示，滚轮缩放围绕光标，切换文件时父级用 key 重置。 */
export function PhotoViewport({ src, thumb, file, fallback, onError, onClose, onCompare }: {
  src?: string
  thumb?: string
  file: ProjectFile
  fallback: ReactNode
  onError: () => void
  onClose: () => void
  onCompare: (id: string) => void
}): JSX.Element {
  const stage = useRef<HTMLDivElement>(null)
  const image = useRef<HTMLImageElement>(null)
  const drag = useRef<{ id: number; x: number; y: number }>()
  const [view, setView] = useState(fit)
  const [loaded, setLoaded] = useState<string>()
  const [moving, setMoving] = useState(false)

  function limit(next: typeof fit): typeof fit {
    if (!stage.current || !image.current) return next
    const clamp = (offset: number, size: number, edge: number): number => {
      const bound = Math.max(0, (edge + size * next.scale) / 2 - 48)
      return Math.max(-bound, Math.min(bound, offset))
    }
    return {
      x: clamp(next.x, image.current.offsetWidth, stage.current.clientWidth),
      y: clamp(next.y, image.current.offsetHeight, stage.current.clientHeight),
      scale: next.scale
    }
  }

  useEffect(() => {
    const element = stage.current!
    const wheel = (event: WheelEvent): void => {
      event.preventDefault()
      if (!image.current?.naturalWidth) return
      const bounds = element.getBoundingClientRect()
      const x = event.clientX - bounds.left - bounds.width / 2
      const y = event.clientY - bounds.top - bounds.height / 2
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1)
      setView(old => {
        const scale = Math.min(16, Math.max(0.2, old.scale * Math.exp(-delta * 0.0015)))
        return limit({ scale, x: x - (x - old.x) * scale / old.scale, y: y - (y - old.y) * scale / old.scale })
      })
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  return (
    <div className="picker-fs-stage" ref={stage} {...compareDrop(onCompare)}
      style={{ cursor: moving ? 'grabbing' : 'grab' }}
      onPointerDown={event => {
        if (event.button !== 0 || !src || !event.isPrimary) return
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y }
        setMoving(true)
      }}
      onPointerMove={event => {
        const point = drag.current
        if (!point || point.id !== event.pointerId) return
        setView(limit({ ...view, x: event.clientX - point.x, y: event.clientY - point.y }))
      }}
      onLostPointerCapture={() => { drag.current = undefined; setMoving(false) }}
      onDoubleClick={() => view.scale === 1 && !view.x && !view.y ? onClose() : setView(fit)}>
      {src && thumb && loaded !== src && <img src={thumb} alt="" draggable={false}
        style={{ position: 'absolute', width: 'calc(100% - 156px)', height: 'calc(100% - 24px)', objectFit: 'contain', pointerEvents: 'none' }} />}
      {src ? <img onLoad={() => setLoaded(src)} className="picker-fs-img" ref={image} alt={file.name} src={src} draggable={false}
        onError={onError} style={{ transform: `translate(${view.x}px,${view.y}px) scale(${view.scale})` }} /> : fallback}
      {(view.x !== 0 || view.y !== 0 || view.scale !== 1) &&
        <button className="picker-fit" onPointerDown={e => e.stopPropagation()} onClick={() => setView(fit)}>
          {Math.round(view.scale * 100)}% · 复位
        </button>}
    </div>
  )
}
