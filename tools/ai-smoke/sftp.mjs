/* eslint-disable @typescript-eslint/explicit-function-return-type -- 第 5 阶段独立文件窗口与停靠面板验收。 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { withDesktop } from './desktop.mjs'
import { call, withAssistant } from './scenario.mjs'
import { startSsh, createSession, login, assertTerminalContains } from './ssh.mjs'
import { fileSystem } from './sftp-fixture.mjs'

const { values } = parseArgs({
  options: { executable: { type: 'string' }, screenshots: { type: 'string' } }
})
const label = '演示文件机'
const op = (action, args, expected) => call('sftp', action, args, expected)

async function picture(page, name) {
  if (!values.screenshots) return
  mkdirSync(values.screenshots, { recursive: true })
  await page.screenshot({
    path: join(values.screenshots, 'sftp-' + name + '.png'),
    animations: 'disabled'
  })
}

async function dock(desktop, ai, fs) {
  let terminalRef, fileRef, entryRef, sessionRef
  await ai.send(
    '打开当前终端旁的文件管理，进入 docs，返回主页后新建目录并核对空目录删除。',
    function* () {
      const tab = (yield call('tabs', 'list')).data.tabs[0]
      terminalRef = tab.terminalRef
      sessionRef = tab.sessionRef
      assert.ok(terminalRef && sessionRef)
      const opened = yield op('open', { mode: 'dock', terminalRef })
      fileRef = opened.data.fileRef
      assert.equal(opened.data.path, '~')
      const width = yield op('resize', { fileRef, width: 404 })
      assert.ok(width.data.width >= 400)
      const path = yield op('navigate', { fileRef, to: 'path', path: 'docs' })
      assert.equal(path.data.path, '~/docs')
      yield op('navigate', { fileRef, to: 'home' })
      yield op('mkdir', { fileRef, parent: '.', name: 'smoke-dir' })
      const content = yield op('list', { fileRef, refresh: true })
      const rows = content.data.entries
      const dir = rows.find((row) => row.name === 'smoke-dir')
      entryRef = rows.find((row) => row.name === 'remote.txt').entryRef
      assert.equal(dir.type, 'directory')
      yield op('delete', { fileRef, entryRefs: [dir.entryRef] })
      return '目录操作完成'
    }
  )
  await ai.card.waitFor()
  await picture(desktop.page, 'mkdir')
  await ai.decide(/新建远端目录/)
  await ai.decide(/分享远端目录清单/)
  await ai.decide(/删除远端条目/)
  await ai.finish()
  assert.equal(fs.stats.creates, 1)
  assert.equal(fs.stats.removes, 1)
  assert.equal(fs.stats.reads, 0)
  assert.ok(!fs.entries.has(fs.home + '/smoke-dir'))
  return { terminalRef, sessionRef, fileRef, entryRef }
}

async function transfer(desktop, ai, fs, { fileRef, entryRef }) {
  const source = join(desktop.root, 'local-test-source.txt')
  const saved = join(desktop.root, 'local-test-destination.txt')
  writeFileSync(source, 'fixture-private-upload')
  writeFileSync(saved, 'old-data')
  await desktop.app.evaluate(
    ({ dialog }, fixture) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture.source] })
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: fixture.saved })
    },
    { source, saved }
  )
  await ai.send('我将选择一个上传文件，请让我核对后再上传。', function* () {
    yield op('upload', { fileRef, destination: '.' }, 'denied')
    return '已取消上传'
  })
  await ai.decide(/上传文件/, { accept: false })
  await ai.finish()
  assert.equal(fs.stats.writes, 0)
  await ai.send('在本机选择下载位置，再上传我选择的文件并查看进度。', function* () {
    const download = yield op('download', { fileRef, entryRef })
    assert.equal(download.data.completed, 1)
    const picked = yield op('upload', { fileRef, destination: '.', selectOnly: true })
    const upload = yield op('upload', {
      fileRef,
      destination: '.',
      selectionRef: picked.data.selectionRef
    })
    assert.equal(upload.data.completed, 1)
    const progress = yield op('progress', { fileRef, transferRef: upload.data.transferRef })
    assert.equal(progress.data.percent, 100)
    assert.equal(progress.data.state, 'ok')
    return '上传下载完成'
  })
  await ai.decide(/将覆盖/)
  await ai.card.getByText('上传文件', { exact: true }).waitFor()
  await picture(desktop.page, 'transfer')
  await ai.decide(/将新建/)
  await ai.finish()
  assert.equal(readFileSync(saved, 'utf8'), 'fixture-private-download')
  assert.equal(
    fs.entries.get(fs.home + '/local-test-source.txt').toString(),
    'fixture-private-upload'
  )
  assert.equal(fs.stats.reads, 1)
  assert.equal(fs.stats.writes, 1)
  console.log('[sftp] 实际 SFTP 下载、覆盖前确认、拒绝不写入、原生选择替身与进度核验通过')
}

async function closeDock(desktop, ai, fs, { fileRef, terminalRef }) {
  const openedChannels = fs.stats.opens
  await ai.send('收起停靠文件管理，再打开，保留当前位置。', function* () {
    yield op('navigate', { fileRef, to: 'path', path: 'docs' })
    yield op('close', { fileRef, mode: 'hide' })
    const next = yield op('open', { mode: 'dock', terminalRef })
    assert.equal(next.data.path, '~/docs')
    fileRef = next.data.fileRef
    return '文件位置已恢复'
  })
  await ai.finish()
  assert.equal(fs.stats.opens, openedChannels)
  await desktop.page
    .locator('.sftp-dock')
    .getByText('note.txt', { exact: true })
    .waitFor({ state: 'attached' })
  await ai.send('关闭文件管理，终端保持连接。', function* () {
    yield op('close', { fileRef, mode: 'close' })
    return '文件子系统已关闭'
  })
  await ai.decide(/关闭文件管理/)
  await ai.finish()
  await desktop.page.locator('.sftp-dock').waitFor({ state: 'detached' })
}

async function independent(desktop, ai, server, { sessionRef }) {
  const created = desktop.app.waitForEvent('window')
  await ai.send('登录演示文件机打开独立文件窗口，然后取消这次文件连接。', function* () {
    const attempt = yield op('open', { mode: 'window', sessionRef, wait: false })
    assert.ok(attempt.data.attemptRef)
    yield op('cancel_open', { attemptRef: attempt.data.attemptRef })
    return '已取消文件连接'
  })
  const files = await created
  await ai.finish()
  await files.locator('.login-dialog').waitFor({ state: 'hidden' })
  assert.equal(server.counts.auth, 1)
  let fileRef
  await ai.send('登录演示文件机，在独立窗口中打开文件管理。', function* () {
    const opened = yield op('open', { mode: 'window', sessionRef })
    fileRef = opened.data.fileRef
    assert.equal(opened.data.mode, 'window')
    return '独立文件窗口已打开'
  })
  async function authenticate() {
    const form = files.locator('.login-dialog')
    await form.getByPlaceholder('服务器登录用户名').fill(server.username)
    await form.locator('.ant-btn-primary').click()
    await form.locator('input[type=password]').fill(server.password)
    assert.equal(await files.locator('.hostkey-modal').count(), 0)
    await form.locator('.ant-btn-primary').click()
    await files.locator('.file-workspace').waitFor()
  }
  await authenticate()
  await ai.finish()
  assert.equal(server.counts.auth, 2)
  await picture(files, 'window')
  await ai.send('切换独立文件会话，离开文件管理。', function* () {
    const next = yield op('switch', { fileRef, sessionRef })
    yield op('close', { fileRef: next.data.fileRef, mode: 'close' })
    return '独立窗口已关闭'
  })
  await ai.decide(/切换文件会话/)
  await authenticate()
  await Promise.all([files.waitForEvent('close'), ai.decide(/关闭文件管理/)])
  await ai.finish()
  assert.equal(server.counts.auth, 3)
  assert.equal(server.counts.shell, 1)
  await assertTerminalContains(desktop.page, 'SFTP-TERMINAL-ALIVE')
  console.log('[sftp] 独立窗口取消、登录、切换、关闭及保留原终端通过')
}

await withDesktop(values.executable, async (desktop) => {
  const fs = fileSystem()
  const server = await startSsh((stream) => stream.write('SFTP-TERMINAL-ALIVE\r\n$ '), fs.serve)
  try {
    await createSession(desktop, server, label)
    await login(desktop, server)
    await withAssistant(desktop, async (ai) => {
      const context = await dock(desktop, ai, fs)
      await transfer(desktop, ai, fs, context)
      await closeDock(desktop, ai, fs, context)
      await independent(desktop, ai, server, context)
      assert.equal([...ai.invoked].filter((name) => name.startsWith('sftp.')).length, 12)
      const traffic = JSON.stringify(ai.requests)
      for (const secret of [
        server.password,
        'fixture-private-upload',
        'fixture-private-download',
        'local-test-source.txt',
        'local-test-destination.txt',
        'SFTP-TERMINAL-ALIVE'
      ]) {
        assert.ok(!traffic.includes(secret), '模型收到了本机选择或远端内容')
      }
      console.log(
        '[sftp] 12 项动作全部通过，未向模型发送用户选择的本机文件名、内容、口令或终端数据'
      )
    })
  } finally {
    await server.close()
  }
})
