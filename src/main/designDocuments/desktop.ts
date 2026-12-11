import { join } from 'node:path'
import { getDefaultDataDir } from '../config'
import { nativeDesignDocumentCodec } from './codec'

/** Electron host entry point. The core codec also works without Electron or a cache directory. */
export function openDesignArchive(path: string, onCacheError?: (error: unknown) => void) {
  return nativeDesignDocumentCodec.readArchive(path, {
    cacheDirectory: join(getDefaultDataDir(), 'design-cache', 'blobs'),
    onCacheError
  })
}
