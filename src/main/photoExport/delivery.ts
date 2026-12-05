// 2026-12-06 · 1.1.0 摄影高清交付图：原图逐字节复制并按命名模板改名，不重编码。
import { copyFileSync, statSync } from 'fs'
import { extname } from 'path'
import { reserveFilePath, safeFileExt } from './naming'

export interface DeliveryFile {
  path: string
  bytes: number
}

/**
 * 把源图逐字节复制到交付目录：<baseName>_交付<原扩展名>。
 * 不缩放、不转码、不加水印、不转 sRGB；扩展名 / EXIF / ICC 全部原样保留。
 * 同名冲突交给 reserveFilePath 追加 (1) / (2)。
 */
export function writeDeliveryCopy(
  sourcePath: string,
  deliveryDir: string,
  baseName: string,
  usedPaths: Set<string>
): DeliveryFile {
  const ext = safeFileExt(extname(sourcePath))
  const dest = reserveFilePath(deliveryDir, `${baseName}_交付${ext}`, usedPaths)
  const bytes = statSync(sourcePath).size
  copyFileSync(sourcePath, dest)
  return { path: dest, bytes }
}
