/* eslint-disable @typescript-eslint/explicit-function-return-type -- 隔离的内存 SFTP 服务。 */
import { posix } from 'node:path'

/** 所有 SFTP 请求均在内存中处理。服务端不映射或读写任何真实目录。 */
export function fileSystem() {
  const home = '/home/tester'
  const entries = new Map([
    ['/', null],
    ['/home', null],
    [home, null],
    [home + '/remote.txt', Buffer.from('fixture-private-download')],
    [home + '/docs', null],
    [home + '/docs/note.txt', Buffer.from('private-note')]
  ])
  const stats = { opens: 0, closes: 0, reads: 0, writes: 0, removes: 0, creates: 0 }
  const stamp = 1672531200
  function metadata(path) {
    const value = entries.get(path)
    return {
      mode: value === null ? 0o40755 : 0o100644,
      size: value?.length ?? 0,
      atime: stamp,
      mtime: stamp
    }
  }
  function serve(sftp) {
    stats.opens++
    sftp.once('close', () => stats.closes++)
    const handles = new Map()
    let serial = 0
    const handle = (id, path) => {
      const token = Buffer.from(String(++serial))
      handles.set(token.toString(), { path })
      sftp.handle(id, token)
    }
    const stat = (id, path) =>
      entries.has(path) ? sftp.attrs(id, metadata(path)) : sftp.status(id, 2)
    sftp.on('REALPATH', (id, request) => {
      const path = request === '.' ? home : request
      if (!entries.has(path)) return sftp.status(id, 2)
      sftp.name(id, [{ filename: path, longname: path, attrs: metadata(path) }])
    })
    sftp.on('OPENDIR', (id, path) =>
      entries.get(path) === null ? handle(id, path) : sftp.status(id, 2)
    )
    sftp.on('READDIR', (id, token) => {
      const dir = handles.get(token.toString())
      if (!dir || dir.done) return sftp.status(id, 1)
      dir.done = true
      const items = []
      for (const path of entries.keys()) {
        if (path === '/' || posix.dirname(path) !== dir.path) continue
        const name = posix.basename(path)
        items.push({ filename: name, longname: name, attrs: metadata(path) })
      }
      if (items.length) sftp.name(id, items)
      else sftp.status(id, 1)
    })
    sftp.on('STAT', stat)
    sftp.on('LSTAT', stat)
    sftp.on('FSTAT', (id, token) => stat(id, handles.get(token.toString())?.path))
    sftp.on('OPEN', (id, path, flags) => {
      if (flags & 2) {
        if (!path.startsWith(home + '/') || entries.get(path) === null) return sftp.status(id, 3)
        entries.set(path, Buffer.alloc(0))
      }
      if (!Buffer.isBuffer(entries.get(path))) return sftp.status(id, 2)
      handle(id, path)
    })
    sftp.on('WRITE', (id, token, offset, data) => {
      const path = handles.get(token.toString())?.path
      const before = entries.get(path)
      if (!Buffer.isBuffer(before) || offset + data.length > 65536) return sftp.status(id, 4)
      const next = Buffer.alloc(Math.max(before.length, offset + data.length))
      before.copy(next)
      data.copy(next, offset)
      entries.set(path, next)
      stats.writes++
      sftp.status(id, 0)
    })
    sftp.on('READ', (id, token, offset, length) => {
      const path = handles.get(token.toString())?.path
      const data = entries.get(path)
      if (!Buffer.isBuffer(data) || offset >= data.length) return sftp.status(id, 1)
      stats.reads++
      sftp.data(id, data.subarray(offset, offset + length))
    })
    sftp.on('MKDIR', (id, path) => {
      if (entries.has(path) || entries.get(posix.dirname(path)) !== null) return sftp.status(id, 4)
      entries.set(path, null)
      stats.creates++
      sftp.status(id, 0)
    })
    sftp.on('RMDIR', (id, path) => {
      if (
        path === '/' ||
        entries.get(path) !== null ||
        [...entries.keys()].some((name) => posix.dirname(name) === path)
      )
        return sftp.status(id, 4)
      entries.delete(path)
      stats.removes++
      sftp.status(id, 0)
    })
    sftp.on('REMOVE', (id, path) => {
      if (!Buffer.isBuffer(entries.get(path))) return sftp.status(id, 2)
      entries.delete(path)
      stats.removes++
      sftp.status(id, 0)
    })
    sftp.on('CLOSE', (id, token) => {
      handles.delete(token.toString())
      sftp.status(id, 0)
    })
  }
  return { home, entries, stats, serve }
}
