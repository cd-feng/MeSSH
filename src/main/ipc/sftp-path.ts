import { posix, win32 } from 'node:path'

export function getLocalFileName(localPath: string): string {
  const fileName = win32.basename(posix.basename(localPath))
  if (!fileName) {
    throw new Error('无法识别本地文件名')
  }
  return fileName
}
