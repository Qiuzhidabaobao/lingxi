// 2026-12-01 · 0.28.2 校验主窗口 IPC 并在迁移期间暂停业务请求。
import { handleIpc } from '@/util/ipc'
// 汇总文件夹（虚拟文件夹）的 IPC 实现。
// 只维护 store.data.groups 里的文件 id 列表，绝不移动 / 复制磁盘上的源文件；
// 文件被删除后，列表接口会在返回前把失效 id 清洗掉（只读，不因此写盘）。
import { nanoid } from 'nanoid'
import { CH, type FileGroup } from '@shared/types'
import { store } from '@/store'

/** 文件夹名称最大长度（与渲染端 Input maxLength 保持一致）。 */
const MAX_GROUP_NAME_LENGTH = 60

function fail(error: string): { ok: false; error: string } {
  return { ok: false, error }
}

/** 归一化名称：去首尾空白。 */
function normalizeName(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : ''
}

/** 名称校验：返回中文错误文案，通过时返回 null。 */
function validateName(name: string): string | null {
  if (!name) return '文件夹名称不能为空'
  if (name.length > MAX_GROUP_NAME_LENGTH) {
    return `文件夹名称不能超过 ${MAX_GROUP_NAME_LENGTH} 字`
  }
  return null
}

/** 同项目内是否已有同名文件夹（忽略大小写；excludeId 用于改名时排除自身）。 */
function hasSameName(projectId: string, name: string, excludeId?: string): boolean {
  const target = name.trim().toLowerCase()
  return store.data.groups.some(
    (g) =>
      g.projectId === projectId &&
      g.id !== excludeId &&
      g.name.trim().toLowerCase() === target
  )
}

/** 该项目当前真实存在的文件 id 集合。 */
function validFileIdsOf(projectId: string): Set<string> {
  return new Set(
    store.data.files.filter((f) => f.projectId === projectId).map((f) => f.id)
  )
}

/**
 * 清洗 fileIds：只保留该项目真实存在的文件 id，按首次出现顺序去重。
 * 已删除文件的 id 会被丢弃，避免 UI 上出现打不开的幽灵文件。
 */
function sanitizeFileIds(
  projectId: string,
  raw: unknown,
  valid: Set<string> = validFileIdsOf(projectId)
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  if (!Array.isArray(raw)) return out
  for (const item of raw) {
    if (typeof item !== 'string' || seen.has(item) || !valid.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function findGroup(id: unknown): FileGroup | undefined {
  if (typeof id !== 'string' || !id) return undefined
  return store.data.groups.find((g) => g.id === id)
}

export function registerGroupsIpc(): void {
  // 列表：按项目过滤；返回前清洗 fileIds（只读，不写盘）；按 updatedAt 倒序。
  handleIpc(CH.groupList, async (_e, args: { projectId?: string }) => {
    try {
      const projectId = args?.projectId
      if (!projectId) return fail('缺少项目参数')
      const valid = validFileIdsOf(projectId)
      const list = store.data.groups
        .filter((g) => g.projectId === projectId)
        .map((g) => ({ ...g, fileIds: sanitizeFileIds(projectId, g.fileIds, valid) }))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      return { ok: true, data: list }
    } catch {
      return fail('读取汇总文件夹失败')
    }
  })

  // 新建：名称必填 / 同项目不重名；fileIds 清洗 + 去重；note 可选。
  handleIpc(
    CH.groupCreate,
    async (
      _e,
      args: { projectId?: string; name?: string; note?: string; fileIds?: string[] }
    ) => {
      try {
        const projectId = typeof args?.projectId === 'string' ? args.projectId : ''
        if (!projectId) return fail('缺少项目参数')
        // 项目可能已被删除：拒绝创建孤儿文件夹
        if (!store.data.projects.some((p) => p.id === projectId)) return fail('项目不存在')
        const name = normalizeName(args?.name)
        const nameError = validateName(name)
        if (nameError) return fail(nameError)
        if (hasSameName(projectId, name)) return fail('同名文件夹已存在')

        const now = Date.now()
        const note = normalizeName(args?.note)
        const group: FileGroup = {
          id: nanoid(),
          projectId,
          name,
          note: note || undefined,
          fileIds: sanitizeFileIds(projectId, args?.fileIds),
          createdAt: now,
          updatedAt: now
        }
        store.data.groups.push(group)
        store.save()
        return { ok: true, data: group }
      } catch {
        return fail('新建文件夹失败')
      }
    }
  )

  // 修改：支持 name（空 / 重名校验，重名时排除自身）与 note。
  handleIpc(
    CH.groupUpdate,
    async (_e, args: { id?: string; patch?: { name?: string; note?: string } }) => {
      try {
        const idx = store.data.groups.findIndex((g) => g.id === args?.id)
        if (idx < 0) return fail('文件夹不存在')

        const current = store.data.groups[idx]
        const patch = args?.patch ?? {}
        const next: FileGroup = { ...current }
        let touched = false

        if ('name' in patch) {
          const name = normalizeName(patch.name)
          const nameError = validateName(name)
          if (nameError) return fail(nameError)
          if (hasSameName(current.projectId, name, current.id)) {
            return fail('同名文件夹已存在')
          }
          next.name = name
          touched = true
        }
        if ('note' in patch) {
          next.note = normalizeName(patch.note) || undefined
          touched = true
        }
        if (!touched) return { ok: true, data: current }

        next.updatedAt = Date.now()
        store.data.groups[idx] = next
        store.save()
        return { ok: true, data: next }
      } catch {
        return fail('保存文件夹失败')
      }
    }
  )

  // 删除：只删文件夹本身，不动文件记录与磁盘文件。
  handleIpc(CH.groupRemove, async (_e, args: { id?: string }) => {
    try {
      const id = args?.id
      if (!findGroup(id)) return fail('文件夹不存在')
      store.data.groups = store.data.groups.filter((g) => g.id !== id)
      store.save()
      return { ok: true, data: null }
    } catch {
      return fail('删除文件夹失败')
    }
  })

  // 整体替换：清洗 + 去重后覆盖 fileIds。
  handleIpc(
    CH.groupSetFiles,
    async (_e, args: { id?: string; fileIds?: string[] }) => {
      try {
        const group = findGroup(args?.id)
        if (!group) return fail('文件夹不存在')
        group.fileIds = sanitizeFileIds(group.projectId, args?.fileIds)
        group.updatedAt = Date.now()
        store.save()
        return { ok: true, data: group }
      } catch {
        return fail('保存文件夹文件失败')
      }
    }
  )

  // 追加：保持原有顺序，新文件按传入顺序追加，已存在的 id 不重复添加。
  handleIpc(
    CH.groupAddFiles,
    async (_e, args: { id?: string; fileIds?: string[] }) => {
      try {
        const group = findGroup(args?.id)
        if (!group) return fail('文件夹不存在')

        const incoming = sanitizeFileIds(group.projectId, args?.fileIds)
        const existing = new Set(group.fileIds)
        const appended = incoming.filter((id) => !existing.has(id))
        if (appended.length > 0) {
          group.fileIds = [...group.fileIds, ...appended]
          group.updatedAt = Date.now()
          store.save()
        }
        return { ok: true, data: group }
      } catch {
        return fail('汇总文件失败')
      }
    }
  )

  // 移出单个文件（文件不在文件夹里时视为成功，保持幂等）。
  handleIpc(
    CH.groupRemoveFile,
    async (_e, args: { id?: string; fileId?: string }) => {
      try {
        const group = findGroup(args?.id)
        if (!group) return fail('文件夹不存在')
        const fileId = args?.fileId
        if (typeof fileId !== 'string' || !fileId) return fail('缺少文件参数')

        if (group.fileIds.includes(fileId)) {
          group.fileIds = group.fileIds.filter((id) => id !== fileId)
          group.updatedAt = Date.now()
          store.save()
        }
        return { ok: true, data: group }
      } catch {
        return fail('移出文件失败')
      }
    }
  )
}
