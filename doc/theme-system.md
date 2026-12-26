# MeSSH 主题系统与液态玻璃设计

> **生效基准**：2026-12-26（八套透明液态玻璃主题 + 三套内置等宽字体 + 156 条主题与预览回归测试）  
> 对应源码：`src/renderer/src/styles/theme.css`、`src/renderer/src/styles/theme-palettes.ts`、`src/renderer/src/styles/index.css`、`src/main/index.ts`（`configureWindowMaterial`）、`src/renderer/src/App.tsx`、`TerminalView.tsx`、`SettingsModal.tsx`。  
> 静态材质方向参考图见 [terminal-glass-concepts.png](terminal-glass-concepts.png)。

---

## 1. 八套主题总览与循环顺序

标题栏单击按以下固定顺序循环，并将选择写入 SQLite 的 `settings.theme`。设置页提供三列主题卡片和即时预览，取消或关闭会还原，点击保存才写库。未保存主题时，启动会跟随系统深浅色映射到 `light` / `dark`。

| 顺序 | ID                | 名称     | 模式 | 实色基色（`--content-bg`） | 玻璃遮盖率（`--glass-density`） | 主强调色（`--accent-color`） | 终端字体 / 字重 / 行高      | 材质定位                                 |
| ---- | ----------------- | -------- | ---- | -------------------------- | ------------------------------- | ---------------------------- | --------------------------- | ---------------------------------------- |
| 1    | `light`           | 浅色模式 | 浅色 | `#f8faff`                  | `83%`                           | `#10499e`                    | JetBrains Mono / 400 / 1.10 | 珍珠白、冰蓝折光与右上暖光               |
| 2    | `dark`            | 深色模式 | 深色 | `#0c1528`                  | `81%`                           | `#91c4ff`                    | JetBrains Mono / 450 / 1.10 | 墨蓝烟玻璃、星蓝高光                     |
| 3    | `cyberpunk`       | 赛博朋克 | 深色 | `#0e0822`                  | `79%`                           | `#4bffe5`                    | Fira Code / 500 / 1.10      | 紫黑玻璃、青与品红边缘霓虹；等宽展示标题 |
| 4    | `nord`            | 北欧极地 | 深色 | `#182f44`                  | `86%`                           | `#9feaf2`                    | JetBrains Mono / 400 / 1.20 | 霜蓝玻璃、青绿极光                       |
| 5    | `dracula`         | 德古拉   | 深色 | `#21132f`                  | `82%`                           | `#d7b1ff`                    | Fira Code / 400 / 1.15      | 夜紫玻璃、兰花粉折光                     |
| 6    | `gruvbox`         | 复古暖棕 | 深色 | `#301d12`                  | `85%`                           | `#ffce72`                    | IBM Plex Mono / 500 / 1.10  | 烟茶玻璃、琥珀暖边                       |
| 7    | `solarized-light` | 日光     | 浅色 | `#fff3d1`                  | `85%`                           | `#004b60`                    | IBM Plex Mono / 400 / 1.15  | 麦色透光、海盐青                         |
| 8    | `rose-pine-dawn`  | 晨曦玫瑰 | 浅色 | `#fff0eb`                  | `84%`                           | `#802142`                    | IBM Plex Mono / 400 / 1.25  | 暖瓷玻璃、玫瑰与淡紫                     |

> 以上经典风格均已按透光合成后的高对比度门槛重新校色，不宣称逐色复刻外部原始色板。

---

## 2. 液态玻璃三层架构

为兼顾透光观感、文字清晰度与高吞吐下的渲染性能，玻璃系统采用「系统层 → 单层共享衬底 → 实色字形层」三层分离设计：

### 2.1 系统材质层（主进程 `configureWindowMaterial`）

- **macOS**：调用 `win.setVibrancy('under-window')` 并将窗口底色设为 `#00000000`，保留原生交通灯、窗口阴影、拖动与全屏行为。
- **Windows 11（Build `>= 22621`）**：调用 `win.setBackgroundMaterial('acrylic')` 并设置 `#00000000`。
- **不支持原生材质的系统（如 Linux 或旧版 Windows）**：退回应用内静态渐变景深层（`--glass-scene` + `--glass-sky`），不全平台强开 `transparent: true`，也不使用整窗 `opacity`。
- **辅助功能联动**：监听 `nativeTheme.on('updated')`，当 `prefersReducedTransparency` 或 `shouldUseHighContrastColors` 为真时，立即撤除系统材质并经 `theme:material` IPC 将 `data-reduced-transparency="true"` 与 `data-native-material="false"` 写入文档根节点；同时 CSS 通过 `@media (prefers-reduced-transparency: reduce), (prefers-contrast: more), (forced-colors: active)` 双重兜底，将 `--glass-solid` 强制拉到 `100%` 且关闭 `--glass-effects`。

### 2.2 共享玻璃衬底层（`theme.css` + `index.css`）

- 整窗只在 `#root` 铺一次景深（原生材质激活时通过 `:root[data-native-material='true'] #root { background-color: transparent; }` 撤掉实色底图）并在 `.app-layout` 铺一次主衬底 `--glass-bed`，不在滚动字符上方叠全屏实时模糊，也不做常驻动画或光标跟随滤镜。
- 各面板从语义基色按固定比例派生：
  - 主衬底 `--glass-bed`（按各主题 `--glass-density` 79%–86%）
  - 侧栏 `--glass-sidebar`（42%）、标题栏 `--glass-header`（28%）、标签栏 `--glass-tabs`（46%）、状态栏 `--glass-status`（32%）、控件 `--glass-control`（60%）
  - 悬浮浮层 `--glass-popup`（92%，确保背后有高亮字形或反色块时仍清晰）与遮罩 `--glass-scrim`（68%）
- 悬浮工具栏（`.terminal-toolbar`）收敛为单层静态玻璃胶囊，无逐按钮常驻模糊；仅在打开搜索条或重连遮罩等局部静态浮层上使用一次 `backdrop-filter`。

### 2.3 终端文字层（`theme-palettes.ts` + `terminal-options.ts`）

- `createTerminalOptions` 在 `Terminal.open()` 之前启用 `allowTransparency: true`。
- `getTerminalTheme(mode)` 从静态 `TERMINAL_THEMES` 返回稳定引用，仅将默认背景改为 `${xterm.background}00`（保留原 RGB 供反色字形和选区合成，避免 DOM 与 WebGL 重复染色）。
- 终端留白固定写在 `.terminal-container .xterm`（`padding: 6px 8px 2px`），不得移到 `.terminal-container`，否则 `@xterm/addon-fit` 会多算行数导致底行裁切。

---

## 3. 令牌来源与样式约束

```text
src/renderer/src/styles/theme.css        ← 纯样式唯一来源（结构性令牌 + 八套 data-theme 变量块）
  └── index.css & 各组件 *.css            （仅消费 var(--*)，不硬编码色值）

src/renderer/src/styles/theme-palettes.ts ← JS 侧唯一来源（THEME_PALETTES + getTerminalTheme）
  ├── App.tsx                             → AntD ConfigProvider token 与算法
  ├── TerminalView.tsx                    → xterm 透明主题与字体排版配置
  └── SettingsModal.tsx                   → 设置页八套主题卡与终端实时示例（共享同一字体与 ANSI 色）
```

维护必须遵守以下硬约束：

1. **禁止组件硬编码颜色**：除 Windows 标题栏关闭按钮红 `#e81123` 外，所有组件必须使用语义令牌。
2. **深色表面明度阶梯**：所有深色主题实色基值必须严格满足 `--app-bg < --tab-bar-bg < --content-bg < --sidebar-bg < --input-bg`，保证活动标签“浮起”而非“下陷”。
3. **按钮主色文字隔离**：深色主题强调色较亮时，通过 AntD `components.Button.primaryColor` 同步 `--text-on-accent`，**禁止**覆写全局 `colorTextLightSolid`，否则暗色 Tooltip 会变成深底深字。
4. **`--text-tertiary` 仅作装饰**：不承载必须读到的信息；小号说明统一使用 `--text-secondary`。
5. **展示字体范围**：仅 `cyberpunk` 将 `--font-display` 覆盖为等宽字体栈并加宽 `--tracking-display`（用于品牌与面板标题）；正文、列表与标签标题一律保持 `--font-sans`。
6. **左右底栏等高**：左侧 `.sidebar-footer` 与右侧 `.status-bar` 共用 `--statusbar-height: 26px`。
7. **新增主题清单**：必须同步扩展 `ThemeMode`、`THEME_CYCLE`、`THEME_LABELS`、`theme.css`、`THEME_PALETTES` 以及 `AppHeader` / `SettingsModal` 图标映射；AntD 与全部测试均自动从 `THEME_CYCLE` 派生。

---

## 4. 内置等宽字体

三套字体随构建离线分发（共约 838 KiB，无运行时联网依赖），来源与 SIL OFL 1.1 许可证见 [src/renderer/src/assets/fonts/README.md](../src/renderer/src/assets/fonts/README.md)：

- **JetBrains Mono**（`light`、`dark`、`nord`）
- **Fira Code**（`cyberpunk`、`dracula`；仅用字形，不强制编程连字）
- **IBM Plex Mono**（`gruvbox`、`solarized-light`、`rose-pine-dawn`）

`applyTerminalTypography` 等待常规与粗体（`700`）字体加载完成后才更新 xterm 配置并触发单帧 `fit()`；Effect 清理会取消迟到回调，防止快速切换主题时旧字体覆盖新主题。切换主题与字体始终保留当前终端实例、SSH 会话与滚屏历史。

---

## 5. 对比度与预览自动化守门

当前共有 **156 条** 主题专项自动化测试（全部通过）：

- **`src/renderer/src/styles/theme-contrast.test.ts`（147 条）**：直接解析 `theme.css` 与 `theme-palettes.ts`，自动覆盖全部 8 套主题：
  - 实色基准与**纯黑 `#000000` / 纯白 `#ffffff` 底图线性 sRGB 合成**（覆盖任意壁纸与高频图案极值）下：
    - 正文与终端前景 `≥ 7:1`（AAA；2026-12-26 实测八主题最低 **8.42:1**）；
    - 次要文字、主/强强调色、三语义状态色、终端光标及主要 ANSI 彩色 `≥ 4.5:1`（AA；2026-12-26 实测光标最低 **5.51:1**）；
  - 终端透明背景契约（`#RRGGBB00` 与引用稳定）、底图透光差值验证、选区与反色光标对比度；
  - CSS 与 AntD/xterm 色板严格同步、ANSI 16 色完整性、深色明度阶梯、渐变两端文字对比度与必需变量完整性。
- **`src/renderer/src/styles/theme-preview.test.ts`（9 条）**：验证设置页 8 张主题卡片顺序、唯一选中态、读屏无障碍属性以及每张卡片均直接复用实际终端字体、ANSI 色与玻璃衬底。

---

## 6. 演进历程简记

- **2026-09-18**：首轮三套主题（浅色/深色/赛博朋克）视觉重构，确立双源令牌与对比度守门测试。
- **2026-10-15**：扩展至八套主题，加入三套内置等宽字体随主题切换，修复最大化底行裁切与暗色 Tooltip 反色问题。
- **2026-12-26**：全部八套主题升级为透明液态玻璃，接入系统原生材质与辅助功能实色回退，收敛工具栏模糊并完成 32 组实机布局及 147 条合成对比度校验（性能开销实测见 [验收报告](terminal-experience-validation.md)）。
