// 2026-12-03 · 1.0.0 行业配置层：品牌设计 / 摄影共用一份代码，差异全部收敛到本文件。
// 约束：本文件是纯配置 + 纯函数，不导入 electron / node 模块，主进程与渲染进程均可直接使用。
import type { Label, LabelRole, QuotationColumnDef } from './types'

/** 行业 key：项目级属性，缺省按 'brand' 解析（存量数据零迁移）。 */
export type Industry = 'brand' | 'photo'

/** 标注播种模板：与 Label 同构，id 由 store 按名补齐时生成。 */
export type LabelSeed = Omit<Label, 'id'>

/** 摄影选片的默认裁决策略（项目级可覆盖）。 */
export type PickVerdictStrategy = 'client-first' | 'studio-first' | 'take-high' | 'manual'

/**
 * 行业配置：新增一个行业只改这里 + 在 INDUSTRY_PROFILES 里加一项。
 * 注意 brand 的每一项都必须与 0.32.x 的硬编码逐项相等，保证品牌版回归零变化。
 */
export interface IndustryProfile {
  key: Industry
  /** 面向用户的行业名，如「品牌设计」/「摄影」。 */
  displayName: string
  /** 内置标注播种模板：brand = 原有九项；photo = 摄影七项。 */
  labelTemplate: LabelSeed[]
  /** 语义角色 → 标注名。角色名允许两行业不同，业务逻辑只认角色。 */
  roleBindings: Partial<Record<LabelRole, string>>
  /** 新建项目时自动创建的标准子文件夹。 */
  standardFolders: readonly string[]
  /** 左侧菜单功能模块 key 的顺序表。 */
  menuKeys: string[]
  /** 报价单默认列定义（本阶段先定义，UI 按需读取）。 */
  quotationDefaults: { columns: QuotationColumnDef[] }
  /** 摄影选片默认策略；品牌版无选片。 */
  pickDefaults?: { verdictPolicy: PickVerdictStrategy }
  /** 行业默认产品名 / 文案，用于首启向导与导出命名。 */
  productNoun?: string
  /** 是否挂载无限画布（摄影版默认不挂载）。 */
  canvasEnabled?: boolean
}

/** 品牌设计（与 0.32.x 的 DEFAULT_LABELS / 标准文件夹 / 菜单顺序逐项一致）。 */
const BRAND_LABELS: LabelSeed[] = [
  { name: '草稿', color: '#8c8c8c', kind: 'system', order: 0, description: '初始草案' },
  { name: '进行中', color: '#1677ff', kind: 'system', order: 1, description: '正在制作' },
  { name: '分支稿', color: '#fa8c16', kind: 'system', order: 2, description: '分支方案' },
  { name: '待评审', color: '#722ed1', kind: 'system', order: 3, description: '等待评审' },
  { name: '定稿', color: '#52c41a', kind: 'system', order: 4, description: '最终确认稿' },
  { name: '已废弃', color: '#f5222d', kind: 'system', order: 5, description: '不再使用' },
  { name: '甲方审稿', color: '#13c2c2', kind: 'system', order: 6, description: '客户/甲方审稿中' },
  { name: '印刷交付', color: '#fa541c', kind: 'system', order: 7, description: '已确认可印刷交付' },
  { name: '内部归档', color: '#595959', kind: 'system', order: 8, description: '项目结束内部留档' }
]

/** 摄影（七项；final / printDelivery / selected 的角色名与品牌不同，正是语义角色的意义）。 */
const PHOTO_LABELS: LabelSeed[] = [
  { name: '初选', color: '#1677ff', kind: 'system', order: 9, description: '粗选出来的候选片' },
  { name: '选片中', color: '#13c2c2', kind: 'system', order: 10, description: '客户 / 摄影师选片进行中' },
  { name: '待客户确认', color: '#722ed1', kind: 'system', order: 11, description: '已出选片包，等待客户回传' },
  { name: '精修中', color: '#fa8c16', kind: 'system', order: 12, description: '已进入精修流程' },
  { name: '待交付', color: '#fa541c', kind: 'system', order: 13, description: '精修完成，等待交付' },
  { name: '已交付', color: '#52c41a', kind: 'system', order: 14, description: '最终交付客户的成片' },
  { name: '废片', color: '#8c8c8c', kind: 'system', order: 15, description: '闭眼 / 失焦 / 不采用' }
]

/** 品牌设计报价列（现状字段快照）。 */
const BRAND_QUOTATION_COLUMNS: QuotationColumnDef[] = [
  { key: 'name', label: '项目', kind: 'text' },
  { key: 'material', label: '材质', kind: 'text' },
  { key: 'size', label: '尺寸', kind: 'text' },
  { key: 'process', label: '工艺', kind: 'text' },
  { key: 'unitPrice', label: '单价', kind: 'money' },
  { key: 'quantity', label: '数量', kind: 'number' }
]

/** 摄影报价列（套系 / 时长 / 精修张数 / 造型 / 出片量）。 */
const PHOTO_QUOTATION_COLUMNS: QuotationColumnDef[] = [
  { key: 'name', label: '套系', kind: 'text' },
  { key: 'material', label: '拍摄时长', kind: 'text' },
  { key: 'size', label: '精修张数', kind: 'text' },
  { key: 'process', label: '服装造型', kind: 'text' },
  { key: 'deliverable', label: '出片量', kind: 'text' },
  { key: 'unitPrice', label: '单价', kind: 'money' },
  { key: 'quantity', label: '数量', kind: 'number' }
]

/** 品牌版菜单：与 0.32.x 的 featureModules 顺序一致（无限画布是 App 里的独立项）。 */
const BRAND_MENU_KEYS = [
  'files',
  'brand',
  'categories',
  'quotation',
  'accounting',
  'export',
  'github'
]

/** 摄影版菜单：文件库 / 选片台 / 拍摄管理 / 报价 / 对账 / 导出 / GitHub。 */
const PHOTO_MENU_KEYS = [
  'files',
  'picker',
  'sessions',
  'quotation',
  'accounting',
  'export',
  'github'
]

export const INDUSTRY_PROFILES: Record<Industry, IndustryProfile> = {
  brand: {
    key: 'brand',
    displayName: '品牌设计',
    labelTemplate: BRAND_LABELS,
    roleBindings: { final: '定稿', printDelivery: '印刷交付', selected: '定稿' },
    standardFolders: ['链接图', '资料', '设计源文件'],
    menuKeys: BRAND_MENU_KEYS,
    quotationDefaults: { columns: BRAND_QUOTATION_COLUMNS },
    productNoun: '设计项目',
    canvasEnabled: true
  },
  photo: {
    key: 'photo',
    displayName: '摄影',
    labelTemplate: PHOTO_LABELS,
    roleBindings: { final: '已交付', printDelivery: '待交付', selected: '选片中' },
    standardFolders: ['原片', '选片', '精修', '交付', '资料'],
    menuKeys: PHOTO_MENU_KEYS,
    quotationDefaults: { columns: PHOTO_QUOTATION_COLUMNS },
    pickDefaults: { verdictPolicy: 'client-first' },
    productNoun: '拍摄项目',
    canvasEnabled: false
  }
}

/** 所有行业 key（首启向导 / 设置页使用）。 */
export const INDUSTRIES: readonly Industry[] = ['brand', 'photo']

/** 缺省 / 非法值一律解析为 brand，保证旧数据与旧调用零迁移。 */
export function resolveIndustry(value: unknown): Industry {
  return value === 'photo' ? 'photo' : 'brand'
}

/** 取行业配置；非法 key 回退 brand。 */
export function industryProfile(industry: unknown): IndustryProfile {
  return INDUSTRY_PROFILES[resolveIndustry(industry)]
}

/** 行业显示名（导出文件名 / 设置页文案用）。 */
export function industryName(value: unknown): string {
  return industryProfile(value).displayName
}

/** 某行业新建项目应创建的标准文件夹。 */
export function standardFoldersFor(industry: unknown): readonly string[] {
  return industryProfile(industry).standardFolders
}

/** 某行业菜单 key 顺序表。 */
export function menuKeysFor(industry: unknown): string[] {
  return [...industryProfile(industry).menuKeys]
}

/** 两套模板的并集（按名称去重，顺序：brand 九项 → photo 七项），供标注播种 / 恢复默认使用。 */
export function allLabelSeeds(): LabelSeed[] {
  const seen = new Set<string>()
  const out: LabelSeed[] = []
  for (const profile of Object.values(INDUSTRY_PROFILES)) {
    for (const seed of profile.labelTemplate) {
      if (seen.has(seed.name)) continue
      seen.add(seed.name)
      out.push({ ...seed })
    }
  }
  return out
}

/** 某行业模板里的标注名列表。 */
export function labelNamesFor(industry: unknown): string[] {
  return industryProfile(industry).labelTemplate.map((seed) => seed.name)
}

/**
 * 受保护标注名（所有行业 final / printDelivery 角色的并集）：
 * 改名或删除会让定稿导出 / 印刷交付检查静默失效，因此统一保护。
 */
export function protectedLabelNames(): Set<string> {
  const names = new Set<string>()
  for (const profile of Object.values(INDUSTRY_PROFILES)) {
    for (const role of ['final', 'printDelivery'] as const) {
      const name = profile.roleBindings[role]
      if (name) names.add(name)
    }
  }
  return names
}

/** 角色 → 标注名；该行业未绑定该角色时返回 null。 */
export function roleLabelName(role: LabelRole, industry: unknown): string | null {
  return industryProfile(industry).roleBindings[role] ?? null
}

/** 某行业默认报价列定义。 */
export function quotationColumnsFor(industry: unknown): QuotationColumnDef[] {
  return industryProfile(industry).quotationDefaults.columns.map((column) => ({ ...column }))
}

/** 该行业是否挂载无限画布。 */
export function canvasEnabledFor(industry: unknown): boolean {
  return industryProfile(industry).canvasEnabled === true
}
