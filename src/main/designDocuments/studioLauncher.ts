import { isAbsolute, join } from 'node:path'
import { isUnlinkedPath } from '@/util/security'

// 只检查主进程确定的安装位置，不从项目目录、文件参数或 PATH 查找程序。
export function findStudioExecutable(portable: string, localAppData?: string): string | undefined {
  const folders = [portable]
  if (localAppData && isAbsolute(localAppData)) {
    folders.unshift(join(localAppData, 'Programs', 'LingxiStudio'))
  }
  for (const folder of folders) {
    const exe = join(folder, 'LingxiStudio.exe')
    if (isUnlinkedPath(exe, 'file') && isUnlinkedPath(join(folder, 'runtime', 'StudioView.exe'), 'file')) {
      return exe
    }
  }
}
