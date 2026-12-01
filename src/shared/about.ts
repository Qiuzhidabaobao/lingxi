// 2026-12-01 · 0.28.2 补充 0.28.2 版本确认和导出信息。
// 2026-12-01 · 0.28.3 记录主程序文件名修复。
// 关于页使用的固定信息：版本号由主进程实时读取，其余为发布信息与仓库地址。
export const APP_NAME = '灵析管理'
export const APP_REPO_URL = 'https://github.com/Qiuzhidabaobao/lingxi'
export const APP_LICENSE = 'Apache-2.0'
export const APP_COPYRIGHT = 'Copyright © 2026 秋栀大宝宝（Qiuzhidabaobao）'

/** 更新说明：只展示最近几个版本，完整记录见 docs/ 发布说明。 */
export interface AboutReleaseNote {
  version: string
  date: string
  items: string[]
}

export const APP_RELEASE_NOTES: readonly AboutReleaseNote[] = [
  {
    version: '0.28.3',
    date: '2026-12-01',
    items: [
      '主程序文件名固定为 Lingxi.exe，修复个别构建机上安装后主程序名乱码、快捷方式打不开的问题。',
      '安装、卸载与「关于」页仍显示「灵析管理」，桌面与开始菜单快捷方式名称不变。'
    ]
  },
  {
    version: '0.28.2',
    date: '2026-12-01',
    items: [
      '定稿关联已确认的版本快照，旧定稿可在文件库逐项确认。',
      '项目路径和属性存档加强校验，交付与报价附件导出增加清单确认。',
      '数据迁移保留原库，补齐 LOGO、数据库备份及历史资料。',
      '统一 Electron 运行时和依赖锁文件，安装升级保留之前的安装包。'
    ]
  },
  {
    version: '0.28.1',
    date: '2026-12-01',
    items: [
      '更正软件署名与版权信息为「秋栀大宝宝」。',
      '「关于」页、NOTICE、安装包版权信息同步更新。'
    ]
  },
  {
    version: '0.28.0',
    date: '2026-12-01',
    items: [
      '设置新增「关于」页：版本号、更新说明、操作说明、开源协议、版权归属与仓库地址。',
      '开源协议切换为 Apache License 2.0：保留 NOTICE、版权声明，修改文件需注明改动。',
      '安装包随包附带 LICENSE 与 NOTICE 文件。'
    ]
  },
  {
    version: '0.27.0',
    date: '2026-11-30',
    items: [
      '文件库新增按扩展名划分的「文件类型」筛选与「类型」视图，不写入项目分类。',
      '一个文件可同时属于多个分类；重新扫描保留手动分类。'
    ]
  },
  {
    version: '0.26.0',
    date: '2026-11-30',
    items: [
      '品牌资产按「当前项目 / 其他资产」范围展示，自动识别只扫描当前项目。',
      '品牌资产页移除首次自动批量导入，卡片 memo 化、图片懒加载。'
    ]
  }
]

/** 关于页的操作说明（简短版，完整操作见 docs/功能手册.md）。 */
export const APP_USAGE_STEPS: readonly string[] = [
  '在「项目管理」新建项目并绑定本地项目目录，软件会自动创建标准文件夹并扫描一次。',
  '在「文件库」查看缩略图 / 列表 / 文件夹 / 类型视图，设置分类、标注与定稿。',
  '需要留底时创建版本快照；零散文件可批量汇总到虚拟文件夹。',
  '在「品牌资产」管理 LOGO / 色值 / 字体 / 版式，并绑定项目引用版本。',
  '在「一键导出」按定稿 / 标注 / 汇总文件夹导出交付包；在「报价单」生成报价。',
  '在「无限画布」整理参考与版式；右上角「窗口置顶」可让画布浮于其它窗口。'
]
