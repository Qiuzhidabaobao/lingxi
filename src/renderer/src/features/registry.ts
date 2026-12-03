// 2026-12-03 · 1.0.0 菜单按行业拼装：模块注册表 + industry.profile.menuKeys。
import type { ComponentType } from 'react'
import {
  FolderOutlined,
  FileImageOutlined,
  AppstoreOutlined,
  ExportOutlined,
  GithubOutlined,
  AccountBookOutlined,
  BankOutlined,
  BgColorsOutlined,
  CameraOutlined,
  CalendarOutlined,
  PictureOutlined
} from '@ant-design/icons'
import ProjectManager from '@/features/projects/ProjectManager'
import FileLibrary from '@/features/files/FileLibrary'
import CategoryManager from '@/features/categories/CategoryManager'
import QuotationPanel from '@/features/quotation/QuotationPanel'
import AccountingPanel from '@/features/accounting/AccountingPanel'
import ExportModule from '@/features/export/ExportModule'
import GitHubBrowser from '@/features/github/GitHubBrowser'
import PropertyBar from '@/features/properties/PropertyBar'
import BrandLibrary from '@/features/brand/BrandLibrary'
import PickerStage from '@/features/picker/PickerStage'
import SessionManager from '@/features/sessions/SessionManager'
import PhotoManager from '@/features/photo/PhotoManager'
import { menuKeysFor, resolveIndustry, type Industry } from '@shared/industry'

/** 功能页模块：在左侧菜单中占一项，点击后渲染到内容区。 */
export interface FeatureModule {
  key: string
  title: string
  icon?: ComponentType
  /** 统一接收当前项目 id；各模块可忽略，摄影模块用它取数。 */
  component: ComponentType<{ projectId?: string | null }>
}

/** 应用级横条模块：常驻显示在内容区顶部（如项目属性条）。 */
export interface AppBarModule {
  key: string
  component: ComponentType
}

/**
 * 模块注册表：key 与 industry profile 的 menuKeys 对应。
 * 新增模块只需在这里挂一次，两个行业按各自 menuKeys 决定是否展示。
 */
const MODULES: Record<string, FeatureModule> = {
  projects: { key: 'projects', title: '项目管理', icon: FolderOutlined, component: ProjectManager },
  files: { key: 'files', title: '文件库', icon: FileImageOutlined, component: FileLibrary },
  brand: { key: 'brand', title: '品牌资产', icon: BgColorsOutlined, component: BrandLibrary },
  photo: { key: 'photo', title: '图片管理', icon: PictureOutlined, component: PhotoManager },
  picker: { key: 'picker', title: '选片台', icon: CameraOutlined, component: PickerStage },
  sessions: {
    key: 'sessions',
    title: '拍摄管理',
    icon: CalendarOutlined,
    component: SessionManager
  },
  categories: {
    key: 'categories',
    title: '分类管理',
    icon: AppstoreOutlined,
    component: CategoryManager
  },
  quotation: {
    key: 'quotation',
    title: '报价单',
    icon: AccountBookOutlined,
    component: QuotationPanel
  },
  accounting: {
    key: 'accounting',
    title: '客户对账',
    icon: BankOutlined,
    component: AccountingPanel
  },
  export: { key: 'export', title: '一键导出', icon: ExportOutlined, component: ExportModule },
  github: { key: 'github', title: 'GitHub 资源', icon: GithubOutlined, component: GitHubBrowser }
}

/** 按行业取左侧菜单（顺序由 profile.menuKeys 决定，未知 key 自动忽略）。 */
export function getFeatureModules(industry: unknown): FeatureModule[] {
  const menu = menuKeysFor(resolveIndustry(industry))
    .map((key) => MODULES[key])
    .filter((module): module is FeatureModule => Boolean(module))
  // 「项目管理」不在行业菜单里（入口在顶栏），但必须是可渲染页面：
  // 放在返回列表首位，App 用 menuKeys 之外的过滤把它从左侧菜单剔除。
  return [MODULES.projects, ...menu.filter((module) => module.key !== 'projects')]
}

/** 兼容旧调用：品牌版菜单（App 已改为按当前项目行业取）。 */
export const featureModules: FeatureModule[] = getFeatureModules('brand')

export const appBars: AppBarModule[] = [{ key: 'properties', component: PropertyBar }]

/** 行业默认方向 key 列表，供设置页 / 向导复用。 */
export const INDUSTRY_KEYS: Industry[] = ['brand', 'photo']
