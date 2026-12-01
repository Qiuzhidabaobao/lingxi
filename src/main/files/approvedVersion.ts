// 2026-12-01 · 0.28.2 保护项目路径、定稿与历史版本。
import { statSync } from 'fs'
import { join } from 'path'
import type { FileVersion, ProjectFile } from '@shared/types'
import { FINAL_LABEL_NAME, store } from '@/store'
import { sha256File } from '@/util/fileDigest'
import { isPathInside, isProjectRegularFile, isValidFileId } from '@/util/security'

export function hasFinalLabel(file: Pick<ProjectFile, 'labelIds'>): boolean {
  return store.data.labels.some((label) =>
    label.name === FINAL_LABEL_NAME && file.labelIds.includes(label.id))
}

export function versionSnapshotPath(file: ProjectFile, version: FileVersion): string | null {
  if (file.id !== version.fileId || !isValidFileId(file.id) || !version.snapshotPath) return null
  const path = store.resolveDataPath(version.snapshotPath)
  const versionDir = join(store.getVersionsDir(), file.id)
  return isPathInside(versionDir, path) && isProjectRegularFile(store.getDataDir(), path)
    ? path
    : null
}

export function approvedSnapshot(file: ProjectFile): string | null {
  const approval = file.approvedVersion
  if (!approval) return null
  const version = store.data.versions.find((item) => item.id === approval.versionId && item.fileId === file.id)
  if (!version) return null
  const path = versionSnapshotPath(file, version)
  if (!path) return null
  try {
    return statSync(path).size === approval.size && sha256File(path) === approval.sha256 ? path : null
  } catch {
    return null
  }
}
