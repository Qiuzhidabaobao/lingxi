import { fileTypeOf } from './fileTypes'
import type { ProjectFile, PickProjectConfig, PhotoExportScope, ExportOptions, FileGroup } from './types'

export function projectHome(industry: unknown): 'photo' | 'files' {
  return industry === 'photo' ? 'photo' : 'files'
}

// 按列表顺序取交集，不能把筛选外的勾选传给批量操作。
export function visibleSelection(rows: readonly { id: string }[], checked: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>()
  if (checked.size) for (const row of rows) if (checked.has(row.id)) ids.add(row.id)
  return ids
}

// 只冻结顺序和范围，打标后仍从最新数据读取照片和状态。
export function inReviewOrder<T extends { id: string }>(rows: T[], scope?: readonly string[]): T[] {
  if (!scope) return rows
  const byId = new Map(rows.map(row => [row.id, row]))
  const result: T[] = []
  for (const id of scope) {
    const row = byId.get(id)
    if (row) result.push(row)
  }
  return result
}

export function photoRevision(f:Pick<ProjectFile,'size'|'mtime'>){return f.size+'@'+f.mtime}
export function withFinishes(rows:ProjectFile[],all:ProjectFile[]){
  const by=new Map(all.map(f=>[f.id,f]))
  return rows.map(row=>{
    const raw=row.companionFileId&&by.get(row.companionFileId)
    const record=(raw&&raw.retouch)||row.retouch
    if(!record)return row
    const src=by.get(record.source),work=by.get(record.work),out=record.output&&by.get(record.output)
    const valid=src&&work&&(src.id===row.id||src.id===row.companionFileId)&&work.relativePath===src.relativePath+'.lxpx'&&!src.offline&&!work.offline&&src.projectId===row.projectId&&work.projectId===row.projectId&&
      record.revision===photoRevision(src)+'/'+photoRevision(work)
    const finished=valid&&out&&!out.offline&&out.projectId===row.projectId&&out.generatedPhoto&&out.relativePath.startsWith(work!.relativePath+'.')&&record.published===photoRevision(out)?out.id:undefined
    return {...row,retouch:record,finishId:finished,finishStage:!valid?'需复核':record.stage|| (finished?'已出片':'已存工程')}
  })
}

export function effectiveStatus(file: ProjectFile) {
  return file.picks?.effective?.status ?? file.picks?.local?.status ?? 'unmarked'
}

export function canRetouch(ext: string): boolean {
  return fileTypeOf(ext).key === 'raw' || /^\.(jpe?g|jfif|png|bmp|webp|avif|gif|tiff?)$/i.test(ext)
}

export function retouchOrder(rows: readonly ProjectFile[]): string[] {
  return rows.filter(f => !f.offline && effectiveStatus(f) === 'selected' && canRetouch(f.ext)).map(f => f.id)
}

export function hasPickDifference(file: ProjectFile): boolean {
  return (file.picks?.local?.status ?? 'unmarked') !== effectiveStatus(file)
}

// 套系计费和选片台都按整个项目的终选统计，包含张数为 0 时也按同一约定计算。
export function photoQuota(files: ProjectFile[], config: PickProjectConfig) {
  const selected = files.reduce((sum, file) => sum + Number(effectiveStatus(file) === 'selected'), 0)
  const included = config.includedCount ?? 0
  const extraPrice = config.extraPrice ?? 0
  const extra = Math.max(0, selected - included)
  const amount = extra && extraPrice > 0 ? extra * Math.round(extraPrice * 100) / 100 : null
  return { selected, included, extraPrice, extra, amount }
}

export function photoDeliveryRows(files: ProjectFile[], scope: PhotoExportScope,
  sessionId: string | undefined, finalIds: ReadonlySet<string>): ProjectFile[] {
  return files.filter(file => {
    if (scope === 'session') return Boolean(sessionId) && file.sessionId === sessionId
    if (scope === 'selected' || scope === 'backup') return effectiveStatus(file) === scope
    if (scope === 'final') return file.isFinal || file.labelIds.some(id => finalIds.has(id))
    return scope === 'all'
  })
}

export function brandDeliveryRows(files: ProjectFile[], groups: FileGroup[],
  options: Pick<ExportOptions, 'scope' | 'fileIds' | 'groupId' | 'labelId'>): ProjectFile[] {
  switch (options.scope) {
    case 'selected': return inReviewOrder(files, [...new Set(options.fileIds)])
    case 'group': return inReviewOrder(files, [...new Set(groups.find(g => g.id === options.groupId)?.fileIds)])
    case 'label': return files.filter(file => !!options.labelId && file.labelIds.includes(options.labelId))
    case 'all': return files
    default: return files.filter(file => file.isFinal)
  }
}

// 比较索引中的交付对象，防止用户确认后另一次扫描或打标改变清单。
export function deliveryKey(file: ProjectFile, approved = false): string {
  const version = approved ? file.approvedVersion : undefined
  return JSON.stringify([file.id, file.relativePath, approved
    ? ['approved', version?.versionId, version?.sha256]
    : ['source', file.size, file.mtime, !!file.offline]])
}

export function photoDeliveryKey(file:ProjectFile,finishedOnly=false){
  return finishedOnly?JSON.stringify([deliveryKey(file),file.finishId,file.retouch?.revision,file.retouch?.published,file.finishStage]):deliveryKey(file)
}

export function verifyDelivery(expected: unknown, actual: string[], ordered = true): void {
  if (expected === undefined) return // 兼容不传清单的旧客户端
  if (Array.isArray(expected) && expected.length === actual.length && expected.every(key => typeof key === 'string')) {
    const keys = ordered ? expected : [...expected].sort()
    const rows = ordered ? actual : [...actual].sort()
    if (keys.every((key, index) => key === rows[index])) return
  }
  throw new Error('交付清单或版本已变化，请刷新后重新核对')
}
