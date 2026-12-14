import { message } from 'antd'
import { api } from '@/api'

/** 只提交文件 id。主进程校验项目路径后交给系统打开，完全绕过缩略图和预览编码。 */
export function openOriginal(fileId: string): void {
  void api.files.open(fileId).then(result => {
    if (!result.ok) message.error(result.error || '打开原图失败')
  }).catch(() => message.error('打开原图失败，请检查源文件和系统默认应用'))
}
