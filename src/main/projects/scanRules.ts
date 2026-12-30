// 导入与扫描共用排除清单，避免复制无法入库的内容。
export const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.svn', '.designfm', '__macosx'])
export const SKIP_FILE_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])
