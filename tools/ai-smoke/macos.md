# macOS 交叉构建与宿主验收

在隔离副本中用与当前提交一致的依赖、版本和构建产物运行。工具只检查已有的 `MeSSH.app`，不安装应用、不签名、不发布。每种架构使用各自的薄 Mach-O 包。

## 物料验证

Linux 上可用 electron-builder 的目录目标交叉检查 arm64 和 x64。建议使用临时工作区、临时 HOME 和独立输出目录。下面的命令只在 Linux 构建副本中运行。跳过安装脚本后不编译 Linux 版可选原生模块，不能据此确认 macOS 原生模块的加载。

```sh
set -eu
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm test -- build/macos-main-executable-uuid.test.ts src/main/menu-template.test.ts src/main/services/local-network-privacy.test.ts src/renderer/src/components/Terminal/terminal-shortcuts.test.ts
stage="$(mktemp -d)"
CSC_IDENTITY_AUTO_DISCOVERY=false node node_modules/electron-builder/cli.js \
  --mac --dir --x64 --arm64 --publish never -c.mac.identity=null \
  -c.directories.output="$stage"
node tools/ai-smoke/macos.mjs --app "$stage/mac-arm64/MeSSH.app" --arch arm64 --static
node tools/ai-smoke/macos.mjs --app "$stage/mac/MeSSH.app" --arch x64 --static
```

若使用预下载的 Electron 运行时，先将对应 ZIP 与当前锁定的 `node_modules/electron/checksums.json` 按 SHA-256 逐项核对。可参考 [打包手册](../../doc/development-and-release.md) 的缓存说明。不要在项目内保留其它版本的旧打包输出。

静态检查包括主程序、Framework 和四个 Helper 的架构与最低系统版本，MeSSH 专属 LC_UUID，框架符号链接、Info.plist、网络权限配置、图标、ASAR 头及文件摘要、应用入口、Pi 模块、终端字体和许可。脚本检查仓库内权限配置，已签应用实际授予的权限需要在 macOS 上另行核实。

## 原生宿主验收

需要本机可正常运行的同架构 macOS 应用、图形桌面会话和项目依赖。建议在隔离的测试用户账户中执行，避免日常配置、钥匙串和系统权限记录受到影响。未指定 `--static` 时，脚本会拒绝非 macOS 系统或不匹配的 Node 架构。

```sh
set -eu
app="/path/to/MeSSH.app"
arch="$(node -p process.arch)"
node tools/ai-smoke/macos.mjs --app "$app" --arch "$arch"
bin="$app/Contents/MacOS/MeSSH"
for test in check-pi ai-smoke/run ai-smoke/chat ai-smoke/catalog ai-smoke/terminal ai-smoke/docker ai-smoke/application ai-smoke/library ai-smoke/sftp ai-smoke/terminal-extra; do
  node "tools/$test.mjs" --executable "$bin"
done
```

宿主检查先验证物料，再用临时用户目录启动程序，核对 macOS 原生菜单、窗口交通灯区域、回环登录与 xterm 搜索。Ctrl+R 必须送达终端，Cmd+Shift+F 打开终端搜索，Cmd+W 请求关闭标签，取消后连接仍然在线。后续脚本的模拟服务及范围见 [桌面验收说明](README.md)。

### 仍需记录的实机结果

- 分别记录 Apple Silicon 和 Intel 主机的机型、macOS 版本、应用版本和测试结果，注明是否使用 Rosetta。
- 在具备授权的测试机上验证首次局域网访问的允许、拒绝和重试。回环 SSH 不触发实际局域网权限弹窗。
- 在临时账户中检查系统钥匙串可用、锁定和重新启动后的行为。只使用合成凭据。
- 检查真实窗口透明材质、减弱透明度、全屏、缩放、多窗口焦点、输入法和 GPU 恢复。
- 对准备交付的安装介质另做安装、升级和卸载演练。若进行正式签名分发，再按发布策略核验实际签名、授权、时间戳及公证。

跨平台目录构建及静态检查无法证明上述宿主行为可用。Windows 或 Linux 上的静态通过不应标记为 macOS 实机通过。
