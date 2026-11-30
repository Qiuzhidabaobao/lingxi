import { ipcMain } from 'electron'
import { nanoid } from 'nanoid'
import { CH, type Label } from '@shared/types'
import { store, DEFAULT_LABELS, FINAL_LABEL_NAME } from '@/store'

/** 按 order 升序返回标注列表。 */
function sortedLabels(): Label[] {
  return [...store.data.labels].sort((a, b) => a.order - b.order)
}

/**
 * 重算所有文件的 isFinal：labelIds 中是否包含 name 为「定稿」的标注 id。
 * 供各 handler 复用。
 */
function recomputeIsFinal(): void {
  for (const f of store.data.files) {
    f.isFinal = f.labelIds.some(
      (id) => store.data.labels.find((l) => l.id === id)?.name === FINAL_LABEL_NAME
    )
  }
}

export function registerLabelsIpc(): void {
  ipcMain.handle(CH.labelList, async () => {
    try {
      return { ok: true, data: sortedLabels() }
    } catch (e) {
      return { ok: false, error: '读取标注列表失败' }
    }
  })

  ipcMain.handle(
    CH.labelCreate,
    async (_e, args: { name?: string; color?: string; description?: string }) => {
      try {
        const name = (args?.name ?? '').trim()
        if (!name) return { ok: false, error: '标注名称不能为空' }
        const dup = store.data.labels.some(
          (l) => l.name.trim().toLowerCase() === name.toLowerCase()
        )
        if (dup) return { ok: false, error: '已存在同名标注' }

        const order = store.data.labels.reduce((m, l) => Math.max(m, l.order), -1) + 1
        const label: Label = {
          id: nanoid(),
          name,
          color: args?.color || '#1677ff',
          kind: 'custom',
          description: (args?.description ?? '').trim() || undefined,
          order
        }
        store.data.labels.push(label)
        store.save()
        return { ok: true, data: label }
      } catch (e) {
        return { ok: false, error: '新增标注失败' }
      }
    }
  )

  ipcMain.handle(
    CH.labelUpdate,
    async (_e, args: { id?: string; patch?: Partial<Label> }) => {
      try {
        const id = args?.id
        const patch = args?.patch ?? {}
        const idx = store.data.labels.findIndex((l) => l.id === id)
        if (idx < 0) return { ok: false, error: '标注不存在' }

        const current = store.data.labels[idx]
        const next: Label = { ...current }

        if ('name' in patch) {
          const name = typeof patch.name === 'string' ? patch.name.trim() : ''
          if (!name) return { ok: false, error: '标注名称不能为空' }
          const dup = store.data.labels.some(
            (l) => l.id !== id && l.name.trim().toLowerCase() === name.toLowerCase()
          )
          if (dup) return { ok: false, error: '已存在同名标注' }
          next.name = name
        }
        if ('color' in patch && typeof patch.color === 'string') next.color = patch.color
        if ('description' in patch) {
          const d = typeof patch.description === 'string' ? patch.description.trim() : ''
          next.description = d || undefined
        }
        if ('order' in patch && typeof patch.order === 'number') next.order = patch.order

        store.data.labels[idx] = next
        recomputeIsFinal()
        store.save()
        return { ok: true, data: next }
      } catch (e) {
        return { ok: false, error: '保存标注失败' }
      }
    }
  )

  ipcMain.handle(CH.labelRemove, async (_e, args: { id?: string }) => {
    try {
      const id = args?.id
      const label = store.data.labels.find((l) => l.id === id)
      if (!label) return { ok: false, error: '标注不存在' }
      if (label.name === FINAL_LABEL_NAME) {
        return { ok: false, error: '「定稿」标注不可删除' }
      }

      store.data.labels = store.data.labels.filter((l) => l.id !== id)
      for (const f of store.data.files) {
        f.labelIds = f.labelIds.filter((x) => x !== id)
      }
      for (const v of store.data.versions) {
        v.labelIds = v.labelIds.filter((x) => x !== id)
      }
      recomputeIsFinal()
      store.save()
      return { ok: true, data: null }
    } catch (e) {
      return { ok: false, error: '删除标注失败' }
    }
  })

  ipcMain.handle(CH.labelResetDefaults, async () => {
    try {
      // 删除所有系统标注（保留自定义标注）
      const custom = store.data.labels.filter((l) => l.kind === 'custom')
      const newSystem: Label[] = DEFAULT_LABELS.map((d, i) => ({
        ...d,
        id: `label-${i + 1}`
      }))
      store.data.labels = [...custom, ...newSystem]

      const validIds = new Set(store.data.labels.map((l) => l.id))
      for (const f of store.data.files) {
        f.labelIds = f.labelIds.filter((id) => validIds.has(id))
      }
      for (const v of store.data.versions) {
        v.labelIds = v.labelIds.filter((id) => validIds.has(id))
      }
      recomputeIsFinal()
      store.save()
      return { ok: true, data: sortedLabels() }
    } catch (e) {
      return { ok: false, error: '恢复默认标注失败' }
    }
  })
}
