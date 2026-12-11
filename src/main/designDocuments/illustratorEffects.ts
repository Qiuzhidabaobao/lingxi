import type { VectorLiveEffect } from '../../shared/vectorDesign'

const BUILTIN_FILTERS = new Set([
  'Chain Style Filter', 'Stack Style Filter', 'Conduit Filter', 'Fill Style Filter',
  'Stroke Style Filter', 'Blend Style Filter'
])

/** Read style assignments in an Illustrator-written, uncompressed private copy. */
export function readIllustratorLiveEffects(snapshot: Buffer, marker: string): Map<string, VectorLiveEffect[]> {
  if (!/^[A-Za-z0-9]+$/.test(marker)) throw new Error('Illustrator 外观标识无效')
  const source = snapshot.toString('latin1')
  const styles = new Map<string, string>()
  for (const section of source.split(/\/KnownStyle\s*:/g).slice(1)) {
    const name = /^\s*\(([^()\r\n]+)\)\s*\/Name\s*,/.exec(section)?.[1]
    const end = section.indexOf('/Execution ;')
    if (name && end !== -1) styles.set(name, section.slice(0, end))
  }
  const assignments = new RegExp(
    '%_/XMLUID\\s*:\\s*\\(' + marker + '([0-9]+)\\)\\s*;\\s*\\(AI10_ArtUID\\)[^\\r\\n]*[\\r\\n]+' +
    '(?:%_[^\\r\\n]*[\\r\\n]+){0,5}\\s*[0-9]+\\s*\\(([^()\\r\\n]*)\\)\\s*XW', 'g'
  )
  const effects = new Map<string, VectorLiveEffect[]>()
  for (const [, id, style] of source.matchAll(assignments)) {
    if (!style) continue
    const body = styles.get(style)
    if (!body) throw new Error(`对象 [${id}] 的 Illustrator 外观样式缺失`)
    const stack: VectorLiveEffect[] = []
    const filters = [...body.matchAll(/\(([^()\r\n]+)\)\s+[0-9]+\s+[0-9]+\s*\/Filter\s*,/g)]
    for (const [index, filter] of filters.entries()) {
      const name = filter[1]
      if (BUILTIN_FILTERS.has(name)) continue
      if (name !== 'Adobe Round Corners' && name !== 'Adobe Offset Path') {
        throw new Error(`对象 [${id}] 的实时效果「${name}」无法完整迁移`)
      }
      const section = body.slice(filter.index + filter[0].length, filters[index + 1]?.index)
      const dictionary = /\/Dictionary\s*:\s*\/NotRecorded\s*,([\s\S]*?);\s*\/Dict\s*;/.exec(section)?.[1]
      if (dictionary === undefined || !/^\s*1\s+\/Visible\s*,/.test(section)) {
        throw new Error(`对象 [${id}] 的实时效果参数或可见状态无法读取`)
      }
      const parameters = new Map<string, number>()
      const rest = dictionary.replace(/([-+]?\d+(?:\.\d+)?(?:[Ee][-+]?\d+)?)\s*\/(?:Real|Int|Integer)\s*\(([^()]+)\)\s*,/g,
        (_, numeric: string, key: string) => {
          if (parameters.has(key)) throw new Error(`对象 [${id}] 的实时效果参数重复`)
          parameters.set(key, Number(numeric))
          return ''
        })
      if (rest.trim() || ![...parameters.values()].every(Number.isFinite)) throw new Error(`对象 [${id}] 的实时效果含有未知参数`)
      if (name === 'Adobe Round Corners') {
        const radius = parameters.get('radius')
        if (parameters.size !== 1 || radius === undefined || radius < 0) throw new Error('圆角半径无效')
        stack.push({ type: 'round-corners', radius })
      } else {
        const offset = parameters.get('ofst')
        const join = parameters.get('jntp')
        const miterLimit = parameters.get('mlim')
        if (parameters.size !== 3 || offset === undefined || miterLimit === undefined || miterLimit < 1 ||
            (join !== 0 && join !== 1 && join !== 2)) throw new Error('偏移路径参数无效')
        stack.push({ type: 'offset-path', offset, join, miterLimit })
      }
    }
    if (stack.length) {
      if (effects.has(id)) throw new Error(`对象 [${id}] 的实时效果关联不唯一`)
      effects.set(id, stack)
    }
  }
  return effects
}
