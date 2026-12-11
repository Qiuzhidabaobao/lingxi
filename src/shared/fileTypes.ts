import { DESIGN_DOCUMENT_EXTENSIONS } from './designDocuments'

// 文件类型（按扩展名划分，仅用于文件库的筛选 / 分组展示）。
// 注意：这个维度不写入项目分类，分类仍然由用户手动维护；文件类型只做“文件分离”。
export interface FileTypeGroup {
  /** 稳定 key，用于筛选 / 折叠状态。 */
  key: string
  label: string
  /** 小写扩展名，含点。 */
  exts: readonly string[]
}

const OTHER_FILE_TYPE: FileTypeGroup = {
  key: 'other',
  label: '其他',
  exts: []
}

export const FILE_TYPE_GROUPS: readonly FileTypeGroup[] = [
  {
    key: 'ai',
    label: 'AI文件',
    exts: ['.ai', '.eps', '.ps']
  },
  {
    key: 'psd',
    label: 'PSD文件',
    exts: ['.psd', '.psb']
  },
  {
    // RAW 原片单独成组：photo:analyze 只对 image / raw 做 EXIF / 质量分析，
    // RAW 不解析 pHash 与质量分，并在扫描时标记为原片保护。
    key: 'raw',
    label: 'RAW 原片',
    exts: [
      '.cr2',
      '.cr3',
      '.nef',
      '.arw',
      '.dng',
      '.raf',
      '.rw2',
      '.orf',
      '.srw',
      '.pef',
      '.x3f',
      '.raw'
    ]
  },
  {
    key: 'image',
    label: '图片文件',
    exts: [
      '.png',
      '.jpg',
      '.jpeg',
      '.gif',
      '.webp',
      '.bmp',
      '.ico',
      '.svg',
      '.tif',
      '.tiff',
      '.heic',
      '.avif'
    ]
  },
  {
    key: 'doc',
    label: '文档',
    exts: ['.doc', '.docx', '.rtf', '.txt', '.md', '.wps', '.odt']
  },
  {
    key: 'pdf',
    label: 'PDF文件',
    exts: ['.pdf']
  },
  {
    key: 'ppt',
    label: 'PPT文件',
    exts: ['.ppt', '.pptx', '.key']
  },
  {
    key: 'excel',
    label: '表格',
    exts: ['.xls', '.xlsx', '.csv', '.et', '.ods']
  },
  {
    key: 'archive',
    label: '压缩包',
    exts: ['.zip', '.rar', '.7z', '.tar', '.gz', '.tgz']
  },
  {
    key: 'design',
    label: '设计工程',
    exts: [...Object.values(DESIGN_DOCUMENT_EXTENSIONS), '.indd', '.idml', '.cdr', '.sketch', '.fig', '.xd']
  },
  {
    key: 'font',
    label: '字体',
    exts: ['.ttf', '.otf', '.woff', '.woff2', '.eot']
  },
  {
    key: 'audio',
    label: '音频',
    exts: ['.mp3', '.wav', '.flac', '.aac', '.ogg', '.m4a']
  },
  {
    key: 'video',
    label: '视频',
    exts: ['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v']
  },
  OTHER_FILE_TYPE
]

const EXT_TO_GROUP = new Map<string, FileTypeGroup>()
for (const group of FILE_TYPE_GROUPS) {
  for (const ext of group.exts) EXT_TO_GROUP.set(ext, group)
}

/** 归一化扩展名：去空白、转小写、补前导点。 */
export function normalizeFileExt(ext: string): string {
  const raw = (ext || '').trim().toLowerCase()
  if (!raw) return ''
  return raw.startsWith('.') ? raw : `.${raw}`
}

/** 按扩展名取文件类型分组；未知扩展名归入「其他」。 */
export function fileTypeOf(ext: string): FileTypeGroup {
  return EXT_TO_GROUP.get(normalizeFileExt(ext)) ?? OTHER_FILE_TYPE
}
