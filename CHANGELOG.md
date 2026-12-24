# Changelog

All notable changes to Aquicast are documented in this file.
Entries are grouped under both Chinese and English into four categories (omitting empty sections): `新增功能 / Added`, `优化改进 / Improved`, `Bug 修复 / Fixed`, and `破坏性变更 / Breaking Changes`.

## v1.3.0 (2026-12-24)

### 中文

#### 新增功能
- **v1.3 Hyprland 风格统一多工作区模型（`"workspaces"`）**（保持 `"v": 1` 与 24 字节二进制视频头零破坏向后兼容）：
  - 在 [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.8 规范 `"workspaces"` 能力、`client_hello.ws`（`0` 自动分配 / `1..9` 指定）、`server_hello.ws`、`layout.wsViewers`（含重数用于多浏览器协同查看绿点提示）、`layout.tiles[].ws`、`viewport.ws` 与显式空工作区 `visible: []` 编码器休眠、`app_launch.ws` 目标工作区启动及 `win_ctrl` `op: "move_ws"` 连带模态子窗迁移
  - **统一纯 Workspace UI（替代旧 Hub / 单窗双轨分叉）**：新增纯逻辑模块 [web/core/workspace.ts](web/core/workspace.ts) 并升级 [web/core/layout.ts](web/core/layout.ts) 按工作区过滤（含每工作区独立滚动/焦点记忆与跨工作区焦点隔离）；顶栏常驻 **`[1] [2] [3] [4]`**（用到 `5..9` 动态显示，协同查看带绿点提示）与 **`[+WS]`**，浏览器标题同步 `[WS N] <标题> · Aquicast`；标签条支持 **`→`**（或右键）移至任意工作区、**`↗`** 撕离至新工作区弹窗（弹窗被拦截不误移窗）与 **`×`** 关闭；空工作区直达「启动应用 / 从其他 WS 移入」面板，每列独立支持 `Slot limit (4/4) · Click to resume` 末帧快照恢复
  - **工作区快捷键与复制标签页无感隔离**：新增 **`Alt+Shift+1..9`** 切换工作区与 **`Ctrl+Alt+Shift+1..9`** 移动聚焦窗口（按 `ev.code` 匹配避免与 Linux 应用 `Alt+1..9` 冲突，并在 `isBlocked()` 之前清理 `navSwallowed` 防止切入空工作区卡键连发）；新增 100 ms `BroadcastChannel('aq_cid_v1')` 探针与标签级 `sessionStorage['aq_tok']`（`4001` 自动清除，绝不写入 `localStorage`/URL/`window.name`），让 F5 刷新、新开同 URL 标签与 Chrome「复制标签页」均无缝自动进入空闲工作区而不互踢

#### 优化改进
- **消除冷启编码器反复重建与移窗定格**：`flushVp()` 守卫首份 `layout` 到达并移除 `server_hello` 内的过早 `schedVp(50)` 消除冷启 2–3 次编码器抖动；`onFrame` 按活列 `colsMap.has(t.winId)` 过滤彻底消除 `move_ws` 后同几何 epoch 0-FPS 定格；切入空工作区自动失焦、`Move window here` 立即聚焦并 `flushVp()`、慢唤醒不误弹 `Slot limit (4/4)`；新增 [web/test/workspace.test.ts](web/test/workspace.test.ts)（**39 项** Node 单元测试全绿），[web/dist/index.html](web/dist/index.html) 实产 **58,874 B 原始 / 25,097 B gzip**，[web/dist/web-v1.json](web/dist/web-v1.json) 升级至 `v1.3.0`（`protocolMajor: 1`）

### English

#### Added
- **v1.3 unified Hyprland-style Multi-Workspace model (`"workspaces"`)** (strictly backward-compatible on `"v": 1` with unchanged 24-byte binary video header):
  - Documented `"workspaces"` in [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.8: `client_hello.ws` (`0` auto-assign / `1..9` explicit), `server_hello.ws`, `layout.wsViewers` (with multiplicity for collaborative peer-viewer dots), `layout.tiles[].ws`, `viewport.ws` + explicit empty-workspace `visible: []` encoder sleep, `app_launch.ws`, and `win_ctrl` `op: "move_ws"` subtree moves
  - **Unified pure Workspace UI (replacing the old Hub vs. single-window split)**: added zero-DOM [web/core/workspace.ts](web/core/workspace.ts) and workspace-filtered [web/core/layout.ts](web/core/layout.ts) (with per-workspace scroll/focus memory and cross-workspace focus isolation); top bar always shows **`[1] [2] [3] [4]`** (with dynamic `5..9`, collaborative peer-viewer green dots, and **`[+WS]`**) and updates document title to `[WS N] <title> · Aquicast`; tabs support **`→`** (or right-click) move-to-WS, **`↗`** tear-off popup (gated on popup success), and **`×`** close; empty workspaces show direct **Launch App** + **Move window here** panels, and each column hosts an independent `Slot limit (4/4) · Click to resume` overlay
  - **Workspace shortcuts & seamless Duplicate-Tab isolation**: added **`Alt+Shift+1..9`** (switch WS) and **`Ctrl+Alt+Shift+1..9`** (move focused window) matched via `ev.code` (avoiding `Alt+1..9` Linux tab conflicts and releasing `navSwallowed` ahead of `isBlocked()` so switching into empty workspaces never sticks keys); added a 100 ms `BroadcastChannel('aq_cid_v1')` duplicate-tab probe and tab-scoped `sessionStorage['aq_tok']` (cleared on `4001`, never in `localStorage`/URL/`window.name`) so reloads, duplicate tabs, and fresh tabs opening the same URL automatically land on distinct workspaces without `4003` preemption

#### Improved
- **Zero cold-start thrash & zero-FPS move-window fix**: guarded `flushVp()` on initial `layout` arrival and dropped premature `schedVp(50)` in `server_hello` to eliminate double/triple cold-start encoder reopens; switched `onFrame` filtering to live `colsMap.has(t.winId)` so `move_ws` never freezes at 0 FPS; added empty-WS blur, immediate `pendingFocusWinId` + `flushVp()` handoff on `"Move window here"`, and gated wake-up eviction timers; replaced `fanout.test.ts` with [web/test/workspace.test.ts](web/test/workspace.test.ts) (**39 tests** passing), shipping [web/dist/index.html](web/dist/index.html) at **58,874 B raw / 25,097 B gzip** and bumping [web/dist/web-v1.json](web/dist/web-v1.json) to `v1.3.0` (`protocolMajor: 1`)

## v1.2.0 (2026-12-24)

### 中文

#### 新增功能
- **v1.2 多浏览器与 VR 空间窗口 1-to-N 扇出（`"fanout"`）**（保持 `"v": 1` 与 24 字节二进制视频头零破坏向后兼容）：
  - 在 [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.7 规范 `"fanout"` 能力、`client_hello` 可选字段（`clientId`、`mode`、`pinWinId`）、`layout.tiles[].claimed`、`viewport.mode`、WS 关闭码 `4003`（同 `clientId` 替换 / 旧无 `clientId` 单端抢占）与 `4004`（`max_clients`，4 并发槽位满拒绝且禁止客户端死循环重连）、异构 Codec 交集降级、MRU 4 槽并集与 4K+`|V|>=3` `30fps` 热墙护栏
  - **独立单窗空间模式（`#token=<32-hex>&win=auto|<id>`）**：新增零 DOM 状态机 [web/core/fanout.ts](web/core/fanout.ts)；页面加载与 `hashchange` 立即经 `history.replaceState` 剥离 `#token=` 同时保留 `#win=` 与 `mse=1`；隐藏 Niri 标签条与 `1|2` 按钮、画布 100% 铺满并展示紧凑空间顶栏（`●`、窗口标题、`Dialog for <父窗>` 徽标、`Switch` 切窗/返回 Hub、`Lock`、`Paste`/`Copy`、`IME`、`×`），单窗模式下禁用 `Alt+[/]` 与 `Alt+滚轮` 防止误触
  - **Hub 一键拆窗与 `win=auto` 自动认领**：Niri 工作台标签新增 **`↗` Pop-out** 按钮，顶栏/抽屉提供 **`+Win`** 与 **Copy Auto-Window URL**（保留 `mse=1` 标记）；`win=auto` 自动认领首个 `claimed !== true` 窗口，全被认领或 0 窗时展示 Pick Window / Launch App 面板并在启动新应用后 30 s 内自动归属；固定窗关闭展示 `Window closed` 三按钮恢复卡（`Pick another window` / `Launch App` / `Close tab`）
  - **`parentWinId` 模态子窗栈与 4/4 槽位恢复**：支持原生 Wayland 两步迟到父窗（`CB_OPEN` → `CB_PARENT`）、嵌套孙窗按拓扑深度压栈及 Portal `zenity`/`kdialog` 逻辑父窗吸附，关闭子窗无感切回父窗；目标窗被 4 槽 MRU 挤出（`streamId === 0`）时严格保留最后一帧 `<canvas>` 快照并叠加全画布点击恢复层（`Slot limit (4/4) · Click to resume`，吞噬盲点不误传给 Linux 应用）
  - **每标签独立会话标识与 `4004` 友好恢复**：`getOrCreateClientId` 将 `sessionStorage['aq_cid']` 与 `window.name` 双绑定，确保 `window.open(..., '_blank')` 与复制标签页自动铸造新 `clientId` 绝不误踢 Hub，而同标签刷新保持原 `clientId`；收到 `4004` 时停止自动重连并展示手动 `Retry` 恢复卡

#### 优化改进
- **解码池 `fps` 变更重建、HUD 实时同步与构建脚本调整**：`WebCodecsDecoderPool` 与 `MseDecoderPool` 纳入 `s.fps !== o.fps` 触发平滑重建（适配 4K `60fps ↔ 30fps` 护栏切换）并增加过时异步回调守卫；服务端动态降级 HEVC → H.264 时顶栏 HUD 同步更新 `profile`；因 Aquicast 已彻底移出 Oronix APK，[web/build.sh](web/build.sh) 移除原 `48 KiB / 20 KiB` 硬上限退出门禁（保留体积日志输出）；新增 [web/test/fanout.test.ts](web/test/fanout.test.ts)，Node 单元测试增至 **41 项**，[web/dist/index.html](web/dist/index.html) 实产 **58,493 B 原始 / 24,539 B gzip**，[web/dist/web-v1.json](web/dist/web-v1.json) 升级至 `v1.2.0`（`protocolMajor: 1`）

### English

#### Added
- **v1.2 1-to-N multi-browser & VR spatial window fan-out (`"fanout"`)** (strictly backward-compatible on `"v": 1` with unchanged 24-byte binary video header):
  - Documented `"fanout"` in [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.7: optional `client_hello` (`clientId`, `mode`, `pinWinId`), `layout.tiles[].claimed`, `viewport.mode`, WS close codes `4003` (same-`clientId` replacement vs. legacy full preemption) and `4004` (`max_clients`, fatal with no reconnect loop), heterogeneous codec intersection, MRU 4-slot union, and the `3840×2160@30fps` thermal guardrail at 4K `|V| >= 3`
  - **Independent single-window spatial mode (`#token=<32-hex>&win=auto|<id>`)**: added pure-TS state machine [web/core/fanout.ts](web/core/fanout.ts); strips `#token=` immediately via `history.replaceState` on load and `hashchange` while preserving `#win=` and `mse=1`; hides Niri tabs and `1|2` controls, fills 100% of the viewport with a compact spatial top bar (`●`, title, `Dialog for <parent>` badge, `Switch` / Hub return, `Lock`, `Paste`/`Copy`, `IME`, `×`), and disables `Alt+[/]` / `Alt+Wheel` Niri navigation in single-window mode
  - **Hub pop-out & `win=auto` auto-claiming**: added per-tab **`↗` Pop-out** buttons plus **`+Win`** and **Copy Auto-Window URL** (preserving `mse=1`); `win=auto` claims the first `claimed !== true` tile or shows a Pick Window / Launch App card (auto-claiming newly launched windows within 30 s); closed pinned windows show a 3-action `Window closed` card (`Pick another window` / `Launch App` / `Close tab`)
  - **`parentWinId` modal child stack & 4/4 eviction recovery**: handles both immediate and two-step (`CB_OPEN` → `CB_PARENT`) native Wayland modals, depth-sorted grandchildren, and Portal `zenity`/`kdialog` dialogs, seamlessly restoring the parent on close; evicted windows (`streamId === 0`) preserve their last `<canvas>` snapshot beneath a click-swallowing `Slot limit (4/4) · Click to resume` overlay
  - **Per-tab `clientId` isolation & fatal `4004` card**: paired `sessionStorage['aq_cid']` with `window.name` so `window.open(..., '_blank')` and Duplicate Tab always mint distinct `clientId`s without kicking the Hub while same-tab reloads preserve identity; `4004` halts reconnect loops and presents a manual `Retry` card

#### Improved
- **Decoder `fps`-change reset, HUD profile sync & bundler update**: added `s.fps !== o.fps` reset checks and stale async callback guards to `WebCodecsDecoderPool` and `MseDecoderPool` (covering 4K `60 ↔ 30 fps` guardrail transitions), synced HUD `sess._profile` on mid-stream codec downgrade, removed the hard `48 KiB / 20 KiB` cap failure in [web/build.sh](web/build.sh) (keeping size logging now that Aquicast ships outside the Oronix APK), and added [web/test/fanout.test.ts](web/test/fanout.test.ts) growing `node --test` coverage to **41 tests** (`58,493 B raw / 24,539 B gzip`, [web/dist/web-v1.json](web/dist/web-v1.json) bumped to `v1.2.0`, `protocolMajor: 1`)

## v1.1.2 (2026-12-24)

### 中文

#### 新增功能
- **v1.1 浏览器拖放文件入 Linux（`"file-drop"`）与双向图片剪贴板（`"image-clipboard"`）**：
  - 在 [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.6 规范同源 HTTP 侧信道（`POST /drop`、`POST /clip/image`、`GET /clip/image?seq=<n>`，强制 `Authorization: Bearer <token>` 与严格 Origin/Host 校验，严禁 `?token=` 查询参数，`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`）以及 WS `clipboard_img` 通知消息，保持 `"v": 1` 与 24 字节视频头零破坏向后兼容
  - **画布拖放多文件（`POST /drop`）**：支持直接将 1–16 个本地文件（单文件 ≤128 MiB、单批 ≤256 MiB）拖入任意串流 Linux 窗口画布，精确映射窗口逻辑坐标、展示列高亮与上传进度/结果 Toast（含 `guestDir` 落盘路径提示与混合目录跳过提醒），按码点安全截断超长 CJK 文件名至 `<= 1024 B` 百分号编码并保留扩展名；断连/重连通过 `AbortController` 与会话 Token 锁定及时中止，避免卡死
  - **浏览器 ↔ Linux 双向图片剪贴板**：`Paste` 与页面 `paste` 事件支持将图片直接上传至 `POST /clip/image`（SecureContext 下单遍 `navigator.clipboard.read()` 同时提取图片与纯文本，避免 Safari/Firefox 消费手势后退化；明文 HTTP LAN 下提供内置粘贴捕获弹窗支持直接 `Ctrl+V` 贴截图/选图/贴文本）；Linux 侧复制图片推送 `clipboard_img` 并在顶栏高亮 `Copy*`，点击时同步构造 `ClipboardItem({ 'image/png': Promise<Blob> })` 保活用户手势并自动转换非 PNG 为 PNG，明文 HTTP 或降级态自动弹出可右键复制/一键下载的图片预览浮层

#### 优化改进
- **测试扩充与安全加固**：新增 [web/test/drop_clip.test.ts](web/test/drop_clip.test.ts)，单元测试增至 **29 项**；`web/build.sh` 新增 `--reserve-props='^(id|is|at)$'` 防属性混淆与原生 DOM 字段碰撞并采用确定性 `gzip -9nc` 统计，单文件打包体积 **44,918 B 原始 / 20,181 B gzip**（符合 `48 KiB / 20 KiB` 预算，[web/dist/web-v1.json](web/dist/web-v1.json) 同步升级至 `v1.1.2`）

### English

#### Added
- **v1.1 browser-to-Linux file drag-and-drop (`"file-drop"`) & bidirectional image clipboard (`"image-clipboard"`)**:
  - Documented same-origin HTTP side-channels (`POST /drop`, `POST /clip/image`, `GET /clip/image?seq=<n>` with `Authorization: Bearer <token>`, strict Origin/Host checks, zero `?token=` query leaks, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`) and WS `clipboard_img` notifications in [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.6 while keeping `"v": 1` and the 24-byte binary header unchanged
  - **Multi-file canvas drag-drop (`POST /drop`)**: drag 1–16 local files (up to 128 MiB/file, 256 MiB/batch) directly onto any streamed Linux window canvas with column highlight, logical coordinate mapping, progress/result toasts (`guestDir` feedback and mixed-folder notices), code-point-safe `<= 1024 B` percent-encoded `X-Cast-Name` clamping preserving extensions, and `AbortController` + session-token pinning across disconnect/reconnect
  - **Bidirectional Browser ↔ Linux image clipboard**: `Paste` and `paste` events upload images to `POST /clip/image` (single-pass `navigator.clipboard.read()` extracting both image and `text/plain` for Safari/Firefox compatibility on SecureContext, plus a built-in Paste modal supporting `Ctrl+V` screenshots, file pickers, and text over plain-HTTP LAN); Linux image copies emit `clipboard_img` highlighting `Copy*`, synchronously passing `Promise<Blob>` inside `new ClipboardItem({ 'image/png': ... })` (auto-converting non-PNG blobs to PNG) to preserve Safari/Chromium user activation, with a right-click-copy/download preview modal fallback on plain-HTTP LAN

#### Improved
- **Expanded tests & bundler hardening**: added [web/test/drop_clip.test.ts](web/test/drop_clip.test.ts) growing `node --test` coverage to **29 tests**; added `--reserve-props='^(id|is|at)$'` and deterministic `gzip -9nc` accounting in `web/build.sh`, shipping at **44,918 B raw / 20,181 B gzip** (within the `48 KiB / 20 KiB` budget, [web/dist/web-v1.json](web/dist/web-v1.json) bumped to `v1.1.2`)

## v1.1.1 (2026-12-24)

### 中文

#### 优化改进
- **规范与测试扩充**：在 [spec/aquicast-v1.md](spec/aquicast-v1.md) 明确 `ime.cursor` 采用 UTF-8 字节偏移；新增 [web/test/ime.test.ts](web/test/ime.test.ts)，单元测试增至 **24 项**，单文件打包体积保持 **36,770 B 原始 / 16,316 B gzip**（远低于 `48 KiB / 20 KiB` 上限）

#### Bug 修复
- **Windows Chrome + 微软拼音（及 macOS / Linux）中文 IME 输入全链路修复**：
  - 修复隐藏 `<textarea id="i">` 在桌面点击画布时被强制 `blur()` 导致 Windows TSF 禁用中文输入法的问题；桌面非触控点击、切窗、退出 Pointer Lock、关闭弹窗或重新鉴权后自动保持 `#i` 聚焦（触控点击仍不自动弹出移动端软键盘），并将 `#i` 改为 `1×1` 透明无事件固定节点、在点击画布前先定位至光标坐标并随窗口缩放重夹紧，让微软拼音候选框紧跟输入位置
  - 放行 `ev.key === 'Process'` / `ev.keyCode === 229` 及 macOS 聚焦态非 ASCII 中文标点/`Dead` 键进入 `#i`，同时通过 `downSet` 拦截选词上屏后的孤立 `keyup`（`Space`/`Enter`/`1`–`9`/标点），并过滤 `insertFromComposition`/`insertCompositionText`/`insertFromPaste` 防止重复提交，完整支持独立中文标点与 `nihao,` 连打
  - 修复拼写取消/失焦未清预编辑下划线及 UTF-16 `preedit.length` 偏移错位（改为 `TextEncoder` UTF-8 字节偏移）；新增 `compWinId` 锁与 `if (!comp)` 防护根治拼写中途切窗/`Alt+滚轮`/`layout` 切焦导致的跨窗提交泄露；阻止顶栏 `#b` 与修饰键栏 `#m` 的 `mousedown` 偷焦，并加固 `copy`/`cut`/`paste` 与 `fbCopy()` 剪贴板边界

### English

#### Improved
- **Spec & test coverage**: clarified in [spec/aquicast-v1.md](spec/aquicast-v1.md) that `ime.cursor` is a UTF-8 byte offset; added [web/test/ime.test.ts](web/test/ime.test.ts) expanding `node --test` coverage to **24 tests** while keeping the bundle at **36,770 B raw / 16,316 B gzip** (well within the `48 KiB / 20 KiB` budget)

#### Fixed
- **Windows Chrome + Microsoft Pinyin (and macOS / Linux) Chinese IME input**:
  - Fixed desktop canvas clicks unconditionally blurring `<textarea id="i">` (which caused Windows TSF to disable Chinese IME); desktop non-touch clicks, window switches, Pointer Lock exits, modal closes, and re-auth now preserve `#i` focus while keeping touch taps free of unwanted soft-keyboard popups, and repositioned `#i` (`1×1`, `opacity: 0`, `pointer-events: none`) to clamped click coordinates before focusing (and on viewport resize) so candidate popups follow the cursor
  - Passed `ev.key === 'Process'` / `ev.keyCode === 229` and focused macOS non-ASCII punctuation / `Dead` keys through to `#i`, suppressed orphan `keyup` events via `downSet`, and filtered `insertFromComposition`/`insertCompositionText`/`insertFromPaste` to avoid duplicate commits while supporting standalone Chinese punctuation and `nihao,` commit-plus-punctuation
  - Fixed UTF-16 vs UTF-8 `cursor` byte offsets via `TextEncoder`, explicit empty preedit clears on cancel/blur, cross-window `compWinId` isolation across `layout`/`Alt+Wheel`/async `compositionend`, `#b`/`#m` toolbar `mousedown` focus theft, and clipboard `copy`/`cut`/`paste` / `fbCopy()` guards

## v1.1.0 (2026-12-24)

### 中文

#### 新增功能
- **v1.1 Niri 横向滚动工作台、动态视口、Mode 3 离屏裁剪与远程应用启动器**（保持 `"v": 1` 与 24 字节二进制视频头零破坏向后兼容）：
  - **Niri 滚动列工作台**：新增单列（`100%`）/ 双列（`50% / 50%`）切换（`1|2`）、顶栏窗口标签与关闭按钮、`Alt+[` / `Alt+]` 切焦、`Alt+滚轮` 横向滚动列，以及 `object-fit: contain` 等比指针坐标映射
  - **动态视口与 Mode 3 离屏驻留**：扩展 `client_hello`（`vw`/`vh`/`dpr`）、`server_hello.features`（`viewport` / `active-set` / `launcher`）与 `viewport` 上报消息（缩放 `200 ms` / 滚动与切列 `50 ms` 去抖去重）；支持 `layout.tiles[]` 中 `streamId: 0` 离屏裁剪窗口并严格保留最后一帧 `<canvas>` 快照零闪烁
  - **0 窗空态与白名单远程应用启动器**：新增 `app_list_req` / `app_list` / `app_launch` / `app_launch_ack`，提供 0 窗空态面板与顶栏 `+` 抽屉，支持实时搜索过滤与可用性实时推送解锁
  - **按协议大版本隔离的清单分发**：`web/build.sh` 自动输出 [web/dist/web-v1.json](web/dist/web-v1.json)（含 `schemaVersion`、`protocolMajor`、`version`、`sha256`、`size`、`url`、`updatedAt`）供 Oronix 按需校验拉取
- **v1.1 浏览器 Pointer Lock 与相对鼠标捕获（`"pointer-lock"`）**：
  - 在 [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.1 与 §5.5 规范 `layout.tiles[].ptrLocked`、`win_meta.ptrLocked`、`win_ctrl` `op: "ptr_lock"`、锁定态原始 `op: "rel"` 位移、无坐标锁定鼠标按键（省略 `x`/`y`）及锁定态滚轮（`x: 0, y: 0`）
  - 在 [web/platform/dom_input.ts](web/platform/dom_input.ts) 与 [web/main.ts](web/main.ts) 实现完整 Pointer Lock 状态机：优先请求 `requestPointerLock({ unadjustedMovement: true })` 并自动回退标准 `requestPointerLock()`（同时支持回环/HTTPS 与明文局域网 HTTP）、吞噬重锁首击成对 `pointerdown`/`pointerup`、按 `Esc`/失焦/抽屉/断连自动释放按键并通知发射端、以及顶栏 `Lock`/`Locked` 按钮与无遮挡悬浮提示条

#### 优化改进
- **文档与测试覆盖扩充**：完善中英文 `README.md` / `README_zh.md` 与中英双语 `CHANGELOG.md`；单元测试扩充至 **21 项**，打包产物保持 **34,135 B 原始 / 15,323 B gzip**（远低于 `48 KiB / 20 KiB` 硬上限）

#### Bug 修复
- **Chromium `unadjustedMovement` 延迟 `pointerlockerror` 与 `Esc` 1.25 秒冷却期误判**：在首次遇到 `NotSupportedError` 时粘性缓存 `noUnadj` 并吸收随后到达的异步 `pointerlockerror` 宏任务，避免连续重锁误累计失败；追踪 `Esc` 解锁后 2000 ms 冷却窗口，在 `SecurityError`/`WrongDocumentError` 时跳过无意义回退重试并要求连续 2 次非冷却期失败才进入 `lockDenied` 回退态
- **锁定态多键并按丢键/卡键与不支持环境 UI 清理**：在锁定态 `pointermove` / `pointerup` 接入 5 键 `PointerEvent.buttons` 位掩码对齐（`syncLockedBtns`）并追踪 `swallowLockBtn`，根治重锁首击期间并按右键或同时松键时的丢键/粘滞；在不支持 `requestPointerLock` 的浏览器隐藏 `Lock` 按钮与提示条，进入回退态后隐藏提示条同时保留顶栏手动重试入口
- **双列宽屏阈值、过期布局焦点保护与启动器热解锁**：对齐双列自动纵横比阈值，修复布局切换时过期 `winId` 误焦问题，并在发射端动态推送 `app_list` 时即时清除旧禁用提示

### English

#### Added
- **v1.1 Niri horizontal scrolling workspace, dynamic viewport, Mode 3 culling & remote app launcher** (strictly backward-compatible on `"v": 1` with unchanged 24-byte binary video header):
  - **Niri scrolling column workspace**: added single-column (`100%`) / dual-column (`50% / 50%`) toggle (`1|2`), top-bar window tab pills with close buttons, `Alt+[` / `Alt+]` focus stepping, `Alt+Wheel` column scrolling, and `object-fit: contain` aspect-accurate pointer mapping
  - **Dynamic viewport & Mode 3 offscreen residency**: extended `client_hello` (`vw`/`vh`/`dpr`), `server_hello.features` (`viewport`, `active-set`, `launcher`), and added debounced/deduplicated `viewport` reporting (`200 ms` resize / `50 ms` scroll/mode); preserves last rendered `<canvas>` snapshots without flicker on offscreen culled tiles (`streamId: 0`)
  - **0-window empty state & allowlisted remote app launcher**: added `app_list_req` / `app_list` / `app_launch` / `app_launch_ack` backing both the empty-state panel and the `+` drawer with live filtering and live availability unlock
  - **Protocol-major-versioned web manifest**: `web/build.sh` now emits [web/dist/web-v1.json](web/dist/web-v1.json) (`schemaVersion`, `protocolMajor`, `version`, `sha256`, `size`, `url`, `updatedAt`) for Oronix's SHA-256-verified on-demand downloads
- **v1.1 browser Pointer Lock & relative pointer capture (`"pointer-lock"`)**:
  - Documented `layout.tiles[].ptrLocked`, `win_meta.ptrLocked`, `win_ctrl` `op: "ptr_lock"`, raw `op: "rel"` deltas, coordinate-less locked `down`/`up` buttons, and locked `wheel` (`x: 0, y: 0`) in [spec/aquicast-v1.md](spec/aquicast-v1.md) §5.1 & §5.5
  - Implemented the browser Pointer Lock state machine in [web/platform/dom_input.ts](web/platform/dom_input.ts) and [web/main.ts](web/main.ts): `requestPointerLock({ unadjustedMovement: true })` with automatic fallback across both HTTPS/loopback and plain-HTTP LAN, recapture click-pair swallowing, clean button/key release on `Esc` / blur / drawer / disconnect, plus top-bar `Lock`/`Locked` button and non-blocking floating pill

#### Improved
- **Documentation & test coverage**: added full English/Chinese `README.md` / `README_zh.md` and bilingual `CHANGELOG.md`; expanded `node --test` coverage to **21 tests** while keeping the bundle at **34,135 B raw / 15,323 B gzip** (well under the `48 KiB / 20 KiB` budget)

#### Fixed
- **Chromium `unadjustedMovement` delayed `pointerlockerror` & 1.25 s post-`Esc` cooldown poisoning**: cached `noUnadj` on first `NotSupportedError` and absorbed the trailing async `pointerlockerror` macrotask; tracked a 2000 ms post-unlock cooldown window, skipped pointless fallback retries on `SecurityError`/`WrongDocumentError`, and required 2 consecutive non-cooldown failures before setting `lockDenied`
- **Chorded mouse buttons while Pointer Locked & unsupported-browser UI**: reconciled all 5 mouse buttons via `PointerEvent.buttons` bitmask (`syncLockedBtns`) and tracked `swallowLockBtn` so chorded clicks across recapture or simultaneous `pointerup` never drop or stick; hid `Lock` and the floating pill when `requestPointerLock` is unavailable, and hid the pill once fallback mode is active while keeping manual top-bar retry
- **2-column aspect threshold, stale layout focus & live launcher unlock**: aligned the 2-column viewport threshold, guarded stale focus targets across layout updates, and refreshed launcher state immediately on live `app_list` pushes

## v1.0.0 (2026-12-24)

### 中文

#### 新增功能
- **冻结 Aquicast v1 线协议与共享黄金测试向量**：发布 [spec/aquicast-v1.md](spec/aquicast-v1.md)（24 字节大端二进制视频帧头、14 条扁平 JSON 控制消息、0.5 px UV 内缩渲染规则、CSWSH Origin 校验、0 FPS 空闲语义与 Drop-to-Next-IDR 背压策略）及跨端共享的 [spec/vectors/vectors.json](spec/vectors/vectors.json)
- **零依赖 WebCodecs + WebGL2 单文件客户端与 CLI 探测工具**：实现纯 TypeScript 核心模块、WebCodecs 多流解码池、0.5 px UV 内缩 WebGL2 图集渲染器、逐窗键鼠/触控/中文 IME/剪贴板桥接、`esbuild` 体积守门打包脚本 [web/build.sh](web/build.sh) 及零依赖 Python 3 WebSocket 基准工具 [tools/bench_ws.py](tools/bench_ws.py)
- **明文 HTTP 单帧 fMP4/MSE 自动降级解码器**：内置纯 TypeScript 单帧分片 MP4 封装器与 `MseDecoderPool`（兼容 Safari/iPadOS `ManagedMediaSource` 与主流浏览器 `MediaSource`），配合非安全上下文输入守卫与 `?mse=1` 测试开关，使局域网与 USB 网络共享直连免证书可用

#### Bug 修复
- **WebCodecs 硬件偏好重配死循环与 MSE CSP 拦截**：移除冗余 `prefer-hardware` 重试循环，并在规范中补充 `media-src 'self' blob:` CSP 放行 `MediaSource` blob URL
- **已有标签页重开串流链接不重连**：监听 `window` `hashchange` 事件，在已有标签页打开含新 `#token=` 的链接时自动剥离并重新握手连接

### English

#### Added
- **Frozen Aquicast v1 wire protocol & shared golden vectors**: published [spec/aquicast-v1.md](spec/aquicast-v1.md) (24-byte big-endian video header, 14 flat JSON control messages, 0.5 px UV-inset rendering rule, CSWSH Origin checks, 0-FPS idle semantics, and Drop-to-Next-IDR backpressure) alongside shared [spec/vectors/vectors.json](spec/vectors/vectors.json)
- **Zero-dependency WebCodecs + WebGL2 single-file client & CLI benchmark**: implemented pure-TS core modules, WebCodecs decoder pool, 0.5 px UV-inset WebGL2 atlas renderer, per-window mouse/touch/keyboard/IME/clipboard input bridge, size-budgeted `esbuild` bundler [web/build.sh](web/build.sh), and stdlib-only Python 3 benchmark CLI [tools/bench_ws.py](tools/bench_ws.py)
- **Plain-HTTP single-frame fMP4/MSE fallback decoder**: added a built-in pure-TS fMP4 muxer and `MseDecoderPool` (`ManagedMediaSource` / `MediaSource`) with HTTP-safe input guards and `?mse=1` testing override for zero-TLS LAN and USB tethering sessions

#### Fixed
- **WebCodecs `prefer-hardware` loop & MSE CSP**: dropped the redundant `prefer-hardware` retry loop and added `media-src 'self' blob:` to the CSP header specification for MSE blob URLs
- **Reopening cast URL in an existing browser tab**: handled `window` `hashchange` to strip the new `#token=` fragment and reconnect automatically
