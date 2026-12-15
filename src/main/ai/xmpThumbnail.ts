// Illustrator 会把作品的低分辨率预览写进 XMP：
//   <xmp:Thumbnails><rdf:Alt><rdf:li>
//     <xmpGImg:width>256</xmpGImg:width> … <xmpGImg:image>/9j/4AAQ…</xmpGImg:image>
// 这段 base64 JPEG 是「真实画面」，与 PDF 页面无关：即使 .ai 保存时没勾选
// 「创建 PDF 兼容文件」、PDF 第 1 页只是占位样板文字，这里仍然是作品预览。
// 解出来只是 base64 解码，不依赖 Ghostscript，是占位页最稳的兜底。
// =====================================================================

/** XMP 缩略图上限：正常 256px JPEG 只有几十 KB，超过 4MB 视为异常数据。 */
const MAX_XMP_THUMB_BYTES = 4 * 1024 * 1024
/** 解析 XMP 时最多扫描的字符数（XMP 通常 < 200KB，防止畸形文件拖慢主进程）。 */
const MAX_XMP_SCAN_CHARS = 4 * 1024 * 1024

interface XmpThumbnail {
  dataUrl: string
  width: number
  height: number
  format: string
}

/** 解 XMP 里的 XML 实体（base64 里的换行主要写成 &#xA;）。 */
function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, hex: string) => {
      const code = parseInt(hex, 16)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d{1,7});/g, (_, dec: string) => {
      const code = Number(dec)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** 按文件头识别图片格式：XMP 缩略图按规范是 JPEG，个别工具会写 PNG。 */
function sniffImageMime(buf: Buffer): string | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 8 && buf.subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n') return 'image/png'
  return null
}

/** 从 XMP 的 <xmp:Thumbnails> 里取出面积最大的那张缩略图；没有则返回 null。 */
export function extractXmpThumbnail(bytes: Buffer): XmpThumbnail | null {
  try {
    // 只在缓冲区里定位 XMP 起点再转字符串：超大 .ai（上限 128MB）绝不整体 toString，
    // 否则每次取缩略图都会多占一份等长内存。
    const packetAt = bytes.indexOf('<?xpacket')
    if (packetAt < 0) return null
    const region = bytes.subarray(
      packetAt,
      Math.min(bytes.length, packetAt + MAX_XMP_SCAN_CHARS)
    )
    const raw = region.toString('latin1')
    let end = raw.indexOf('</x:xmpmeta>')
    if (end >= 0) {
      end += '</x:xmpmeta>'.length
    } else {
      const packetEnd = raw.indexOf('<?xpacket end', 10)
      end = packetEnd >= 0 ? packetEnd : raw.length
    }
    const xmp = raw.slice(0, end)

    // 只在 <xmp:Thumbnails> 块里找，避免命中正文其它位置的 base64 数据
    const block = /<xmp:Thumbnails\b[\s\S]*?<\/xmp:Thumbnails>/i.exec(xmp)?.[0]
    if (!block) return null

    let best: XmpThumbnail | null = null
    let bestArea = 0
    // 每个 rdf:li 是一张缩略图（可能有多尺寸），取面积最大的
    for (const li of block.split(/<rdf:li\b/i).slice(1)) {
      const imageM = /<(?:[A-Za-z0-9_]+:)?image>([\s\S]*?)<\/(?:[A-Za-z0-9_]+:)?image>/i.exec(li)
      if (!imageM) continue
      const base64 = decodeXmlEntities(imageM[1]).replace(/\s+/g, '')
      if (!base64 || base64.length > MAX_XMP_THUMB_BYTES * 2 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
        continue
      }
      const buf = Buffer.from(base64, 'base64')
      if (buf.length === 0 || buf.length > MAX_XMP_THUMB_BYTES) continue
      const mime = sniffImageMime(buf)
      if (!mime) continue
      const width = Number(/<([A-Za-z0-9_]+:)?width>(\d+)</i.exec(li)?.[2] ?? 0)
      const height = Number(/<([A-Za-z0-9_]+:)?height>(\d+)</i.exec(li)?.[2] ?? 0)
      const area = width > 0 && height > 0 ? width * height : buf.length
      if (area <= bestArea) continue
      bestArea = area
      best = {
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        width: width > 0 ? width : 0,
        height: height > 0 ? height : 0,
        format: mime === 'image/png' ? 'PNG' : 'JPEG'
      }
    }
    return best
  } catch {
    return null
  }
}
