// 文件家族（版本副本 / 分支）的纯计算：不依赖 React，便于单元测试。
// 数据来自「复制（增加版本号）/ 复制（增加分支）」写入的 originFileId / relationKind。
import type { ProjectFile } from '@shared/types'

/** 家族中的一个关联文件：文件本体 + 直接母本的文件名（家族根为空字符串）。 */
export interface FileFamilyItem {
  file: ProjectFile
  /** 直接母本的文件名；根节点或母本已不在当前列表时为空字符串。 */
  sourceName: string
}

/** 分支树节点：children 按 originFileId 归属递归。 */
export interface FileFamilyBranch extends FileFamilyItem {
  children: FileFamilyBranch[]
}

/** 当前文件的家族关系。 */
export interface FileFamily {
  /** 家族根：沿 originFileId 一路向上找到的文件。 */
  root: ProjectFile
  /** 家族内除当前文件外的版本副本（按传入列表顺序）。 */
  versions: FileFamilyItem[]
  /** 以家族根为根的分支树（只含 relationKind === 'branch' 的节点）。 */
  branches: FileFamilyBranch
}

/**
 * 用当前项目的文件列表计算当前文件的家族关系（不查数据库、不新增 IPC）。
 * - 沿 originFileId 向上找到家族根（母本缺失 / 出现环形引用时停止）；
 * - 家族成员 = 从根按 originFileId 递归可达的文件；
 * - 版本列表 = 家族内除当前文件外的 relationKind === 'version' 的文件；
 * - 分支树 = 家族内的 branch 节点，父级取最近的 branch 祖先（中间隔着版本节点时上提到根）。
 * 当前文件不在列表里时返回 null。
 */
export function buildFileFamily(files: ProjectFile[], currentId: string): FileFamily | null {
  const byId = new Map(files.map((f) => [f.id, f]))
  const current = byId.get(currentId)
  if (!current) return null

  // 1) 沿 originFileId 找家族根：visited 防御旧数据里的环形引用
  const lineage = new Set<string>([current.id])
  let root = current
  while (root.originFileId) {
    const parent = byId.get(root.originFileId)
    if (!parent || lineage.has(parent.id)) break
    lineage.add(parent.id)
    root = parent
  }

  // 2) 从根向下收集家族成员（同样防环），输出顺序沿用文件列表顺序
  const memberIds = new Set<string>([root.id])
  const queue: ProjectFile[] = [root]
  while (queue.length > 0) {
    const node = queue.shift() as ProjectFile
    for (const f of files) {
      if (f.originFileId !== node.id || memberIds.has(f.id)) continue
      memberIds.add(f.id)
      queue.push(f)
    }
  }
  const members = files.filter((f) => memberIds.has(f.id))

  const sourceNameOf = (f: ProjectFile): string =>
    f.originFileId ? (byId.get(f.originFileId)?.name ?? '') : ''

  // 3) 版本副本：家族内其它 version 节点
  const versions = members
    .filter((f) => f.relationKind === 'version' && f.id !== currentId)
    .map((f) => ({ file: f, sourceName: sourceNameOf(f) }))

  // 4) 分支树：根 + branch 节点；父级不在树里时沿 originFileId 上提
  const branches: FileFamilyBranch = { file: root, sourceName: '', children: [] }
  const branchNodes = new Map<string, FileFamilyBranch>([[root.id, branches]])
  for (const f of members) {
    if (f.relationKind !== 'branch' || f.id === root.id) continue
    branchNodes.set(f.id, { file: f, sourceName: sourceNameOf(f), children: [] })
  }
  for (const f of members) {
    if (f.relationKind !== 'branch' || f.id === root.id) continue
    const node = branchNodes.get(f.id)
    if (!node) continue
    let parentId = f.originFileId
    const seen = new Set<string>([f.id])
    while (parentId && !branchNodes.has(parentId)) {
      if (seen.has(parentId)) {
        parentId = undefined
        break
      }
      seen.add(parentId)
      parentId = byId.get(parentId)?.originFileId
    }
    const parentNode = (parentId ? branchNodes.get(parentId) : branches) ?? branches
    parentNode.children.push(node)
  }

  return { root, versions, branches }
}
