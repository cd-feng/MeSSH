import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { loadWeb } from './load-web.mjs'

const {
  METRICS_BEGIN_MARKER,
  METRICS_END_MARKER,
  METRICS_LOAD_MARKER,
  METRICS_MEM_MARKER,
  METRICS_NET_MARKER,
  METRICS_UNSUPPORTED_MARKER,
  ServerMetricsStreamParser,
  buildServerMetricsCommand,
  isVirtualInterface
} = loadWeb('src/main/services/server-metrics-parser.ts')
const { ServerMetricsService } = loadWeb('src/main/services/server-metrics.service.ts')
const { StoreService } = loadWeb('src/main/services/store.service.ts')

function makeSampleFrame({
  cpuLine,
  cores = 4,
  memLines,
  netLines,
  loadLine = '0.42 0.35 0.28 1/240 12345'
}) {
  const coreLines = Array.from({ length: cores }, (_, i) => `cpu${i} 10 0 10 100 0 0 0 0 0 0`).join(
    '\n'
  )
  return [
    METRICS_BEGIN_MARKER,
    cpuLine,
    coreLines,
    METRICS_MEM_MARKER,
    ...memLines,
    METRICS_NET_MARKER,
    'Inter-|   Receive                                                |  Transmit',
    ' face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed',
    ...netLines,
    METRICS_LOAD_MARKER,
    loadLine,
    METRICS_END_MARKER
  ].join('\n')
}

function createFakeChannel() {
  const ch = new EventEmitter()
  ch.stderr = new EventEmitter()
  ch.signals = []
  ch.closed = false
  ch.destroyed = false
  ch.signal = (sig) => ch.signals.push(sig)
  ch.close = () => {
    ch.closed = true
  }
  ch.destroy = () => {
    ch.destroyed = true
  }
  return ch
}

test('过滤 lo 与 Docker/容器虚拟网卡，并正确计算 CPU、内存、负载与真实网速差值', () => {
  assert.equal(isVirtualInterface('lo'), true)
  assert.equal(isVirtualInterface('docker0'), true)
  assert.equal(isVirtualInterface('br-9f8e7d6c'), true)
  assert.equal(isVirtualInterface('veth123abc'), true)
  assert.equal(isVirtualInterface('eth0'), false)
  assert.equal(isVirtualInterface('ens33'), false)

  let clock = 10_000
  const snapshots = []
  let unsupported = 0
  const parser = new ServerMetricsStreamParser('sess-1', {
    now: () => clock,
    onSnapshot: (s) => snapshots.push(s),
    onUnsupported: () => unsupported++
  })

  const frame1 = makeSampleFrame({
    cpuLine: 'cpu  1000 0 500 8000 500 0 0 0 0 0',
    cores: 4,
    memLines: [
      'MemTotal:       8388608 kB',
      'MemFree:        1048576 kB',
      'MemAvailable:   4194304 kB',
      'Buffers:         524288 kB',
      'Cached:         2097152 kB'
    ],
    netLines: [
      '    lo: 999999 10 0 0 0 0 0 0 999999 10 0 0 0 0 0 0',
      'docker0: 500000 10 0 0 0 0 0 0 500000 10 0 0 0 0 0 0',
      'vethab12: 500000 10 0 0 0 0 0 0 500000 10 0 0 0 0 0 0',
      '  eth0: 1000000 10 0 0 0 0 0 0 2000000 10 0 0 0 0 0 0'
    ]
  })

  // 模拟登录横幅噪声 + 拆包输入
  const noisy = `Welcome to Ubuntu\n${frame1}\n`
  parser.push(Buffer.from(noisy.slice(0, 35)))
  parser.push(Buffer.from(noisy.slice(35)))

  assert.equal(unsupported, 0)
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].status, 'ready')
  assert.equal(snapshots[0].cpuPercent, undefined)
  assert.equal(snapshots[0].cpuCores, 4)
  assert.equal(snapshots[0].memPercent, 50)
  assert.equal(snapshots[0].memTotalBytes, 8388608 * 1024)
  assert.equal(snapshots[0].memUsedBytes, 4194304 * 1024)
  assert.deepEqual(snapshots[0].loadAvg, [0.42, 0.35, 0.28])
  assert.deepEqual(snapshots[0].interfaces, ['eth0'])
  assert.equal(snapshots[0].rxBytesPerSec, undefined)

  // 1 秒后的第二帧：total +1000（busy +250, idle +750）=> CPU 25.0%
  // eth0 rx +20480, tx +10240；docker0/veth 流量暴涨不应导致翻倍
  clock = 11_000
  const frame2 = makeSampleFrame({
    cpuLine: 'cpu  1200 0 550 8750 500 0 0 0 0 0',
    cores: 4,
    memLines: [
      'MemTotal:       8388608 kB',
      'MemFree:        1048576 kB',
      'MemAvailable:   2097152 kB'
    ],
    netLines: [
      '    lo: 9999999 10 0 0 0 0 0 0 9999999 10 0 0 0 0 0 0',
      'docker0: 9999999 10 0 0 0 0 0 0 9999999 10 0 0 0 0 0 0',
      'vethab12: 9999999 10 0 0 0 0 0 0 9999999 10 0 0 0 0 0 0',
      '  eth0: 1020480 10 0 0 0 0 0 0 2010240 10 0 0 0 0 0 0'
    ]
  })
  parser.push(Buffer.from(frame2))

  assert.equal(snapshots.length, 2)
  assert.equal(snapshots[1].cpuPercent, 25)
  assert.equal(snapshots[1].memPercent, 75)
  assert.equal(snapshots[1].rxBytesPerSec, 20480)
  assert.equal(snapshots[1].txBytesPerSec, 10240)
})

test('老内核缺少 MemAvailable 时自动回退为 MemFree+Buffers+Cached+SReclaimable', () => {
  const snapshots = []
  const parser = new ServerMetricsStreamParser('sess-old', {
    now: () => 5_000,
    onSnapshot: (s) => snapshots.push(s),
    onUnsupported: () => assert.fail('不应触发 unsupported')
  })
  parser.push(
    makeSampleFrame({
      cpuLine: 'cpu 100 0 100 800',
      cores: 2,
      memLines: [
        'MemTotal:       1000000 kB',
        'MemFree:         200000 kB',
        'Buffers:         100000 kB',
        'Cached:          250000 kB',
        'SReclaimable:     50000 kB'
      ],
      netLines: ['  eth0: 100 1 0 0 0 0 0 0 200 1 0 0 0 0 0 0']
    })
  )
  assert.equal(snapshots.length, 1)
  assert.equal(snapshots[0].memPercent, 40)
  assert.equal(snapshots[0].memUsedBytes, 400000 * 1024)
})

test('识别非 Linux 主机输出并通知 unsupported', () => {
  let unsupported = 0
  const parser = new ServerMetricsStreamParser('sess-win', {
    onSnapshot: () => assert.fail('不应产出监控快照'),
    onUnsupported: () => unsupported++
  })
  parser.push(`${METRICS_UNSUPPORTED_MARKER}\n`)
  assert.equal(unsupported, 1)
})

test('ServerMetricsService 仅监控当前活动可见标签，切换/最小化/关闭设置立即释放通道，并缓存不支持主机', async () => {
  const opened = []
  const emitted = []
  const connected = new Set(['s1', 's2', 's3'])
  const channels = new Map()

  const service = new ServerMetricsService({
    transport: {
      isConnected: (id) => connected.has(id),
      openMonitorExec: async (id, cmd) => {
        opened.push({ id, cmd })
        if (id === 's3') return null
        const ch = createFakeChannel()
        channels.set(id, ch)
        return ch
      }
    },
    emit: (snapshot) => emitted.push(snapshot),
    enabled: true,
    intervalSec: 1,
    firstFrameTimeoutMs: 500
  })

  // 1. 启动 s1，默认 1 秒间隔
  service.setActiveSession('s1')
  await Promise.resolve()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].id, 's1')
  assert.ok(opened[0].cmd.includes('sleep 1'))
  const ch1 = channels.get('s1')
  ch1.emit(
    'data',
    Buffer.from(
      makeSampleFrame({
        cpuLine: 'cpu 100 0 100 800 0 0 0 0',
        memLines: ['MemTotal: 1000 kB', 'MemAvailable: 500 kB'],
        netLines: ['  eth0: 100 1 0 0 0 0 0 0 100 1 0 0 0 0 0 0']
      })
    )
  )
  assert.equal(emitted.at(-1).status, 'ready')

  // 2. 切到 s2，立刻关掉 s1 通道
  service.setActiveSession('s2')
  await Promise.resolve()
  assert.equal(ch1.closed, true)
  assert.equal(ch1.destroyed, true)
  assert.equal(opened.length, 2)
  assert.equal(opened[1].id, 's2')
  const ch2 = channels.get('s2')

  // 3. 最小化窗口 -> 暂停并关闭通道；恢复后重开
  service.setWindowVisible(false)
  assert.equal(ch2.closed, true)
  service.setWindowVisible(true)
  await Promise.resolve()
  assert.equal(opened.length, 3)
  assert.equal(opened[2].id, 's2')

  // 4. 修改刷新间隔为 2 秒 -> 重建通道使用 sleep 2
  service.updateConfig(true, 2)
  await Promise.resolve()
  assert.equal(opened.length, 4)
  assert.ok(opened[3].cmd.includes('sleep 2'))

  // 5. 关闭监控 -> 立刻释放并通知 disabled
  service.updateConfig(false, 2)
  assert.equal(emitted.at(-1).status, 'disabled')
  service.updateConfig(true, 1)
  await Promise.resolve()

  // 6. s3 exec 失败 -> 标记 unsupported，切走再切回不再重复探测
  service.setActiveSession('s3')
  await Promise.resolve()
  assert.equal(emitted.at(-1).status, 'unsupported')
  const countBefore = opened.length
  service.setActiveSession('s1')
  await Promise.resolve()
  service.setActiveSession('s3')
  await Promise.resolve()
  assert.equal(opened.length, countBefore + 1) // 仅重开了 s1，未重开 s3
  assert.equal(emitted.at(-1).status, 'unsupported')

  // 7. s3 断开重连后清理不支持缓存
  service.handleSessionEnded('s3')
  service.dispose()
})

test('buildServerMetricsCommand 对异常间隔参数安全回退为 1 秒并通过真实 sh 语法校验', () => {
  const cmd1 = buildServerMetricsCommand(1)
  assert.ok(cmd1.includes('sleep 1'))
  assert.ok(buildServerMetricsCommand(2).includes('sleep 2'))
  assert.ok(buildServerMetricsCommand(5).includes('sleep 5'))
  assert.ok(buildServerMetricsCommand(999).includes('sleep 1'))
  if (process.platform !== 'win32') {
    // 直接交给系统 /bin/sh -n 做真实语法检查，防止分号或引号错误导致远端立即退出。
    execFileSync('/bin/sh', ['-n', '-c', cmd1])
    // 提取 sh -c '...' 内部脚本也做一次原生语法校验。
    const inner = cmd1.slice("sh -c '".length, -1)
    execFileSync('/bin/sh', ['-n', '-c', inner])
  }
})

test('StoreService 正确持久化 serverMonitorEnabled 与 serverMonitorInterval', () => {
  const dir = mkdtempSync(join(tmpdir(), 'messh-metrics-store-'))
  const fakeSafeStorage = {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => ''
  }
  const store = new StoreService(dir, fakeSafeStorage)
  try {
    store.updateSettings({ serverMonitorEnabled: false, serverMonitorInterval: 5 })
    const saved = store.getSettings()
    assert.equal(saved.serverMonitorEnabled, false)
    assert.equal(saved.serverMonitorInterval, 5)

    store.updateSettings({ serverMonitorEnabled: true, serverMonitorInterval: 2 })
    const updated = store.getSettings()
    assert.equal(updated.serverMonitorEnabled, true)
    assert.equal(updated.serverMonitorInterval, 2)
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
