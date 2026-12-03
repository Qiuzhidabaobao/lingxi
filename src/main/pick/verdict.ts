// 2026-12-03 · 1.0.0 选片包导入对账与裁决规则（纯函数，无 I/O）。
// 三方合并语义：base = 导出时写进 manifest 的本地标记，ours = 当前本地标记，
// theirs = 客户回传结果。所有「谁改了」的判断都收敛到这里，便于单测与复查。
import type {
  PickDiffItem,
  PickDiffKind,
  PickEntry,
  PickStatus,
  PickVerdict,
  PickVerdictStrategy
} from '@shared/types'

/** 状态优先级：take-high / 冲突取高 时用（selected > backup > unmarked > rejected）。 */
export const STATUS_RANK: Record<PickStatus, number> = {
  selected: 3,
  backup: 2,
  unmarked: 1,
  rejected: 0
}

/** 冲突的最终处理方式：采用客户 / 保留本地 / 取高 / 清空终选 / 未裁决。 */
export type ConflictResolution = 'client' | 'local' | 'high' | 'reset' | 'unresolved'

/** 单张照片的对账输入。 */
export interface DiffContext {
  fileId: string
  name: string
  /** 照片是否还存在于项目里。 */
  hasFile: boolean
  /** manifest 里是否有这张照片。 */
  hasManifest: boolean
  /** 客户结果里是否有这张照片。 */
  hasSelection: boolean
  base: PickStatus
  ours: PickStatus
  theirs: PickStatus
  localNote?: string
  clientNote?: string
  localEntry?: PickEntry
  clientEntry?: PickEntry
  /** manifest 摘要与当前原图不一致。 */
  digestMismatch: boolean
  /** manifest 带了协议格式摘要、真的做了校验。 */
  digestChecked: boolean
  /** 追加说明（如备注被截断）。 */
  extraMessage?: string
}

/** 三方比较：只比较状态，返回协议里的差异类型。 */
export function compareTracks(base: PickStatus, ours: PickStatus, theirs: PickStatus): PickDiffKind {
  // 本地与客户完全一致：无需裁决（含双方都未标）
  if (ours === theirs) return 'same'
  const oursChanged = ours !== base
  // 本地没动过，客户给了新结果 → 自动采用客户
  if (!oursChanged) return 'auto-client'
  // 本地改过，客户没标 → 只保留本地
  if (theirs === 'unmarked') return 'local-only'
  // 双方都改且不一致
  return 'conflict'
}

/** 汇总一张照片的差异类型（缺文件 / 缺照片 / 摘要不符优先于三方比较）。 */
export function diffKindFor(ctx: DiffContext): PickDiffKind {
  if (!ctx.hasFile) return 'missing-file'
  if (!ctx.hasManifest) return 'missing-in-manifest'
  if (!ctx.hasSelection) return 'missing-in-result'
  if (ctx.digestMismatch) return 'digest-mismatch'
  return compareTracks(ctx.base, ctx.ours, ctx.theirs)
}

/** 差异类型 → 面向用户的一句话说明。 */
export function diffMessage(kind: PickDiffKind): string {
  switch (kind) {
    case 'auto-client':
      return '本地尚未调整，将采用客户选择'
    case 'same':
      return '本地与客户选择一致'
    case 'conflict':
      return '本地与客户选择不一致，需要裁决'
    case 'local-only':
      return '客户未标记，保留本地选择'
    case 'missing-in-manifest':
      return '选片结果里有选片包之外的照片，已忽略'
    case 'missing-in-result':
      return '客户没有给出这张照片的结果，保持本地不变'
    case 'missing-file':
      return '项目里找不到这张照片文件，已跳过'
    case 'digest-mismatch':
      return '原图已被修改（摘要与选片包不一致），默认不写入'
    default:
      return ''
  }
}

/** 生成一条差异项（可直接放进 preview.conflicts / preview.warnings）。 */
export function buildDiffItem(ctx: DiffContext): PickDiffItem {
  const kind = diffKindFor(ctx)
  const item: PickDiffItem = {
    fileId: ctx.fileId,
    name: ctx.name,
    kind,
    localStatus: ctx.ours,
    clientStatus: ctx.hasSelection ? ctx.theirs : undefined,
    baseStatus: ctx.base,
    message: [diffMessage(kind), ctx.extraMessage].filter(Boolean).join('；')
  }
  if (ctx.localNote) item.localNote = ctx.localNote
  if (ctx.clientNote) item.clientNote = ctx.clientNote
  return item
}

/** 两条状态里优先级更高的一个（同优先级取客户）。 */
export function higherStatus(ours: PickStatus, theirs: PickStatus): PickStatus {
  return STATUS_RANK[theirs] >= STATUS_RANK[ours] ? theirs : ours
}

/** 逐条裁决动作 → 处理方式。 */
export function resolutionForVerdict(action: PickVerdict['action']): ConflictResolution {
  switch (action) {
    case 'adopt-client':
      return 'client'
    case 'keep-local':
      return 'local'
    case 'take-high':
      return 'high'
    case 'reset':
      return 'reset'
    default:
      return 'unresolved'
  }
}

/** 批量策略 → 处理方式（manual = 留在冲突列表里等人工逐条裁决）。 */
export function resolutionForStrategy(strategy: PickVerdictStrategy): ConflictResolution {
  switch (strategy) {
    case 'client-first':
      return 'client'
    case 'studio-first':
      return 'local'
    case 'take-high':
      return 'high'
    case 'manual':
    default:
      return 'unresolved'
  }
}

/**
 * 决出冲突最终处理方式：逐条裁决优先，其次批量策略。
 * verdict 为 undefined 表示该照片没有单独裁决。
 */
export function resolveConflict(
  strategy: PickVerdictStrategy,
  verdict?: PickVerdict['action']
): ConflictResolution {
  if (verdict) return resolutionForVerdict(verdict)
  return resolutionForStrategy(strategy)
}
