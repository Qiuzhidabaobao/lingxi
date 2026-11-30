import { join } from 'path'

/** 项目源文件目录内的元数据目录（属性条存档存放于此）。 */
export function projectMetaDir(rootPath: string): string {
  return join(rootPath, '.designfm')
}

/** 项目属性条存档文件绝对路径。 */
export function projectPropertiesPath(rootPath: string): string {
  return join(projectMetaDir(rootPath), 'project.properties.json')
}

/** 将绝对路径转成正斜杠风格，便于跨平台展示与存储。 */
export function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}
