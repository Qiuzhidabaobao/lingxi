import type { ComponentType } from 'react'
import {
  FolderOutlined,
  FileImageOutlined,
  AppstoreOutlined,
  ExportOutlined,
  GithubOutlined,
  AccountBookOutlined,
  BgColorsOutlined
} from '@ant-design/icons'
import ProjectManager from '@/features/projects/ProjectManager'
import FileLibrary from '@/features/files/FileLibrary'
import CategoryManager from '@/features/categories/CategoryManager'
import QuotationPanel from '@/features/quotation/QuotationPanel'
import ExportPanel from '@/features/export/ExportPanel'
import GitHubBrowser from '@/features/github/GitHubBrowser'
import PropertyBar from '@/features/properties/PropertyBar'
import BrandLibrary from '@/features/brand/BrandLibrary'

/** 功能页模块：在左侧菜单中占一项，点击后渲染到内容区。 */
export interface FeatureModule {
  key: string
  title: string
  icon?: ComponentType
  component: ComponentType
}

/** 应用级横条模块：常驻显示在内容区顶部（如项目属性条）。 */
export interface AppBarModule {
  key: string
  component: ComponentType
}

export const featureModules: FeatureModule[] = [
  { key: 'projects', title: '项目管理', icon: FolderOutlined, component: ProjectManager },
  { key: 'files', title: '文件库', icon: FileImageOutlined, component: FileLibrary },
  { key: 'brand', title: '品牌资产', icon: BgColorsOutlined, component: BrandLibrary },
  { key: 'categories', title: '分类管理', icon: AppstoreOutlined, component: CategoryManager },
  { key: 'quotation', title: '报价单', icon: AccountBookOutlined, component: QuotationPanel },
  { key: 'export', title: '一键导出', icon: ExportOutlined, component: ExportPanel },
  { key: 'github', title: 'GitHub 资源', icon: GithubOutlined, component: GitHubBrowser }
]

export const appBars: AppBarModule[] = [{ key: 'properties', component: PropertyBar }]
