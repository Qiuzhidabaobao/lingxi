import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { isAbsolute, join } from 'node:path'
import { isUnlinkedPath } from '@/util/security'

// Read HKCU on each launch so changing the install folder does not require a restart.
export async function registeredStudioFolder(): Promise<string | undefined> {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const query = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Microsoft.Win32.Registry]::GetValue('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LingxiStudio','InstallLocation','')"
  try {
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', query],
      { windowsHide: true, timeout: 4000, encoding: 'utf8' })
    return stdout.trim() || undefined
  } catch {
    return undefined
  }
}

// 只检查主进程确定的安装位置，不从项目目录、文件参数或 PATH 查找程序。
export function findStudioExecutable(portable: string, localAppData?: string, registered?: string): string | undefined {
  const folders = [portable]
  if (localAppData && isAbsolute(localAppData)) {
    folders.unshift(join(localAppData, 'Programs', 'LingxiStudio'))
  }
  if (registered && /^[a-z]:[\\/]/i.test(registered) && !/[\r\n\0]/.test(registered)) {
    folders.unshift(registered)
  }
  for (const folder of folders) {
    const exe = join(folder, 'LingxiStudio.exe')
    if (isUnlinkedPath(exe, 'file') && isUnlinkedPath(join(folder, 'runtime', 'StudioView.exe'), 'file')) {
      return exe
    }
  }
}
