# 设计文件管理系统（Design File Manager）

一个面向品牌 / 平面设计团队的 **Adobe Illustrator（.ai）文件管理** 桌面应用，基于 **Electron + React + TypeScript**，复用成熟开源库构建（不重复造轮子）。

## 功能

1. **项目与分类管理**
   - 按「项目」组织文件，每个项目绑定一个源文件目录。
   - 分类（树形、用户自定义）管理；重新扫描自动索引目录下的 `.ai` 文件。
   - 基础版本管理：对文件「另存为版本」，可随时查看历史并一键还原（快照存于应用数据目录，不污染源目录）。

2. **文件标注**
   - 内置默认标注：**草稿 / 进行中 / 分支稿 / 待评审 / 定稿 / 已废弃**（颜色区分）。
   - 支持新增、编辑、删除自定义标注；标注为「定稿」的文件会带徽标并参与一键导出。

3. **一键导出**
   - 导出当前项目所有「定稿」文件，并可选：**链接图 / 字体 / 其他资源 / 版本快照**。
   - 可选生成 **「定稿清单.xlsx」**（按定稿文件整理成表格），并打包为 zip。
   - 缺失的链接资源会被列出。

4. **项目属性条**
   - 每个项目顶部常驻属性条：项目名、总负责人、对接人、参与人员、客户、交付时间、备注、自定义字段。
   - 属性同时**存档在项目源目录**：`.designfm/project.properties.json`，可在软件内编辑，也可直接打开该文件编辑，保存后软件自动双向同步（基于文件监听）。

5. **GitHub 开源资源**
   - 通过 GitHub API 搜索仓库/代码、浏览仓库文件树，将 `.ai / .pdf / .eps / 图片 / 字体` 等资源一键下载导入到当前项目。

## 技术栈 / 复用的开源库

| 用途 | 库 |
| --- | --- |
| 桌面壳 | electron |
| 构建 | electron-vite、vite、@vitejs/plugin-react |
| 界面 | react、antd、@ant-design/icons、zustand |
| AI/PDF 解析 | pdf-lib（XMP/PDF 元数据、链接资源、字体） |
| 缩略图 | pdfjs-dist（渲染 PDF 兼容的 .ai 首页） |
| XMP 解析 | fast-xml-parser |
| 表格 | exceljs |
| 压缩 | archiver |
| 文件监听 | chokidar |
| GitHub | octokit |
| 工具 | fs-extra、nanoid |

> 旧版纯 PostScript 的 `.ai / .ps / .eps` 预览需要额外安装 [Ghostscript](https://ghostscript.com/)（可选，未安装时自动降级为占位图）。

## 环境要求

- Node.js ≥ 18（建议 20+）
- Windows / macOS / Linux

## 安装与运行

```bash
# 1. 安装依赖（推荐 npm；它会自动执行 electron/esbuild 的安装脚本）
npm install

# 2. 开发模式启动（热更新）
npm run dev

# 3. 仅构建产物到 out/
npm run build

# 4. 打包成安装包（electron-builder）
npm run dist
```

> **用 pnpm 的话**：pnpm 11 默认拦截构建脚本，`pnpm install` 后会提示 `Ignored build scripts: electron, esbuild`，请执行 `pnpm approve-builds` 并勾选 `electron`、`esbuild` 后再继续。

> 本仓库的 `.npmrc` 已配置 npmmirror 镜像以加速依赖与 Electron 二进制下载；如有需要可自行删除。

## 使用流程

1. 左侧「项目管理」新建项目（填写名称 + 选择源文件目录）。
2. 左侧下拉框选中项目 → 进入「文件库」，点「重新扫描」索引 `.ai` 文件。
3. 在「标注管理」里维护标注（默认已含草稿/进行中/分支稿/定稿等）。
4. 在文件详情里给文件设标注（标「定稿」）、设分类、另存为版本、查看链接资源与字体。
5. 「一键导出」导出定稿文件及关联资源，可按需生成清单表格。
6. 顶部「属性条」填写项目人员信息；也可直接编辑源目录下 `.designfm/project.properties.json`。
7. 「GitHub 资源」搜索并导入开源设计素材。

## 数据与存档位置

- 应用元数据（项目/分类/标注/文件索引/版本快照/缩略图）存于 Electron 的 `userData/design-fm/`（`db.json` + `versions/` + `thumbs/`）。
- 项目属性条存档：`<项目源目录>/.designfm/project.properties.json`（随项目源文件一起归档）。

## 目录结构

```
src/
  shared/types.ts        # 共享类型 + IPC 通道契约
  main/                  # 主进程（Node）
    index.ts             # 窗口与生命周期
    store/               # JSON 存储（单例）
    common.ts            # 通用对话框/打开路径
    features.ts          # 各模块 IPC 注册聚合
    projects/ labels/ files/ ai/ export/ properties/ github/   # 各功能模块
  preload/index.ts       # contextBridge 暴露 window.api
  renderer/              # 渲染进程（React）
    src/App.tsx api.ts store/ features/ utils/
```
