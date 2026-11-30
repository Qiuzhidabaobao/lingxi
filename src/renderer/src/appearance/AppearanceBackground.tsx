import { useAppearanceStore } from './store'

/** 只接受图片 dataURL，避免被篡改的 localStorage 注入任意 CSS / 远程 URL。 */
const SAFE_BG_IMAGE = /^data:image\/(png|jpe?g|webp|gif);base64,/i

/**
 * 固定全屏背景层：渲染在布局下方（z-index: 0），不拦截鼠标事件。
 * - 有背景图时铺一层 background-size: cover 的图片，透明度取 bgImageOpacity；
 * - 若 overlay === 'color'，再叠一层颜色，其不透明度为 1 - bgImageOpacity。
 */
export default function AppearanceBackground(): JSX.Element | null {
  const { bgImage, bgImageOpacity, overlay, overlayColor } = useAppearanceStore()

  if (!bgImage || !SAFE_BG_IMAGE.test(bgImage)) return null

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 0,
        pointerEvents: 'none'
      }}
    >
      <div
        style={{
          position: 'absolute',
          inset: 0,
          backgroundImage: `url("${bgImage}")`,
          backgroundSize: 'cover',
          backgroundPosition: 'center',
          backgroundRepeat: 'no-repeat',
          opacity: bgImageOpacity
        }}
      />
      {overlay === 'color' && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            background: overlayColor,
            opacity: 1 - bgImageOpacity
          }}
        />
      )}
    </div>
  )
}
