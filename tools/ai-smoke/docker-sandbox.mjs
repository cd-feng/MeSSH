/* eslint-disable @typescript-eslint/explicit-function-return-type -- 仅供 Windows + WSL Ubuntu 的临时隔离验收。 */
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { loadProtocol } from './protocol.mjs'

// 只下载 Docker 官方静态二进制。摘要取自同版 .tgz.sha256，下载后和 WSL 解包前各核对一次。
const SHA256 = '6813af07af22b513006ef8c5a06ce9de8e19342274fdd300999ebd11ef5501d9'
const SIZE = 78853339
const exec = promisify(execFile)

async function enginePackage() {
  // 反复验收可复用同一份官方归档。始终核对固定版本的字节数和 SHA-256。
  const local = process.env.MESSH_TEST_DOCKER_ARCHIVE
  const bytes = local ? await readFile(local) : await downloadEngine()
  assert.equal(bytes.length, SIZE)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), SHA256)
  return bytes
}

async function downloadEngine() {
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Net.Http
$handler = [System.Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$http = [System.Net.Http.HttpClient]::new($handler)
$http.Timeout = [TimeSpan]::FromSeconds(180)
$bytes = $http.GetByteArrayAsync('https://download.docker.com/linux/static/stable/x86_64/docker-29.10.2.tgz').GetAwaiter().GetResult()
[Console]::OpenStandardOutput().Write($bytes,0,$bytes.Length)
`
  const { stdout } = await exec(
    'powershell.exe',
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'buffer', maxBuffer: SIZE + 1024, timeout: 190_000, windowsHide: true }
  )
  return stdout
}

// 外层进程只负责创建与回收本次目录。挂载发生在子进程的私有命名空间，退出后才清理。
const supervisor = String.raw`
set -euo pipefail
umask 077
uid=$1
gid=$2
size=$3
hash=$4
worker=$5
[[ "$uid" =~ ^[1-9][0-9]*$ && "$gid" =~ ^[1-9][0-9]*$ && "$(uname -m)" = x86_64 ]]
root=$(mktemp -d /tmp/messh-docker-XXXXXXXXXXXX)
name=$(basename "$root")
cg=/sys/fs/cgroup/$name
cleanup() {
  code=$?
  if [[ "$(realpath -e "$root")" != "$root" || ! "$root" =~ ^/tmp/messh-docker-[a-zA-Z0-9]{12}$ ]]; then exit 2; fi
  if (( code != 0 )) && [[ -f "$root/engine.log" ]]; then tail -8 "$root/engine.log" >&2; fi
  if [[ -f "$root/owns-cgroup" && -d "$cg" && "$(realpath -e "$cg")" = "$cg" ]]; then
    find "$cg" -depth -type d -exec rmdir -- {} \;
  fi
  rm -rf --one-file-system -- "$root"
  if [[ -e "$root" || -e "$cg" ]]; then echo '临时资源未完全释放' >&2; exit 2; fi
}
trap cleanup EXIT
cd "$root"
head -c "$size" > engine.tgz
printf '%s  engine.tgz\n' "$hash" | sha256sum --check --quiet
tar -xzf engine.tgz --no-same-owner --no-same-permissions
rm engine.tgz
mkdir "$cg"
touch "$root/owns-cgroup"
mkdir -m 700 home home/.docker
chown "$uid:$gid" home home/.docker
mkdir -m 755 bin run
install -m 755 docker/docker bin/docker
chgrp "$gid" "$root"
chmod 710 "$root"
export HOME=$root/home HISTFILE=/dev/null INPUTRC=/dev/null
(
  echo "$BASHPID" > "$cg/cgroup.procs"
  exec timeout -k 15s 900s unshare --mount --cgroup --pid --fork --kill-child --uts --ipc --net --mount-proc --propagation private \
    /bin/bash --noprofile --norc -c "$worker" fixture "$root" "$uid" "$gid" "$name"
)
`

// 独立根目录、PID、网络、挂载和 IPC。CLI 显式指向唯一测试套接字，绝不连接默认 daemon。
const worker = String.raw`
set -euo pipefail
root=$1
uid=$2
gid=$3
name=$4
jail=$root/server
socket=$root/run/engine.sock
export DOCKER_HOST=unix://$socket DOCKER_CONFIG=$root/client
mkdir -m 700 "$DOCKER_CONFIG" "$jail"
mount --bind "$jail" "$jail"
mkdir -p "$jail"/{usr,docker,proc,sys,dev,run,tmp,etc,root,var/lib} "$jail$root/run"
for path in bin sbin lib lib64; do ln -s "usr/$path" "$jail/$path"; done
ln -s /run "$jail/var/run"
readonly_mount() {
  mount --bind "$1" "$2"
  mount -o remount,bind,ro "$2"
}
readonly_mount /usr "$jail/usr"
readonly_mount "$root/docker" "$jail/docker"
mount --bind /proc "$jail/proc"
mount -t sysfs -o ro sysfs "$jail/sys"
mount -t cgroup2 -o nosuid,nodev,noexec cgroup2 "$jail/sys/fs/cgroup"
for item in null zero full random urandom tty; do
  touch "$jail/dev/$item"
  mount --bind "/dev/$item" "$jail/dev/$item"
done
ln -s /proc/self/fd "$jail/dev/fd"
mkdir "$jail/dev/pts" "$jail/dev/shm"
mount --bind "$root/run" "$jail$root/run"
printf 'root:x:0:0:root:/root:/bin/bash\n' > "$jail/etc/passwd"
printf 'root:x:0:\n' > "$jail/etc/group"
printf '127.0.0.1 localhost\n' > "$jail/etc/hosts"
touch "$jail/etc/resolv.conf"
printf '{"features":{"containerd-snapshotter":false}}\n' > "$jail/etc/engine.json"
docker() { "$root/bin/docker" --host "$DOCKER_HOST" "$@"; }
chroot "$jail" /usr/bin/env -i HOME=/root PATH=/docker:/usr/sbin:/usr/bin:/bin \
  /docker/dockerd --config-file=/etc/engine.json --host="$DOCKER_HOST" --group=root \
  --data-root=/var/lib/test-engine --exec-root=/run/test-engine --pidfile=/run/test-engine.pid \
  --bridge=none --iptables=false --ip6tables=false --ip-forward=false --ip-masq=false \
  --userland-proxy=false --storage-driver=vfs --exec-opt=native.cgroupdriver=cgroupfs \
  --cgroup-parent="/$name" --log-driver=none </dev/null >"$root/engine.log" 2>&1 &
engine=$!
stop() {
  if kill -0 "$engine" 2>/dev/null; then
    timeout 10s "$root/bin/docker" --host "$DOCKER_HOST" rm -f demo-api demo-worker demo-stopped >/dev/null 2>&1 || :
    kill -TERM "$engine" 2>/dev/null || :
    wait "$engine" || :
  fi
}
trap stop EXIT
trap 'exit 1' TERM HUP INT
for retry in {1..100}; do
  kill -0 "$engine"
  if [[ -S "$socket" ]] && docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then break; fi
  sleep 0.1
done
[[ "$(docker version --format '{{.Server.Version}}')" = '29.10.2' ]]
mkdir -p image/bin
cp -L /bin/true /bin/sleep /bin/sh image/bin/
ldd /bin/sleep /bin/true /bin/sh | awk '{ for(i=1; i<=NF; i++) if($i ~ /^\// && $i !~ /:$/) print $i }' | sort -u |
  while read -r file; do cp -L --parents "$file" image/; done
tar -C image -cf - . | docker image import - messh-fixture:local >/dev/null
create() {
  label=$1
  shift
  docker run --detach --pull never --network none --read-only --cap-drop=ALL \
    --security-opt no-new-privileges --stop-timeout 1 --name "$label" "$@" \
    messh-fixture:local /bin/sleep 720 >/dev/null
}
create demo-api --health-cmd /bin/true --health-interval 1s --health-timeout 1s
create demo-worker
create demo-stopped
docker stop -t 1 demo-stopped >/dev/null
for retry in {1..50}; do
  if [[ "$(docker inspect -f '{{.State.Health.Status}}' demo-api)" = healthy ]]; then break; fi
  sleep 0.1
done
[[ "$(docker inspect -f '{{.State.Health.Status}}' demo-api)" = healthy ]]
chmod 600 "$socket"
chown "$uid:$gid" "$socket"
printf '%s\n' "$root"
read -r _ || :
`

const linux = ['-d', 'Ubuntu', '--cd', '/tmp', '--exec', '/usr/bin/env', '-i']

async function identity(kind) {
  const { stdout } = await exec('wsl.exe', [...linux, '/usr/bin/id', kind], {
    windowsHide: true,
    timeout: 30_000
  })
  const value = stdout.trim()
  assert.match(value, /^[1-9][0-9]*$/)
  return value
}

export async function startDockerSandbox() {
  if (process.env.MESSH_TEST_DOCKER_SANDBOX !== '1' || process.platform !== 'win32')
    throw new Error('隔离 Docker 验收需要 Windows、WSL Ubuntu 和 MESSH_TEST_DOCKER_SANDBOX=1')
  const [uid, gid] = await Promise.all([identity('-u'), identity('-g')])
  const { bashStartup } = await loadProtocol('terminal')
  const archive = await enginePackage()
  const processEnv = [
    'PATH=/usr/sbin:/usr/bin:/sbin:/bin',
    'HOME=/nonexistent',
    'LANG=C.UTF-8',
    'HISTFILE=/dev/null',
    'INPUTRC=/dev/null'
  ]
  const engine = spawn(
    'wsl.exe',
    [
      '-d',
      'Ubuntu',
      '--user',
      'root',
      '--cd',
      '/tmp',
      '--exec',
      '/usr/bin/env',
      '-i',
      ...processEnv,
      '/bin/bash',
      '--noprofile',
      '--norc',
      '-c',
      supervisor,
      'messh-sandbox',
      uid,
      gid,
      String(SIZE),
      SHA256,
      worker
    ],
    { windowsHide: true }
  )
  const ready = Promise.withResolvers()
  let output = ''
  let diagnostics = ''
  engine.stdout.setEncoding('utf8').on('data', (data) => {
    output += data
    if (output.includes('\n')) {
      const root = output.trim()
      if (/^\/tmp\/messh-docker-[a-zA-Z0-9]{12}$/.test(root)) ready.resolve(root)
      else ready.reject(new Error('无法确认临时引擎目录'))
    }
  })
  engine.stderr.setEncoding('utf8').on('data', (data) => {
    diagnostics = (diagnostics + data).slice(-6000)
  })
  const done = new Promise((resolve) => {
    engine.on('error', (err) => {
      diagnostics += err.message
    })
    engine.once('close', (code) => {
      ready.reject(new Error('临时 Docker 启动失败 ' + diagnostics))
      resolve(code)
    })
  })
  engine.stdin.on('error', (error) => {
    diagnostics += error.message
  })
  engine.stdin.write(archive)
  const deadline = setTimeout(() => ready.reject(new Error('等待临时 Docker 引擎超时')), 90_000)
  const terminals = new Set()
  let closing
  const shutdown = async () => {
    // 先释放用户态 PTY，再让监督进程回收引擎。即使调用者中断，标准输入 EOF 也会触发回收。
    await Promise.all(
      [...terminals].map(
        (child) =>
          new Promise((resolve) => {
            const timer = setTimeout(() => child.kill(), 4000)
            child.once('close', () => {
              clearTimeout(timer)
              resolve()
            })
            if (child.stdin.writable) child.stdin.end('\x03\rexit\r')
          })
      )
    )
    engine.stdin.end()
    const code = await done
    if (code !== 0) throw new Error('Docker 隔离进程结束异常 ' + diagnostics)
  }
  async function close() {
    closing ??= shutdown()
    return closing
  }
  try {
    const root = await ready.promise
    const host = 'unix://' + root + '/run/engine.sock'
    const env = {
      PATH: root + '/bin:/usr/bin:/bin',
      HOME: root + '/home',
      DOCKER_CONFIG: root + '/home/.docker',
      DOCKER_HOST: host,
      HISTFILE: '/dev/null',
      INPUTRC: '/dev/null',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      TERM: 'xterm-256color'
    }
    const prefix = [
      '-d',
      'Ubuntu',
      '--cd',
      env.HOME,
      '--exec',
      '/usr/bin/env',
      '-i',
      ...Object.entries(env).map(([k, v]) => k + '=' + v)
    ]
    const docker = async (...input) => {
      const args = input.flat()
      if (
        closing ||
        !['ps', 'inspect', 'info', 'version', 'context', 'container'].includes(args[0]) ||
        (args[0] === 'context' && !['show', 'inspect'].includes(args[1])) ||
        (args[0] === 'container' && !['ls', 'inspect'].includes(args[1])) ||
        args.some((a) => typeof a !== 'string' || /^(?:-H|-c|--context|--host|--config)/.test(a))
      )
        throw new Error('只允许操作当前临时测试引擎')
      const { stdout } = await exec(
        'wsl.exe',
        [...prefix, root + '/bin/docker', '--host', host, ...args],
        { timeout: 30_000, windowsHide: true }
      )
      return stdout.trim()
    }
    const spawnPty = (startup) => {
      if (closing) throw new Error('临时引擎已关闭')
      const token = /MeSSH=([a-f0-9-]{36});/.exec(startup)?.[1]
      assert.ok(token)
      const expected = bashStartup(token)
      assert.equal(startup, expected)
      const child = spawn(
        'wsl.exe',
        [
          ...prefix,
          '/usr/bin/timeout',
          '-k',
          '5s',
          '780s',
          '/usr/bin/script',
          '-qfec',
          expected,
          '/dev/null'
        ],
        { windowsHide: true }
      )
      terminals.add(child)
      child.stdin.on('error', () => child.kill())
      child.once('close', () => terminals.delete(child))
      return child
    }
    const names = ['demo-api', 'demo-worker', 'demo-stopped']
    const raw = await docker('inspect', ...names)
    const containers = JSON.parse(raw).map(({ Id, Name, State, HostConfig, Mounts }) => {
      assert.equal(HostConfig.NetworkMode, 'none')
      assert.equal(Mounts.length, 0)
      return {
        id: Id,
        name: Name.slice(1),
        state: State.Status,
        health: State.Health?.Status ?? 'none',
        startedAt: State.StartedAt
      }
    })
    assert.deepEqual(
      containers.map((item) => item.name),
      names
    )
    assert.deepEqual(
      containers.map((item) => item.state),
      ['running', 'running', 'exited']
    )
    assert.deepEqual(
      containers.map((item) => item.health),
      ['healthy', 'none', 'none']
    )
    return { root, host, env, containers, docker, spawnPty, close }
  } catch (error) {
    await close()
    throw error
  } finally {
    clearTimeout(deadline)
  }
}
