// =====================================================================
// Illustrator 占位页识别（纯函数，主进程 / 渲染进程 / 单元测试共用）
// ---------------------------------------------------------------------
// 背景：.ai 保存时若没有勾选「创建 PDF 兼容文件」，Illustrator 仍然会写出一个
// PDF 兼容容器（文件头是 %PDF-1.6），但第 1 页只是排满整页的样板文字：
//   Adobe® Illustrator®PDF " PDF " Adobe Illustrator "Illustrator " …
// 这一页是合法的 PDF 页面，pdfjs / Ghostscript 都能正常渲染，于是缩略图就变成
// 一张写着「Adobe Illustrator PDF」的假页面，看起来像软件坏了。
//
// 判据（只看「词表 + 重复次数」，不写死整句，也不认语言）：
//   1) 归一化：去掉 ® ™ © ℠、NFKC 折全角、转小写；字母串用于计数，token 用于分词；
//   2) 整页字母数 ≥ 16，并且 "illustr" 至少出现 2 次（样板文字一定重复排版）；
//   3) 整页每个 token 都能被切分成 adobe / illustrator / pdf 的「片段」：
//      词本身、词的前缀、词的后缀都算（Illustrator 的排版会被页面边缘裁切，
//      真实文件里能看到 "Adobe® Il" / "Illus" / "Adobe Illust" 这类残词）。
// 因为要求「整页文字全部来自这三个词」，真实作品里只要出现任何别的字词
// （标题、CMYK 色值、客户名、品牌名、尺寸数字…）就不满足，不会被误判。
// 实测 457 个真实 .ai：命中 91 个占位页变体，其余 366 个（含"第一页无文字"的纯矢量稿）
// 全部保留原来的渲染/兜底路径。
// =====================================================================

/** 占位页样板文字里只会出现的单词（归一化后的小写形式）。 */
const PLACEHOLDER_WORDS = ['adobe', 'illustrator', 'pdf'] as const

/** 判定为占位页所需的最少字母数：低于这个长度宁可当正常页，避免误杀短文本作品。 */
const MIN_PLACEHOLDER_LETTERS = 16
/** 样板文字会把 Illustrator / Adobe 重复排版多遍；只出现一次时保守放过，避免误杀宣传语。 */
const MIN_ILLUSTRATOR_MENTIONS = 2
/** 单个 token 切分的最长片段（"illustrator" 的长度），用于限制 DP 搜索范围。 */
const MAX_FRAGMENT_LENGTH = 11

/** 归一化但保留分隔符：去标记 → NFKC → 小写。token 切分与字母计数都基于它。 */
function normalizeAiText(text: string): string {
  return String(text || '')
    .replace(/[\u00ae\u2122\u00a9\u2120]/g, '')
    .normalize('NFKC')
    .toLowerCase()
}

/** 归一化成「只有字母」的串（去掉标点 / 数字 / 空白），便于计数与调试。 */
export function normalizePlaceholderText(text: string): string {
  return normalizeAiText(text).replace(/[^\p{L}]/gu, '')
}

/** 一个片段是否可能由占位页词表产生：词本身、词的前缀、词的后缀。 */
function isPlaceholderFragment(fragment: string): boolean {
  for (const word of PLACEHOLDER_WORDS) {
    if (fragment === word || word.startsWith(fragment) || word.endsWith(fragment)) return true
  }
  return false
}

/**
 * token 能否完全切分成占位页词表的片段。
 * 例："illustratorpdf" → illustrator + pdf；"adobeillu" → adobe + illu（被裁切的 illustrator）。
 * 单个字母也可能命中（前缀 / 后缀），所以只在"整页其他条件都满足"时才由上层判定。
 */
function isPlaceholderToken(token: string): boolean {
  const n = token.length
  if (n === 0 || n > 256) return false
  // dp[i] = token 前 i 个字符能否切分成功
  const dp = new Array<boolean>(n + 1).fill(false)
  dp[0] = true
  for (let i = 0; i < n; i++) {
    if (!dp[i]) continue
    const maxEnd = Math.min(n, i + MAX_FRAGMENT_LENGTH)
    for (let j = i + 1; j <= maxEnd; j++) {
      if (!dp[j] && isPlaceholderFragment(token.slice(i, j))) dp[j] = true
    }
  }
  return dp[n]
}

/**
 * 第一页文字是否是 Illustrator「未创建 PDF 兼容文件」的占位页样板文字。
 * @param text pdfjs getTextContent() 拼出来的第一页文字（可以带换行 / 引号 / 标记符号）
 * @returns true = 占位页；false = 正常页面（含空白页 / 无法获取文字时的保守判定）
 */
export function isIllustratorPlaceholderText(text: string): boolean {
  const normalized = normalizeAiText(text)
  const letters = normalized.replace(/[^\p{L}]/gu, '')
  if (letters.length < MIN_PLACEHOLDER_LETTERS) return false
  // 样板文字一定反复出现 Illustrator（不同版本重复 3~32 次）；只出现一次视为真实文案
  if (letters.split('illustr').length - 1 < MIN_ILLUSTRATOR_MENTIONS) return false
  const tokens = normalized.split(/[^\p{L}]+/u).filter((t) => t.length > 0)
  if (tokens.length === 0) return false
  for (const token of tokens) {
    if (!isPlaceholderToken(token)) return false
  }
  return true
}

/**
 * 占位页的成因分类，随缩略图判定结果一起落盘：
 * - ok：第 1 页可正常渲染，磁盘缩略图可信；
 * - aiNoPdfCompat：占位页且没有拿到任何可用预览（界面显示文件类型图标）；
 * - aiNoPdfCompatXmp：占位页，但用文件内嵌的 XMP 低分辨率预览替代（可信，只是不清晰）。
 */
export type AiPreviewCheck = 'ok' | 'aiNoPdfCompat' | 'aiNoPdfCompatXmp'

/** 是否是「未勾选创建 PDF 兼容文件」的占位页判定结果。 */
export function isAiPlaceholderCheck(check: AiPreviewCheck | undefined): boolean {
  return check === 'aiNoPdfCompat' || check === 'aiNoPdfCompatXmp'
}
