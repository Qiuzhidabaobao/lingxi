// 2026-12-07 · 1.2.0 unzipper 0.12 的最小类型声明：只覆盖项目包导入用到的 Open 目录 API。
declare module 'unzipper' {
  import type { Readable } from 'node:stream'

  /** zip 内的单个条目。 */
  export interface UnzipFile {
    /** 条目路径（zip 原始写法，通常为正斜杠）。 */
    path: string
    /** Directory 表示目录条目，其余按文件处理。 */
    type: 'Directory' | 'File'
    /** 解压后大小（字节）。 */
    uncompressedSize: number
    /** 压缩后大小（字节）。 */
    compressedSize: number
    /** 外部属性：高 16 位为 Unix mode，用于识别符号链接。 */
    externalFileAttributes: number
    /** 读取条目内容流。 */
    stream(password?: string): Readable
    /** 一次性读取整个条目。 */
    buffer(password?: string): Promise<Buffer>
    /** 不消费内容时排空条目，避免后续条目阻塞。 */
    autodrain(): Readable & { promise?: () => Promise<void> }
  }

  /** 中央目录解析结果。 */
  export interface UnzipDirectory {
    files: UnzipFile[]
  }

  /** 打开本地 zip 文件。 */
  export const Open: {
    custom(source: { size(): Promise<number>; stream(start: number, length?: number): Readable }): Promise<UnzipDirectory>
  }
}
