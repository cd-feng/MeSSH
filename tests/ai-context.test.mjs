import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { loadWeb } from './load-web.mjs'

const { openStoreDatabase } = loadWeb('src/main/services/store-database.ts')
const { AiStore } = loadWeb('src/main/services/ai-store.ts')
const { AiRunService } = loadWeb('src/main/ai/run-service.ts')
const { ToolRegistry, ok } = loadWeb('src/main/ai/tools/registry.ts')
const {
  estimateTokens,
  fallbackContextFromEntries,
  fitContextMessages,
  parseContextMessages,
  sanitizeContextMessages,
  serializeContextMessages
} = loadWeb('src/main/ai/context-manager.ts')
const { startAiDraft, editAiDraft, aiChanged, aiChange, aiIssue } = loadWeb(
  'src/renderer/src/components/Settings/ai-settings.ts'
)

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'messh-ai-context-'))
  t.after(() => rmSync(home, { recursive: true }))
  return home
}

function withStore(home, run) {
  const db = openStoreDatabase(home)
  try {
    const store = new AiStore(db, {
      encrypt: () => assert.fail('不应改写密钥'),
      decrypt: () => assert.fail('不应读取密钥')
    })
    return run(store, db)
  } finally {
    db.close()
  }
}

test('最大上下文默认 1M，可校验、修改、持久化，旧库升级保留默认值和密文', (t) => {
  const home = temporaryHome(t)
  const saved = withStore(home, (store) => {
    const initial = startAiDraft(store.config())
    assert.equal(initial.value.maxContextTokens, 1_000_000)
    assert.equal(aiChanged(initial), false)
    assert.equal(aiIssue(initial, 'save'), undefined)

    const tooSmall = editAiDraft(initial, { maxContextTokens: 1024 })
    assert.match(aiIssue(tooSmall, 'save'), /最大上下文/)

    const updated = editAiDraft(initial, { maxContextTokens: 256_000 })
    assert.equal(aiChanged(updated), true)
    assert.equal(aiIssue(updated, 'save'), undefined)
    return store.save(aiChange(updated))
  })
  assert.equal(saved.maxContextTokens, 256_000)

  withStore(home, (store) => {
    assert.equal(store.config().maxContextTokens, 256_000)
    assert.equal(store.resolve().maxContextTokens, 256_000)
    // 旧版请求缺省 maxContextTokens 时保留现有设置
    const legacy = aiChange(startAiDraft(store.config()))
    delete legacy.maxContextTokens
    const afterLegacy = store.save(legacy)
    assert.equal(afterLegacy.maxContextTokens, 256_000)
    assert.throws(() => store.save({ ...afterLegacy, maxContextTokens: 100 }), /最大上下文长度无效/)
  })
})

test('Token 估算区分中英文；清洗剥离密钥、临时签名与未闭合工具调用', () => {
  const asciiTokens = estimateTokens('docker ps -a --format table')
  const cjkTokens = estimateTokens('请检查生产服务器上所有正在运行的容器日志')
  assert.ok(asciiTokens > 0 && asciiTokens < 20)
  assert.ok(cjkTokens >= 10)

  const cleaned = sanitizeContextMessages(
    [
      // 首条孤立 toolResult 应丢弃
      {
        role: 'toolResult',
        toolCallId: 'orphan',
        toolName: 'terminal',
        text: 'x',
        isError: false,
        timestamp: 1
      },
      { role: 'user', text: '检查 https://docs.example.com/a#messh-link-abc123', timestamp: 2 },
      {
        role: 'assistant',
        text: '执行检查',
        toolCalls: [
          { id: 'call-1', name: 'terminal', arguments: { action: 'run', command: 'docker ps' } },
          { id: 'call-unclosed', name: 'terminal', arguments: { action: 'run', command: 'ls' } }
        ],
        timestamp: 3
      },
      {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'terminal',
        text: 'secret-token-xyz nginx https://docs.example.com/b#messh-link-zzz',
        isError: false,
        timestamp: 4
      },
      { role: 'user', text: '继续', timestamp: 5 },
      { role: 'user', text: '补充一下', timestamp: 6 }
    ],
    'secret-token-xyz'
  )

  assert.equal(cleaned[0].role, 'user')
  assert.doesNotMatch(cleaned[0].text, /#messh-link-/)
  assert.equal(cleaned[1].role, 'assistant')
  assert.equal(cleaned[1].toolCalls.length, 1)
  assert.equal(cleaned[1].toolCalls[0].arguments.command, 'docker ps')
  assert.match(cleaned[1].toolCalls[0].id, /^tc\d{7}$/)
  assert.equal(cleaned[2].role, 'toolResult')
  assert.equal(cleaned[2].toolCallId, cleaned[1].toolCalls[0].id)
  assert.doesNotMatch(cleaned[2].text, /secret-token-xyz|#messh-link-/)
  // 相邻 user 自动合并
  assert.equal(cleaned[3].role, 'user')
  assert.match(cleaned[3].text, /继续[\s\S]*补充一下/)
})

test('按 maxContextTokens 先压缩旧工具输出，再按完整 toolCall+toolResult 原子组裁剪', () => {
  const bigOutput = 'LINE-START ' + 'a'.repeat(5000) + ' LINE-END'
  const history = [
    { role: 'user', text: '第1轮：查日志', timestamp: 1 },
    {
      role: 'assistant',
      toolCalls: [
        { id: 'tc0000001', name: 'terminal', arguments: { action: 'run', command: 'cat app.log' } }
      ],
      timestamp: 2
    },
    {
      role: 'toolResult',
      toolCallId: 'tc0000001',
      toolName: 'terminal',
      text: bigOutput,
      isError: false,
      timestamp: 3
    },
    { role: 'assistant', text: '第1轮结论：正常', timestamp: 4 },
    { role: 'user', text: '第2轮：查磁盘', timestamp: 5 },
    {
      role: 'assistant',
      toolCalls: [
        { id: 'tc0000002', name: 'terminal', arguments: { action: 'run', command: 'df -h' } }
      ],
      timestamp: 6
    },
    {
      role: 'toolResult',
      toolCallId: 'tc0000002',
      toolName: 'terminal',
      text: '/dev/sda1 40% /',
      isError: false,
      timestamp: 7
    },
    { role: 'assistant', text: '第2轮结论：剩余60%', timestamp: 8 }
  ]

  // 预算充足：原样保留完整大输出
  const full = fitContextMessages(history, 1_000_000)
  assert.equal(full.length, history.length)
  assert.equal(full[2].text, bigOutput)

  // 中等预算：第1轮大输出被头尾压缩，但所有轮次与配对完整保留
  const compressed = fitContextMessages(history, 900)
  assert.equal(compressed.length, history.length)
  assert.match(compressed[2].text, /LINE-START/)
  assert.match(compressed[2].text, /LINE-END/)
  assert.match(compressed[2].text, /已按上下文窗口上限省略/)

  // 紧预算：淘汰第1轮整组，绝不留下孤立 toolResult，且以第2轮 user 开头
  const trimmed = fitContextMessages(history, 150)
  assert.equal(trimmed[0].role, 'user')
  assert.equal(trimmed[0].text, '第2轮：查磁盘')
  assert.equal(trimmed[1].role, 'assistant')
  assert.equal(trimmed[2].role, 'toolResult')
  assert.equal(trimmed[2].toolCallId, trimmed[1].toolCalls[0].id)
})

test('AiRunService 完整持久化思考内容、工具源输出与跨轮模型上下文，空 thinking_end 不丢失思考', async (t) => {
  const home = temporaryHome(t)
  const db = openStoreDatabase(home)
  t.after(() => db.close())
  const store = new AiStore(db, {
    encrypt: () => assert.fail('不应改写密钥'),
    decrypt: () => assert.fail('不应读取密钥')
  })

  const receivedHistories = []
  let round = 0
  const service = new AiRunService({
    config: () => ({
      enabled: true,
      protocol: 'openai-completions',
      baseUrl: 'https://model.example/v1',
      model: 'test-model',
      reasoning: 'default',
      mode: 'full',
      confirmCommands: [],
      readOnlyCommands: [],
      streamRetries: 0,
      maxContextTokens: 1_000_000,
      webEnabled: false,
      webSearchEngine: 'bing',
      auth: 'none',
      allowInsecureHttp: false
    }),
    terminals: {
      claimTerminal: () => true,
      releaseTerminal: () => {},
      interruptTerminal: () => false
    },
    tools: new ToolRegistry({
      demo: {
        description: '测试工具',
        actions: {
          check: {
            title: '检查容器',
            access: 'read',
            run: () => ok('命令执行完成', { output: 'CONTAINER_ID=nginx-prod-01 STATUS=Up' })
          }
        }
      }
    }),
    publish: () => {},
    ui: async () => [],
    audit: () => {},
    loadConversations: () => store.listConversations(),
    loadConversationContexts: () => store.listConversationContexts(),
    saveConversation: (conv, ctx) => store.saveConversation(conv, ctx),
    deleteConversation: (id) => store.deleteConversation(id),
    clearConversations: () => store.clearConversations(),
    invoke: async (options) => {
      round++
      receivedHistories.push(options.history)
      if (round === 1) {
        // 模拟流式思考，但 thinking_end 不带 content（done: true），验证不会清空已流出的思考文本
        options.onThinking?.({ index: 0, delta: '先检查容器状态，确认 nginx 实例名称。' })
        options.onThinking?.({ index: 0, done: true })
        const demoTool = options.tools.find((item) => item.name === 'demo')
        const toolResultText = await demoTool.execute({ action: 'check' }, options.signal, 'c-1')
        const contextMessages = [
          { role: 'user', text: options.prompt, timestamp: 10 },
          {
            role: 'assistant',
            toolCalls: [{ id: 'c-1', name: 'demo', arguments: { action: 'check' } }],
            timestamp: 11
          },
          {
            role: 'toolResult',
            toolCallId: 'c-1',
            toolName: 'demo',
            text: toolResultText,
            isError: false,
            timestamp: 12
          },
          { role: 'assistant', text: '发现运行中的容器。', timestamp: 13 }
        ]
        options.onContextUpdate?.(contextMessages)
        options.onText?.('发现运行中的容器。')
        return { text: '发现运行中的容器。', turns: 2, toolCalls: 1, contextMessages }
      }
      options.onText?.('容器名称是 nginx-prod-01。')
      return { text: '容器名称是 nginx-prod-01。', turns: 1, toolCalls: 0 }
    }
  })

  const convId = service.start({ text: '查一下容器' })
  await nextTurn()
  await nextTurn()

  // 验证第1轮持久化结果：完整思考文本、工具源输出、独立 context 列均完整落盘
  const persistedConvs = store.listConversations()
  assert.equal(persistedConvs.length, 1)
  const thinkingEntry = persistedConvs[0].entries.find(
    (e) => e.kind === 'message' && e.role === 'thinking'
  )
  assert.ok(thinkingEntry)
  assert.equal(thinkingEntry.text, '先检查容器状态，确认 nginx 实例名称。')
  const stepEntry = persistedConvs[0].entries.find((e) => e.kind === 'step')
  assert.ok(stepEntry)
  assert.match(stepEntry.output, /nginx-prod-01/)

  const persistedContexts = store.listConversationContexts()
  const parsedCtx = parseContextMessages(persistedContexts.get(convId))
  assert.ok(parsedCtx && parsedCtx.length === 4)
  assert.equal(parsedCtx[1].toolCalls[0].name, 'demo')
  assert.match(parsedCtx[2].text, /nginx-prod-01/)

  // 模拟重启后新建 AiRunService，从 SQLite 重新加载对话与上下文进行第 2 轮提问
  const reloaded = new AiRunService({
    config: () => ({
      enabled: true,
      protocol: 'openai-completions',
      baseUrl: 'https://model.example/v1',
      model: 'test-model',
      reasoning: 'default',
      mode: 'full',
      confirmCommands: [],
      readOnlyCommands: [],
      streamRetries: 0,
      maxContextTokens: 1_000_000,
      webEnabled: false,
      webSearchEngine: 'bing',
      auth: 'none',
      allowInsecureHttp: false
    }),
    terminals: {
      claimTerminal: () => true,
      releaseTerminal: () => {},
      interruptTerminal: () => false
    },
    tools: new ToolRegistry({}),
    publish: () => {},
    ui: async () => [],
    audit: () => {},
    loadConversations: () => store.listConversations(),
    loadConversationContexts: () => store.listConversationContexts(),
    saveConversation: (conv, ctx) => store.saveConversation(conv, ctx),
    deleteConversation: (id) => store.deleteConversation(id),
    clearConversations: () => store.clearConversations(),
    invoke: async (options) => {
      receivedHistories.push(options.history)
      options.onText?.('容器名称是 nginx-prod-01。')
      return { text: '容器名称是 nginx-prod-01。', turns: 1, toolCalls: 0 }
    }
  })

  reloaded.start({ conversationId: convId, text: '刚才那个容器叫什么名字？' })
  await nextTurn()
  await nextTurn()

  // 第 2 轮发送给模型的历史必须完整包含第 1 轮真实工具调用参数和 nginx-prod-01 源输出
  const secondHistory = receivedHistories.at(-1)
  assert.equal(secondHistory.length, 4)
  assert.equal(secondHistory[1].role, 'assistant')
  assert.deepEqual(secondHistory[1].toolCalls[0].arguments, { action: 'check' })
  assert.equal(secondHistory[2].role, 'toolResult')
  assert.match(secondHistory[2].text, /nginx-prod-01/)

  // 降级兼容测试：旧对话无 context 时仍保留命令 detail 与 output
  const fallback = fallbackContextFromEntries(persistedConvs[0].entries, () => '')
  assert.equal(fallback[0].role, 'user')
  assert.match(fallback[1].text, /nginx-prod-01/)

  // 序列化保护测试
  const serialized = serializeContextMessages(parsedCtx, 1_000_000)
  assert.ok(parseContextMessages(serialized).length === 4)
})

test('最大工具调用次数默认 100，可校验、持久化并在运行时生效', (t) => {
  const home = temporaryHome(t)
  const saved = withStore(home, (store) => {
    const initial = startAiDraft(store.config())
    assert.equal(initial.value.maxToolCalls, 100)
    assert.equal(aiChanged(initial), false)
    assert.equal(aiIssue(initial, 'save'), undefined)

    const tooLow = editAiDraft(initial, { maxToolCalls: 0 })
    assert.match(aiIssue(tooLow, 'save'), /最大工具调用次数/)
    const tooHigh = editAiDraft(initial, { maxToolCalls: 999 })
    assert.match(aiIssue(tooHigh, 'save'), /最大工具调用次数/)

    const updated = editAiDraft(initial, { maxToolCalls: 180 })
    assert.equal(aiChanged(updated), true)
    assert.equal(aiIssue(updated, 'save'), undefined)
    return store.save(aiChange(updated))
  })
  assert.equal(saved.maxToolCalls, 180)

  withStore(home, (store) => {
    assert.equal(store.config().maxToolCalls, 180)
    assert.equal(store.resolve().maxToolCalls, 180)
    const legacy = aiChange(startAiDraft(store.config()))
    delete legacy.maxToolCalls
    const afterLegacy = store.save(legacy)
    assert.equal(afterLegacy.maxToolCalls, 180)
    assert.throws(() => store.save({ ...afterLegacy, maxToolCalls: 0 }), /最大工具调用次数无效/)
  })
})

test('方案 A 有效窗口、手动压缩与 95% 自动压缩完整闭环', async (t) => {
  const home = temporaryHome(t)
  const db = openStoreDatabase(home)
  t.after(() => db.close())
  const store = new AiStore(db, {
    encrypt: () => assert.fail('不应写入密钥'),
    decrypt: () => assert.fail('不应读取密钥')
  })

  const invoked = []
  const baseConfig = () => ({
    enabled: true,
    protocol: 'openai-responses',
    baseUrl: 'https://model.example/v1',
    model: 'gpt-4o',
    reasoning: 'high',
    mode: 'full',
    confirmCommands: [],
    readOnlyCommands: [],
    streamRetries: 0,
    maxContextTokens: 1_000_000,
    maxToolCalls: 150,
    webEnabled: false,
    webSearchEngine: 'bing',
    auth: 'none',
    allowInsecureHttp: false
  })

  const service = new AiRunService({
    config: baseConfig,
    // 方案 A：虽然设置里是 1M，但模拟模型真实窗口只有 10000，应按 min(1M, 10000) = 10000 计算。
    modelWindow: () => 10_000,
    terminals: {
      claimTerminal: () => true,
      releaseTerminal: () => {},
      interruptTerminal: () => false
    },
    tools: new ToolRegistry({}),
    publish: () => {},
    ui: async () => [],
    audit: () => {},
    loadConversations: () => store.listConversations(),
    loadConversationContexts: () => store.listConversationContexts(),
    saveConversation: (conv, ctx) => store.saveConversation(conv, ctx),
    deleteConversation: (id) => store.deleteConversation(id),
    clearConversations: () => store.clearConversations(),
    invoke: async (options) => {
      invoked.push({
        isCompact: options.tools?.length === 0 && options.maxToolCalls === 0,
        reasoning: options.config.reasoning,
        maxToolCalls: options.maxToolCalls,
        maxTurns: options.maxTurns,
        historyLen: options.history?.length ?? 0,
        prompt: options.prompt
      })
      if (options.tools?.length === 0 && options.maxToolCalls === 0) {
        return {
          text: '- 目标主机：prod-01\n- 已确认目录：/opt/app\n- 待办：重启 nginx',
          turns: 1,
          toolCalls: 0
        }
      }
      const reply = '排查完成：' + '详细日志输出内容。'.repeat(120)
      options.onText?.(reply)
      return {
        text: reply,
        turns: 1,
        toolCalls: 0,
        contextMessages: [
          ...(options.history ?? []),
          { role: 'user', text: options.prompt, timestamp: Date.now() },
          { role: 'assistant', text: reply, timestamp: Date.now() + 1 }
        ]
      }
    }
  })

  // 第 1 轮对话：验证 maxToolCalls 配置传递与方案 A 有效窗口计算
  const convId = service.start({ text: '检查 prod-01 上的 /opt/app 配置' })
  await nextTurn()
  await nextTurn()
  assert.equal(invoked.length, 1)
  assert.equal(invoked[0].maxToolCalls, 150)
  assert.ok(invoked[0].maxTurns >= 150)

  const stateAfterTurn1 = service.state()
  const usage1 = stateAfterTurn1.conversations[0].contextUsage
  assert.equal(usage1.maxTokens, 10_000)
  assert.equal(usage1.modelWindow, 10_000)
  assert.ok(usage1.usedTokens > 0 && usage1.ratio > 0)

  // 手动压缩会话：无工具、采用所有模型兼容的 default 推理档位、保留原 UI 记录并插入 compact 折叠项、降低上下文占用
  await service.compact(convId)
  assert.equal(invoked.length, 2)
  assert.equal(invoked[1].isCompact, true)
  assert.equal(invoked[1].reasoning, 'default')
  // 刚刚压缩完且无新消息时，拒绝重复压缩
  await assert.rejects(() => service.compact(convId), /刚刚完成压缩/)

  const stateAfterManualCompact = service.state()
  const convAfterManual = stateAfterManualCompact.conversations[0]
  const compactEntry = convAfterManual.entries.find(
    (e) => e.kind === 'message' && e.role === 'compact'
  )
  assert.ok(compactEntry)
  assert.equal(compactEntry.compact.automatic, false)
  assert.match(compactEntry.text, /prod-01/)
  assert.ok(convAfterManual.contextUsage.usedTokens < usage1.usedTokens)

  // 验证 compact 条目持久化到 SQLite 后可正常重载
  const persisted = store.listConversations()
  const persistedCompact = persisted[0].entries.find(
    (e) => e.kind === 'message' && e.role === 'compact'
  )
  assert.ok(persistedCompact && persistedCompact.compact?.automatic === false)

  // 触发 95% 自动压缩：发一条较长的新消息使 (当前已用 + 本轮输入) / 10000 >= 0.95
  service.start({ conversationId: convId, text: '继续分析以下大段日志：' + 'ERROR '.repeat(4500) })
  await nextTurn()
  await nextTurn()
  await nextTurn()

  // 应当先自动触发一次压缩调用（tools=[]），再执行本轮正式问答
  assert.equal(invoked.length, 4)
  assert.equal(invoked[2].isCompact, true)
  assert.equal(invoked[3].isCompact, false)
  const finalEntries = service.state().conversations[0].entries
  const autoCompacts = finalEntries.filter(
    (e) => e.kind === 'message' && e.role === 'compact' && e.compact?.automatic === true
  )
  assert.equal(autoCompacts.length, 1)
  // 自动压缩分割条应插入在本轮新用户消息之前
  const autoIdx = finalEntries.indexOf(autoCompacts[0])
  assert.equal(finalEntries[autoIdx + 1]?.kind, 'message')
  assert.equal(finalEntries[autoIdx + 1]?.role, 'user')
})

test('流式推送走轻量 entryPatch 增量且不重复触发敏感配置解密', async () => {
  let resolveConfigCalls = 0
  let publicConfigCalls = 0
  const fullPublishes = []
  const deltas = []

  const cfg = {
    enabled: true,
    protocol: 'openai-completions',
    baseUrl: 'https://model.example/v1',
    model: 'test-model',
    reasoning: 'default',
    mode: 'readonly',
    confirmCommands: [],
    readOnlyCommands: [],
    streamRetries: 0,
    maxContextTokens: 200_000,
    maxToolCalls: 100,
    webEnabled: false,
    webSearchEngine: 'bing',
    auth: 'none',
    allowInsecureHttp: false
  }

  let releaseTurn
  const service = new AiRunService({
    config: () => {
      resolveConfigCalls++
      return cfg
    },
    publicConfig: () => {
      publicConfigCalls++
      return cfg
    },
    terminals: {
      claimTerminal: () => true,
      releaseTerminal: () => {},
      interruptTerminal: () => false
    },
    tools: new ToolRegistry({}),
    publish: (state) => fullPublishes.push(state),
    publishDelta: (delta) => deltas.push(delta),
    ui: async () => [],
    audit: () => {},
    invoke: async (options) => {
      options.onText?.('第一段输出')
      options.onText?.('第二段输出')
      await new Promise((resolve) => {
        releaseTurn = resolve
      })
      return { text: '第一段输出第二段输出', turns: 1, toolCalls: 0 }
    }
  })

  service.start({ text: '流式测试' })
  // start() 仅调用一次 config() 解析，流式 120ms 增量期间绝不再次调用 config() 或 publicConfig()
  await new Promise((resolve) => setTimeout(resolve, 180))
  assert.equal(resolveConfigCalls, 1)
  assert.equal(publicConfigCalls, 0)
  assert.ok(deltas.length >= 1)
  assert.equal(deltas[0].kind, 'delta')
  assert.equal(deltas[0].entryPatch?.entry.kind, 'message')
  assert.equal(deltas[0].entryPatch?.entry.text, '第一段输出第二段输出')
  assert.equal(deltas[0].conversation, undefined)

  releaseTurn()
  await nextTurn()
  await nextTurn()
  assert.equal(resolveConfigCalls, 1)
  assert.ok(fullPublishes.length >= 2)
})
