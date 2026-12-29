import assert from 'node:assert/strict'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const { groupFeedEntries } = loadWeb('src/renderer/src/components/Ai/feed-groups.ts')
const { findMentionTrigger } = loadWeb('src/renderer/src/components/Ai/mention.ts')

const msg = (id, role, text) => ({ kind: 'message', id, role, text, at: 1 })
const step = (id, title = '执行终端命令') => ({
  kind: 'step',
  operationId: id,
  runId: 'run-1',
  tool: 'terminal',
  action: 'run',
  title,
  status: 'ok',
  summary: '命令执行完成',
  at: 1
})

test('交替出现的多轮思考摘要和工具调用合并为单一 process 折叠块并保序', () => {
  const entries = [
    msg('u1', 'user', '部署 nginx'),
    msg('t1', 'thinking', '先检查是否安装 docker'),
    step('s1', '执行终端命令'),
    msg('t2', 'thinking', '再拉取镜像'),
    step('s2', '执行终端命令'),
    msg('t3', 'thinking', '等待镜像拉取完成'),
    step('s3', '等待终端命令完成'),
    msg('a-blank', 'assistant', '   '),
    msg('t4', 'thinking', '整理结论'),
    msg('a1', 'assistant', '已完成部署。')
  ]

  const blocks = groupFeedEntries(entries)
  assert.equal(blocks.length, 3)
  assert.equal(blocks[0].kind, 'message')
  assert.equal(blocks[0].entry.id, 'u1')
  assert.equal(blocks[1].kind, 'process')
  assert.equal(blocks[1].items.length, 7)
  assert.deepEqual(
    blocks[1].items.map((item) => (item.kind === 'step' ? item.operationId : item.id)),
    ['t1', 's1', 't2', 's2', 't3', 's3', 't4']
  )
  assert.equal(blocks[2].kind, 'message')
  assert.equal(blocks[2].entry.id, 'a1')
})

test('纯单段思考且无工具调用保持独立 thinking 块', () => {
  const blocks = groupFeedEntries([
    msg('u1', 'user', '什么是 SSH 端口转发？'),
    msg('t1', 'thinking', '简洁解释本地、远程与动态转发。'),
    msg('a1', 'assistant', 'SSH 端口转发分为三种...')
  ])
  assert.equal(blocks.length, 3)
  assert.equal(blocks[1].kind, 'thinking')
  assert.equal(blocks[1].entry.text, '简洁解释本地、远程与动态转发。')
})

test('非空 assistant 正文正确分隔前后两个 process 块', () => {
  const blocks = groupFeedEntries([
    msg('u1', 'user', '分两步检查'),
    msg('t1', 'thinking', '第一步思考'),
    step('s1'),
    msg('a1', 'assistant', '第一步已完成，继续第二步。'),
    msg('t2', 'thinking', '第二步思考'),
    step('s2'),
    msg('a2', 'assistant', '全部完成。')
  ])
  assert.equal(blocks.length, 5)
  assert.equal(blocks[1].kind, 'process')
  assert.equal(blocks[2].kind, 'message')
  assert.equal(blocks[3].kind, 'process')
  assert.equal(blocks[4].kind, 'message')
})

test('findMentionTrigger 精确识别输入框中的 @ 触发与关键词过滤，不误触邮箱地址', () => {
  assert.deepEqual(findMentionTrigger('@', 1), { start: 0, end: 1, query: '' })
  assert.deepEqual(findMentionTrigger('重启 @nginx', 9), { start: 3, end: 9, query: 'nginx' })
  assert.equal(findMentionTrigger('发邮件到 root@server.com', 20), null)
  assert.equal(findMentionTrigger('@prod 重启服务', 10), null)
})
