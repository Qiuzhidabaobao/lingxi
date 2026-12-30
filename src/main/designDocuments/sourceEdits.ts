import type { RasterLayer } from '../../shared/rasterDesign'
import type { VectorNode, VectorTextRun, VectorPoint } from '../../shared/vectorDesign'

// Keep the style of unchanged characters on both sides of a replacement.
// Inserted characters inherit the first replaced style, or the preceding style at the end.
function resizeRuns<T extends { length: number }>(runs: T[], before: string, after: string): T[] {
  if (!runs.length || before.length === after.length) return runs
  let start = 0, suffix = 0
  const min = Math.min(before.length, after.length)
  while (start < min && before[start] === after[start]) start++
  while (suffix < min - start && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++
  let offset = 0
  return runs.map((run, i) => {
    const a = offset
    offset += run.length
    const end = i === runs.length - 1 ? before.length : Math.min(before.length, offset)
    const keep = Math.max(0, Math.min(end, start) - a) + Math.max(0, end - Math.max(a, before.length - suffix))
    const insert = start >= a && (start < end || i === runs.length - 1)
    return { ...run, length: keep + (insert ? after.length - start - suffix : 0) }
  }).filter(run => run.length)
}

export function changeText(item: Extract<VectorNode, {type:'text'}> | RasterLayer, text: string, runs?: VectorTextRun[]) {
  if (typeof text !== 'string') throw new Error('文字内容无效')
  if (item.type === 'text') {
    if (runs) item.runs = runs
    else if (item.runs?.length) {
      const parts = item.runs.map(run => ({ ...run, length: run.end - run.start }))
      let offset = 0
      item.runs = text ? resizeRuns(parts, item.text, text).map(({length, ...run}) =>
        ({ ...run, start: offset, end: (offset += length) })) : undefined
    }
    item.text = text
  } else if (item.text) {
    const data = item.text
    if (data.styleRuns) data.styleRuns = resizeRuns(data.styleRuns, data.text, text)
    if (data.paragraphStyleRuns) data.paragraphStyleRuns = resizeRuns(data.paragraphStyleRuns, data.text, text)
    data.text = text
  } else throw new Error('当前图层没有可编辑文字')
}

export function swapOrder<T extends RasterLayer|VectorNode>(items:T[], item:T, sibling:string) {
  const other=items.find(i=>i.id===sibling && i.parentId===item.parentId)
  if (!other || ('locked' in other && other.locked) || (item.type==='layer') !== (other.type==='layer')) {
    throw new Error('请选择同组中未锁定的对象')
  }
  const before=item.order
  item.order=other.order
  other.order=before
}

export function resizeText(item:RasterLayer|VectorNode, size:number) {
  if (!Number.isFinite(size) || size<=0 || size>16384) throw new Error('字号应在 0 到 16384 之间')
  if (item.type==='text') {
    item.size=size
    for (const run of item.runs??[]) run.size=size
  } else if (item.type==='pixels' && item.text) {
    item.text.style={...item.text.style,fontSize:size}
    for (const run of item.text.styleRuns??[]) run.style.fontSize=size
  } else throw new Error('请选择文字图层')
}

export function translate(item: RasterLayer | VectorNode, dx: number, dy: number) {
  if (![dx, dy].every(Number.isFinite)) throw new Error('移动距离无效')
  if ('appearance' in item) {
    // The canvas uses screen coordinates. Illustrator measures Y upwards.
    const move = (point: VectorPoint) => { point[0] += dx; point[1] -= dy }
    if (item.type === 'text') move(item.anchor)
    else if (item.type !== 'path') throw new Error('请选择文字或路径移动')
    for (const p of item.type === 'path' ? item.points.concat((item.subpaths??[]).flatMap(c=>c.points)) : item.layout?.points ?? []) {
      move(p.anchor)
      move(p.left)
      move(p.right)
    }
    return
  }
  if (!item.bounds || ![dx,dy].every(Number.isSafeInteger)) throw new Error('无法移动此图层')
  const b = item.bounds
  if (item.text) {
    const matrix = item.text.transform ??= [1,0,0,1,b.x,b.y + (item.text.style?.fontSize || 12)]
    matrix[4] += dx
    matrix[5] += dy
  }
  b.x += dx
  b.y += dy
  if (item.mask && !item.mask.relative) {
    item.mask.x += dx
    item.mask.y += dy
  }
  if (item.vectorMask && !item.vectorMask.notLink) {
    for (const path of item.vectorMask.paths) for (const knot of path.knots) {
      knot.points = knot.points.map((v,i) => v + (i % 2 ? dy : dx))
    }
    delete item.vectorOrigination
  }
}
