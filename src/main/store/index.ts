import { join } from 'path'
import { ensureDirSync, readJsonSync, writeJsonSync, existsSync } from 'fs-extra'
import type { Project, Category, Label, ProjectFile, FileVersion, Quotation } from '@shared/types'
import { getConfiguredDataDir } from '@/config'
import { logPerf } from '@/util/logger'

export interface DBShape {
  projects: Project[]
  categories: Category[]
  labels: Label[]
  files: ProjectFile[]
  versions: FileVersion[]
  quotations: Quotation[]
}

const EMPTY: DBShape = {
  projects: [],
  categories: [],
  labels: [],
  files: [],
  versions: [],
  quotations: []
}

export const DEFAULT_LABELS: Omit<Label, 'id'>[] = [
  { name: '草稿', color: '#8c8c8c', kind: 'system', order: 0, description: '初始草案' },
  { name: '进行中', color: '#1677ff', kind: 'system', order: 1, description: '正在制作' },
  { name: '分支稿', color: '#fa8c16', kind: 'system', order: 2, description: '分支方案' },
  { name: '待评审', color: '#722ed1', kind: 'system', order: 3, description: '等待评审' },
  { name: '定稿', color: '#52c41a', kind: 'system', order: 4, description: '最终确认稿' },
  { name: '已废弃', color: '#f5222d', kind: 'system', order: 5, description: '不再使用' }
]

/** 内置「定稿」标注的名称，用于判定 isFinal 与一键导出。 */
export const FINAL_LABEL_NAME = '定稿'

class Store {
  data: DBShape = JSON.parse(JSON.stringify(EMPTY))
  private file = ''
  private ready = false

  init(): void {
    if (this.ready) return
    const dir = this.getDataDir()
    ensureDirSync(dir)
    ensureDirSync(this.getThumbsDir())
    ensureDirSync(this.getVersionsDir())
    this.file = join(dir, 'db.json')
    if (existsSync(this.file)) {
      try {
        this.data = { ...JSON.parse(JSON.stringify(EMPTY)), ...readJsonSync(this.file) }
      } catch {
        this.data = JSON.parse(JSON.stringify(EMPTY))
      }
    }
    if (!Array.isArray(this.data.labels) || this.data.labels.length === 0) {
      this.data.labels = DEFAULT_LABELS.map((l, i) => ({ ...l, id: `label-${i + 1}` }))
      this.save()
    }
    this.ready = true
  }

  save(): void {
    if (!this.file) return
    const startedAt = Date.now()
    // 不写缩进：压缩 JSON 体积，降低序列化耗时与内存峰值
    try {
      writeJsonSync(this.file, this.data)
    } finally {
      logPerf('store.save', Date.now() - startedAt, { files: this.data.files.length })
    }
  }

  /** 切换数据目录后重新加载：丢弃内存缓存，从新目录的 db.json 重新读取。 */
  reload(): void {
    this.ready = false
    this.file = ''
    // 先清空内存数据，避免新目录没有 db.json 时旧数据被误写到新目录
    this.data = JSON.parse(JSON.stringify(EMPTY))
    this.init()
  }

  getDataDir(): string {
    return getConfiguredDataDir()
  }

  getThumbsDir(): string {
    return join(this.getDataDir(), 'thumbs')
  }

  getVersionsDir(): string {
    return join(this.getDataDir(), 'versions')
  }

  getProjectRoot(id: string): string | null {
    const p = this.data.projects.find((x) => x.id === id)
    return p ? p.rootPath : null
  }
}

export const store = new Store()

export function initStore(): void {
  store.init()
}
