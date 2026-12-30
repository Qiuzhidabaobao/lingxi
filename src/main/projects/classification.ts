import { nanoid } from 'nanoid'
import { fileTypeOf } from '@shared/fileTypes'
import { CATEGORY_MODES, type Category, type CategoryMode, type CategoryPlan, type Project, type ProjectFile } from '@shared/types'

export function isCategoryMode(value: unknown): value is CategoryMode {
  return CATEGORY_MODES.some((mode) => mode === value)
}

export function currentMode(project: Project): CategoryMode {
  return isCategoryMode(project.categoryMode) ? project.categoryMode : 'folder'
}

/** 扫描和预览共用同一个判定，分类索引每轮只建一次。 */
export function createClassifier(projectId: string, mode: CategoryMode, categories: Category[]) {
  const custom = new Set<string>()
  const roots = new Map<string, Category>()
  for (const category of categories) {
    if (category.projectId !== projectId) continue
    if (category.kind === 'custom') custom.add(category.id)
    if (category.parentId === null) roots.set(category.name, category)
  }

  return (file: ProjectFile, importCategory?: string): Category[] | null => {
    // 旧数据没有标记时，含有自定义分类就按手动处理。显式 false 区分自动命中的同名分类。
    if (file.categoryManual || (file.categoryManual === undefined && file.categoryIds.some(id => custom.has(id)))) {
      return null
    }
    if (!importCategory && mode === 'manual') return null
    const slash = file.relativePath.indexOf('/')
    const folder = slash > 0 ? file.relativePath.slice(0, slash) : ''
    const name = importCategory ?? (mode === 'type' || (mode === 'mixed' && !folder) ? fileTypeOf(file.ext).label : folder)
    if (!name) return []
    let target = roots.get(name)
    if (!target) {
      target = { id: nanoid(), projectId, name, parentId: null, order: 0, kind: 'system' }
      categories.push(target)
      roots.set(name, target)
    }
    return [target]
  }
}

/** 仅使用当前项目的内存索引。预览不改库，确认时重新计算，优先保护期间新增的手动选择。 */
export function planCategories(
  project: Project, categories: Category[], files: ProjectFile[], mode: CategoryMode, apply: boolean
): CategoryPlan {
  const plan: CategoryPlan = {
    current: currentMode(project), mode, changed: 0, created: 0, manual: 0, offline: 0, examples: []
  }
  const local = categories.filter(c => c.projectId === project.id)
  const existing = local.length
  const names = new Map(local.map(c => [c.id, c.name]))
  const classify = createClassifier(project.id, mode, local)
  for (const file of files) {
    if (file.projectId !== project.id) continue
    if (file.offline) {
      plan.offline++
      continue
    }
    const targets = classify(file)
    if (!targets) {
      if (mode !== 'manual' || file.categoryManual) plan.manual++
      continue
    }
    const ids = targets.map(c => c.id)
    const changed = file.categoryIds.length !== ids.length || file.categoryIds[0] !== ids[0]
    if (changed) {
      plan.changed++
      if (plan.examples.length < 5) {
        plan.examples.push({
          path: file.relativePath,
          before: file.categoryIds.map(id => names.get(id)).filter(Boolean).join('、') || '未分类',
          after: targets[0]?.name ?? '未分类'
        })
      }
    }
    if (apply) {
      if (changed) file.categoryIds = ids
      delete file.importCategory
      file.categoryManual = false
    }
  }
  plan.created = local.length - existing
  if (apply) {
    for (let i = existing; i < local.length; i++) categories.push(local[i])
    project.categoryMode = mode
    project.updatedAt = Date.now()
  }
  return plan
}
