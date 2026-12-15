import { stat, readFile } from 'fs/promises'
import { handleIpc } from '@/util/ipc'
import { CH, type ProjectFile } from '@shared/types'
import { isAiPlaceholderCheck, type AiPreviewCheck } from '@shared/aiPlaceholder'
import { store } from '@/store'
import { isValidFileId, regularImagePath } from '@/util/security'
import { runMedia } from '@/media/process'
import { writePhotoThumb, renderPhoto } from '@/photo/thumbs'
import { removeThumbCache } from '@/files/thumbnails'

const MAX_READ_BYTES = 128 * 1024 * 1024
const MAX_THUMB_BYTES = 20 * 1024 * 1024

async function normalizeThumb(dataUrl: string) {
  const { png, width, height } = await renderPhoto({ source: dataUrl, thumbnail: true, metrics: false })
  if (!png || !width || !height) throw new Error('缩略图解码失败')
  const base64 = Buffer.from(png.buffer, png.byteOffset, png.length).toString('base64')
  return { dataUrl: 'data:image/png;base64,' + base64, width, height, format: 'PNG' }
}

/** 按文件 id 异步校验项目边界和文件类型。 */
async function findFile(id: string): Promise<{ file: ProjectFile | null; absolutePath: string; error?: string }> {
  const file = store.data.files.find((f) => f.id === id) ?? null
  if (!file) return { file: null, absolutePath: '', error: '未找到该文件' }
  const root = store.getProjectRoot(file.projectId)
  if (!root) return { file: null, absolutePath: '', error: '未找到所属项目' }
  const absolutePath = await regularImagePath(root, file.relativePath)
  if (!absolutePath) return { file: null, absolutePath: '', error: '文件路径不在项目目录内' }
  return { file, absolutePath }
}

export function registerAiIpc(): void {
  // 解析 AI 文件元数据 / 链接资源 / 字体
  handleIpc(CH.aiParse, async (_e, args: { id: string }) => {
    try {
      const r = await findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const data = await runMedia('document', r.absolutePath, store.getProjectRoot(r.file.projectId)!)
      // 解析成功后把色彩模式回写到文件记录：文件列表 / 卡片不用再解析一次就能显示 CMYK / RGB。
      if (data.colorMode && r.file.colorMode !== data.colorMode) {
        r.file.colorMode = data.colorMode
        store.save('cache')
      }
      return { ok: true, data }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  // 读取文件原始字节（供渲染进程预览）
  handleIpc(CH.aiReadBytes, async (_e, args: { id: string }) => {
    try {
      const r = await findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      if ((await stat(r.absolutePath)).size > MAX_READ_BYTES) {
        return { ok: false, error: '文件超过 128MB，暂不支持在线预览，请使用「打开文件位置」' }
      }
      const buffer = await readFile(r.absolutePath)
      return { ok: true, data: { bytes: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.length), ext: r.file.ext } }
    } catch (err) {
      return { ok: false, error: '读取文件字节失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // 保存缩略图（dataUrl → png 文件）
  handleIpc(CH.aiSaveThumbnail, async (_e, args: { id: string; dataUrl: string }) => {
    try {
      const r = await findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      // 文件 id 直接参与缩略图文件名：先过白名单，避免 db 被篡改后写到数据目录外
      if (!isValidFileId(r.file.id)) return { ok: false, error: '文件 id 不合法' }
      const m = /^data:[^;]*;base64,([\s\S]*)$/.exec(args.dataUrl)
      if (!m) return { ok: false, error: '缩略图数据格式不正确' }
      const buf = Buffer.from(m[1], 'base64')
      // 解码后的体积同样要限制：超大 dataUrl 可能是坏数据 / 恶意输入
      if (buf.length > MAX_THUMB_BYTES) {
        return { ok: false, error: '缩略图数据超过 20MB，已拒绝保存' }
      }
      const file = r.file
      const mtime = file.mtime
      const thumbnailPath = await writePhotoThumb(file.id, buf, undefined, () => file.mtime === mtime)
      if (file.thumbnailMtime !== mtime || file.thumbnailPath !== thumbnailPath) {
        file.thumbnailMtime = mtime
        file.thumbnailPath = thumbnailPath
        store.save('cache')
      }
      return { ok: true, data: { thumbnailPath } }
    } catch (err) {
      return { ok: false, error: '保存缩略图失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // XMP 内嵌缩略图：占位页（未创建 PDF 兼容文件）与 pdfjs 渲染失败时的兜底。
  // 纯 JS base64 解码，不依赖 Ghostscript；没有缩略图时返回明确错误，由界面显示文件类型图标。
  handleIpc(CH.aiXmpThumbnail, async (_e, args: { id: string }) => {
    try {
      const r = await findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      if ((await stat(r.absolutePath)).size > MAX_READ_BYTES) {
        return { ok: false, error: '文件超过 128MB，暂不支持预览，请使用「打开文件位置」' }
      }
      const thumb = await runMedia('xmp', r.absolutePath)
      if (!thumb) return { ok: false, error: '该文件没有内嵌 XMP 缩略图' }
      return { ok: true, data: await normalizeThumb(thumb.dataUrl) }
    } catch (err) {
      return { ok: false, error: '读取内嵌缩略图失败：' + (err instanceof Error ? err.message : String(err)) }
    }
  })

  // 落盘 .ai 第一页的判定结果。判定为占位页时顺带删掉旧版本生成的「假页面」缩略图：
  // 渲染端对 .ai 是「磁盘缩略图只有确认过才可信」，这里把不可信的缓存清掉，
  // 下次滚动直接走兜底，不会再显示占位页。
  handleIpc(
    CH.aiSetPreviewCheck,
    async (_e, args: { id: string; check: AiPreviewCheck; mtime?: number }) => {
      try {
        const r = await findFile(args.id)
        if (!r.file) return { ok: false, error: r.error }
        const check = args.check
        if (check !== 'ok' && check !== 'aiNoPdfCompat' && check !== 'aiNoPdfCompatXmp') {
          return { ok: false, error: '判定结果不合法' }
        }
        const stamp = Number.isFinite(args.mtime) ? Number(args.mtime) : 0
        const changed = r.file.aiPreviewCheck !== check || r.file.aiPreviewCheckMtime !== stamp ||
          (check === 'aiNoPdfCompat' && r.file.thumbnailPath !== undefined)
        r.file.aiPreviewCheck = check
        r.file.aiPreviewCheckMtime = stamp
        if (check === 'aiNoPdfCompat' && isValidFileId(r.file.id)) {
          // 删掉旧版本可能生成的占位页缩略图（含报价单用的 thumbs/<id>@<size>.png 小图），
          // 否则「磁盘优先」会一直命中这张假页面。
          await removeThumbCache([r.file.id])
          r.file.thumbnailPath = undefined
        }
        if (changed) store.save('cache')
        return { ok: true, data: null }
      } catch (err) {
        return { ok: false, error: '保存预览判定失败：' + (err instanceof Error ? err.message : String(err)) }
      }
    }
  )

  // PS / AI 预览，按「纯 JS 方案优先」排列：
  // 1) DOS-EPS 二进制封装（magic C5 D0 D3 C6）：先解内嵌 TIFF 预览，再找 PS 段里的
  //    %%BeginPreview。AI / PS 源稿只用内嵌预览，其他 EPS 与 PDF 继续原有回退流程。
  handleIpc(CH.aiPreviewPs, async (_e, args: { id: string }) => {
    try {
      const r = await findFile(args.id)
      if (!r.file) return { ok: false, error: r.error }
      const placeholder = r.file.ext.toLowerCase() === '.ai' && isAiPlaceholderCheck(r.file.aiPreviewCheck)
      const result = await runMedia('designPreview', r.absolutePath, placeholder)
      if (!result.ok || !result.data) return result
      return { ok: true, data: await normalizeThumb(result.data.dataUrl) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })
}
