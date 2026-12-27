/* eslint-disable @typescript-eslint/explicit-function-return-type */
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'

// 只接受按序的固定测试标记，不启动系统 Shell，不执行收到的任何文本。
const blockBytes = 16 * 1024
const chunk = Buffer.from(
  '\x1b[36m08:16:32\x1b[0m [worker] 收到测试数据 ' + 'a'.repeat(45) + '\r\n'
)

export function block(index) {
  const data = Buffer.alloc(blockBytes, 32)
  const prefix = `batch=${String(index).padStart(6, '0')}\r\n`
  data.write(prefix)
  let pos = prefix.length
  while (pos + chunk.length <= data.length - 2) {
    chunk.copy(data, pos)
    pos += chunk.length
  }
  data.write('\r\n', data.length - 2)
  return data
}

export async function listen(ssh, config) {
  const host = '127.0.0.1'
  let pair = ssh.utils.generateKeyPairSync('ed25519')
  for (let n = 0; n < 2 && ssh.utils.parseKey(pair.private) instanceof Error; n++)
    pair = ssh.utils.generateKeyPairSync('ed25519')
  const { private: key, public: publicKey } = pair
  const sent = createHash('sha256')
  const password = randomBytes(24).toString('hex')
  const server = new ssh.Server({ hostKeys: [key] })
  const delays = []
  server.maxConnections = 1
  let client
  server.on('connection', (connection, info) => {
    connection.on('error', (error) => console.error('回环服务端：', error.message))
    if (info.ip !== host || client) return connection.end()
    client = connection
    client.setNoDelay(true)
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'bench' && ctx.password === password) {
        ctx.accept()
      } else ctx.reject(['password'])
    })
    client.once('ready', () => {
      client.once('session', (accept) => {
        const session = accept()
        session.on('exec', (_, reject) => reject())
        session.on('subsystem', (_, reject) => reject())
        session.on('sftp', (_, reject) => reject())
        session.once('pty', (allow) => allow())
        session.once('shell', (allow) => runChannel(allow(), config, delays, sent))
      })
    })
  })
  server.listen(0, host)
  await once(server, 'listening')
  const { port, address } = server.address()
  if (address !== host || !port) throw new Error('回环监听地址不正确')
  const [algorithm, encoded] = publicKey.split(' ')
  return {
    port,
    delays,
    digest: () => sent.digest('hex'),
    password,
    hostLine: `[${host}]:${port} ${algorithm} ${encoded}\n`,
    close() {
      client?.end()
      server.close()
    }
  }
}

function runChannel(channel, config, delays, sent) {
  function write(data) {
    sent.update(data)
    return channel.write(data)
  }
  let running = false
  let next = 0
  let ended = false
  channel.on('error', (error) => console.error('回环通道：', error.message))
  channel.once('close', () => {
    ended = true
  })
  channel.on('data', (bytes) => {
    const marker = bytes.toString('utf8')
    if (!running && marker === 'START') {
      running = true
      void produce().catch((error) => {
        console.error('回环输出异常：', error.message)
        channel.close()
      })
    } else if (running && marker === `P${next};` && next < config.samples) {
      next++
      const arrived = performance.now()
      // 第一行专门显示回显，连续日志只在第 2 行以后的滚动区域内输出。
      const echo = () => {
        if (ended) return
        delays.push(performance.now() - arrived)
        write(`\x1b7\x1b[1;1H\x1b[2K${marker}\x1b8`)
      }
      if (config.delay) setTimeout(echo, config.delay)
      else echo()
    } else {
      channel.close()
    }
  })

  async function produce() {
    write('\x1b[2;28r\x1b[2;1HREADY;\r\n')
    const start = performance.now()
    for (let index = 0; index < config.blocks; index++) {
      if (ended) return
      if (!write(block(index))) await once(channel, 'drain')
      if (config.scenario === 'mixed') {
        const due = start + ((index + 1) * 1000) / (64 * config.rate)
        if (due > performance.now()) await delay(due - performance.now())
      }
    }
    if (ended) return
    if (config.scenario === 'burst') {
      sent.update('FINISH;\r\n')
      channel.end('FINISH;\r\n', () => channel.close())
    } else write('FINISH;\r\n')
  }
}
