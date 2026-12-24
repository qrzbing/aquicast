# Aquicast

[English](README.md) | 简体中文 | [Oronix](https://github.com/qrzbing/oronix)

> [!NOTE]
> Aquicast 当前处于**实验性阶段**。协议 v1（含向后兼容的 v1.1 扩展）与多窗浏览器串流已与 [Oronix](https://github.com/qrzbing/oronix) 全链路跑通，部分边缘场景（如无风扇长时间温控表现、iPadOS Safari `ManagedMediaSource` 实测细节等）仍在持续打磨。

Aquicast 是面向 Oronix 的轻量级、发射端无关的**逐窗空间工作台与传输协议**。它通过单条 WebSocket 连接将 Linux Wayland 应用窗口串流至 **Niri 风格横向滚动列** WebGL2 网页工作台，在空闲时严格保持 **0 FPS / 0 kbps**，并让不同解码后端共享同一套极简线协议规范（[spec/aquicast-v1.md](spec/aquicast-v1.md)）。

Web 客户端**零运行时第三方依赖**，经 `esbuild` 编译为单个自包含 HTML 文件（[web/dist/index.html](web/dist/index.html)，原始约 44.9 KB / gzip 约 20.2 KB，硬上限 `<= 48 KiB` 原始 / `<= 20 KiB` gzip），并配套按协议大版本隔离的 SHA-256 清单（[web/dist/web-v1.json](web/dist/web-v1.json)）供 Oronix 按需拉取缓存。

---

## 主要特性

- **Niri 风格横向滚动工作台与动态视口（`v1.1`）**
  - 将串流窗口组织为横向滚动列，支持单列（`100%`）与双列（`50% / 50%`）一键切换（`1|2`）、顶栏窗口标签与关闭按钮、`Alt+[` / `Alt+]` 键盘切焦以及 `Alt+滚轮`（或在标签栏直接滚轮）横向滚动列。
  - 动态上报浏览器视口逻辑尺寸、`devicePixelRatio`、当前列模式与可见窗口列表（`viewport` 消息，缩放 `200 ms` / 滚动与切列 `50 ms` 去抖并去重），让发射端按实际窗口布局动态适配编码画布分辨率。
  - 支持 **Mode 3 离屏裁剪驻留**（最多跟踪 64 窗）：滚出视口的窗口以 `streamId: 0` 静默驻留，浏览器端严格保留离屏窗口最后一帧 `<canvas>` 快照且不清空、不闪烁，滚回视野后无缝恢复更新。
  - 提供清晰的 **0 窗空态引导页**与**白名单远程应用启动抽屉**（`+`，`app_list_req` / `app_list` / `app_launch` / `app_launch_ack`），支持实时搜索过滤，并在发射端切换局域网启动权限时无需重连即时解锁。
- **浏览器 Pointer Lock 与原生相对鼠标捕获（`"pointer-lock"`）**
  - 接入标准 HTML5 Pointer Lock API（优先 `requestPointerLock({ unadjustedMovement: true })`，浏览器不支持 `unadjustedMovement` 时自动缓存并无缝回退至 `requestPointerLock()`），为请求 Wayland `zwp_locked_pointer_v1` / `zwp_relative_pointer_v1` 的 3D 游戏与桌面程序提供真相对鼠标输入。
  - 同时兼容回环/HTTPS 与明文局域网 HTTP（不强依赖 `isSecureContext`），锁定态下直发原始 `op: "rel"` 增量、无坐标按键事件（`op: "down"` / `"up"`，含 5 键位掩码多键并按同步）与锁定态滚轮（`x: 0, y: 0`）。
  - 自动吞噬重新捕获锁时的首击成对 `pointerdown` / `pointerup` 避免向游戏误发点击；针对 Chromium 按 `Esc` 后约 1.25 秒的 Pointer Lock 冷却期做了容错防护，避免误拉黑回退；按 `Esc`、切后台、打开抽屉或断连时自动释放所有已按鼠标键与键盘键；顶栏提供 `Lock` / `Locked` 状态按钮，并在待锁态展示无遮挡悬浮提示条（`Click to lock mouse · Esc to release`）。
- **双解码后端（`WebCodecs` + `fMP4/MSE`）共用同一 WebGL2 渲染管线**
  - **WebCodecs（`WC`）**：在回环地址（`127.0.0.1` / `localhost`，如 USB `adb forward`）与 HTTPS（如 `*.ts.net`）下自动启用，支持 `atlas-hevc`（`hvc1`）与 `atlas-h264`（`avc1.640033`），配合 `ptsUs → layoutEpoch` 精确帧映射与严格 **0 FPS / 0 kbps** 空闲语义。
  - **明文 HTTP fMP4/MSE 自动降级（`MSE`）**：在局域网直连或 USB 网络共享等非 HTTPS 环境下零证书摩擦自动切换，内置纯 TypeScript 单帧分片 MP4 封装器，兼容 Safari/iPadOS `ManagedMediaSource` 与 Chrome/Edge/Firefox `MediaSource`（`atlas-h264`），并共用同一套 **0.5 px UV 内缩 WebGL2 图集着色器**（消除 YUV 4:2:0 槽间渗色）。可在 URL 附加 `?mse=1` 或 `#mse=1` 强制进入 MSE 模式用于测试。
- **逐窗输入、中文 IME、文件拖放与双向文本/图片剪贴板**
  - 支持 `object-fit: contain` 等比精确指针/触控/XR 射线坐标反算、完整 Linux evdev 键码与 XKB 修饰键/锁定状态（`CapsLock` / `NumLock`）映射、移动端触控修饰键栏（`Shift` / `Ctrl` / `Alt` / `Super`）、隐藏 `<textarea>` 中文 IME 组合输入桥（`zwp_text_input_v3`）、浏览器拖放多文件入 Linux 窗口（`POST /drop`，单批最多 16 文件 / 单文件 ≤128 MiB），以及双向文本 + 光栅图片剪贴板（`POST/GET /clip/image` + WS `clipboard_img`，兼顾 SecureContext `ClipboardItem` 与明文 HTTP LAN 内置粘贴捕获框/图片预览浮层，与 Wayland 主选择严格隔离）。
- **冻结极简 v1 线协议与跨端共享黄金测试向量**
  - 通过原子纪元化 `layout` 快照与冻结的 **24 字节大端二进制视频帧头**（0 B 帧、鲜 IDR 恢复无旧帧重放、Drop-to-Next-IDR 背压控制），将视频流（`streamId`）与逻辑窗口（`winId`）彻底解耦。
  - 跨端共享 [spec/vectors/vectors.json](spec/vectors/vectors.json) 黄金测试向量，同时由 Aquicast 的 TypeScript 测试与 Oronix 的纯 JVM Java 测试交叉校验。

---

## 架构概览

```text
Oronix / Aquicast 发射端（HTTP + 单条 RFC 6455 WebSocket，128-bit #token + Origin 校验）
        │
        ├─► 二进制视频帧（24 字节大端帧头 + Annex-B H.264 / HEVC / AV1 AU）
        │       ├─ 安全上下文（127.0.0.1 / HTTPS）──► WebCodecsDecoderPool（WC）
        │       └─ 明文局域网 HTTP / ?mse=1      ──► 纯 TS 单帧 fMP4 封装 → MseDecoderPool（MSE）
        │                                                       │
        │                                                       ▼
        │                                       WebGL2 图集渲染器（0.5 px UV 内缩）
        │                                       └─► Niri 横向滚动列工作台（每 winId 独立 <canvas>）
        │
        └─► JSON 控制面（v1.0 14 条基础消息 + v1.1 动态视口 / 应用启动器 / Pointer Lock 扩展）
                ├─ 发射端 → 客户端：server_hello、layout（Mode 3 裁剪）、win_meta、app_list、app_launch_ack、clipboard、pong、error
                └─ 客户端 → 发射端：client_hello、viewport、win_ctrl（resize/focus/close/ptr_lock）、keyframe_req、
                                    pointer（abs/rel/touch）、wheel、key、ime、clipboard、app_list_req、app_launch、ping
```

### 目录结构

| 路径 | 说明 |
| :--- | :--- |
| [spec/aquicast-v1.md](spec/aquicast-v1.md) | 冻结版 Aquicast v1 线协议规范（24 字节大端视频帧头、14 条 v1.0 控制消息，以及向后兼容的 v1.1 `viewport`、Mode 3 离屏裁剪、`launcher` 与 `pointer-lock` 扩展） |
| [spec/vectors/vectors.json](spec/vectors/vectors.json) | 跨端共享黄金测试向量（帧头编解码、UV 内缩数学、Token 解析与 CSWSH Origin 校验），由 TypeScript（`web/`）与 Java（Oronix）双端共同校验 |
| [web/core/](web/core/) | 零 DOM 纯 TypeScript 核心逻辑：[proto.ts](web/core/proto.ts)（协议编解码与严格校验）、[layout.ts](web/core/layout.ts)（Niri 列布局、Mode 3 裁剪与 `ptsUs → epoch` 环表）、[input_map.ts](web/core/input_map.ts)（evdev/按键/滚轮/contain 坐标映射）与 [session.ts](web/core/session.ts)（握手、保活与统计） |
| [web/platform/](web/platform/) | 浏览器平台适配层：[decoder_webcodecs.ts](web/platform/decoder_webcodecs.ts)、[decoder_mse.ts](web/platform/decoder_mse.ts)（内置单帧 fMP4 封装器 + `ManagedMediaSource`/`MediaSource` 解码池）、[renderer_webgl2.ts](web/platform/renderer_webgl2.ts) 与 [dom_input.ts](web/platform/dom_input.ts)（Pointer Lock 状态机、键鼠/触控/IME/剪贴板） |
| [web/main.ts](web/main.ts) 与 [web/template.html](web/template.html) | 单页工作台控制器、顶栏状态遥测、标签条、应用启动抽屉与极简 CSS 外壳 |
| [web/build.sh](web/build.sh) | 可复现 `esbuild` 打包脚本，强制校验 `48 KiB` 原始 / `20 KiB` gzip 体积上限并生成 [web/dist/index.html](web/dist/index.html) 与 [web/dist/web-v1.json](web/dist/web-v1.json) |
| [web/test/](web/test/) | 基于 Node.js 原生测试框架（`node --test`）的单元测试套件（[core.test.ts](web/test/core.test.ts)、[ime.test.ts](web/test/ime.test.ts)、[drop_clip.test.ts](web/test/drop_clip.test.ts)），覆盖协议向量、Niri 布局/裁剪、输入映射、会话状态机、fMP4/MSE 解码池、Pointer Lock、中文 IME、文件拖放与双向图片剪贴板（29 项测试） |
| [tools/bench_ws.py](tools/bench_ws.py) | 零依赖 Python 3 WebSocket 连通探测与帧率/延迟/空闲 0 FPS 基准压测工具 |

---

## 使用与交互说明

### 从 Oronix 连接

1. 在手机端 Oronix 打开 **设置 → Aquicast 多窗串流（实验性）**，点击下载 **Aquicast Web 客户端**（自动从 `web/dist/web-v1.json` 按需拉取并强制校验 SHA-256）后开启 Aquicast。
2. 选择以下任一连接方式：
   - **USB / 本机回环（推荐，走 WebCodecs）**：在电脑执行 `adb forward tcp:18765 tcp:18765`，在浏览器打开复制的 `http://127.0.0.1:18765/#token=<32-hex>`。
   - **可信局域网 / USB 网络共享（需显式开启，自动降级 fMP4/MSE）**：在 Oronix 中开启「允许局域网 / USB 共享直连（明文 HTTP）」，用电脑或平板浏览器打开 `http://<手机IP>:18765/#token=<32-hex>`（若通过 Tailscale `*.ts.net` 等 HTTPS 反代访问则自动走 WebCodecs）。

### 工作台控件与快捷键

| 控件 / 快捷键 | 功能 |
| :--- | :--- |
| 顶栏 `1\|2` | 切换 Niri 单列（`100%`）与双列（`50% / 50%`）布局 |
| 顶栏 `+` | 打开白名单远程应用启动器抽屉 |
| 顶栏 `Lock` / `Locked` | 手动获取或释放当前焦点窗口的浏览器 Pointer Lock（仅当客体请求指针锁时显示） |
| `Esc`（Pointer Lock 锁定态） | 释放浏览器鼠标锁定，并自动抬起所有锁定期间按住的鼠标键与键盘键 |
| `Alt+[` / `Alt+]` | 将焦点切至上一列 / 下一列窗口 |
| `Alt+滚轮`（或在标签条直接滚轮） | 横向滚动 Niri 窗口列（窗口 `<canvas>` 内的普通滚轮始终透传给 Linux 应用） |
| 顶栏 `Full` / `Copy` / `Paste` / `IME` / `Key` | 全屏切换（支持时自动启用 Keyboard Lock）、双向 UTF-8 剪贴板复制/粘贴、开关触控修饰键/IME 栏、重新输入令牌 |

---

## 从源码构建与测试

### 环境要求

- **Web 打包与单元测试**：Node.js 22+（支持直接运行 `node --test` TypeScript 测试）与 `esbuild`（`PATH` 或 `nix shell nixpkgs#esbuild`）。
- **CLI WebSocket 基准工具**：Python 3（仅使用标准库）。

### 构建与测试命令

```bash
# 1. 运行全部单元测试（24 项：黄金向量、Niri 布局、输入映射、会话、MSE/fMP4、Pointer Lock 与中文 IME）
cd web
npm test

# 2. 打包单文件 HTML 并同步更新 web/dist/web-v1.json（自动校验 48 KiB / 20 KiB 体积上限）
./build.sh

# 3. 可选：通过命令行对运行中的 Aquicast 发射端做连通与帧率/空闲基准探测
python3 ../tools/bench_ws.py --url "ws://127.0.0.1:18765/ws#token=<32-hex>" --duration 5
```

### 按需分发清单（`web/dist/web-v1.json`）

Oronix 会按协议大版本（`protocolMajor: 1`）从 [web/dist/web-v1.json](web/dist/web-v1.json) 按需检查更新，强制校验仓库锚定 HTTPS URL 与 SHA-256 摘要，并将 [web/dist/index.html](web/dist/index.html) 原子缓存在应用私有目录供离线使用。每次改动 `web/` 后都应运行 `web/build.sh` 重新生成 `index.html` 与 `web-v1.json`，确保体积与摘要完全一致。

---

## 安全说明

- **令牌仅经 URL Fragment 传递**：会话令牌只通过 `#token=<32-hex>` 传入，页面加载后立即经 `history.replaceState` 从地址栏抹除，并放入 WebSocket 首帧 `client_hello.auth` 提交（绝不进入查询参数或服务端访问日志）。
- **防跨站 WebSocket 劫持（CSWSH）**：发射端须严格拒绝重复 `Origin`、`"null"` 来源及跨源握手（`isAllowedCastWsOrigin`）。
- **明文局域网 HTTP 风险**：非 HTTPS 的局域网 / USB 网络共享直连模式以明文传输画面与键鼠输入，请仅在可信本地网络下临时启用；日常优先使用 USB `adb forward`（`127.0.0.1`）或 HTTPS 反代。
- **剪贴板边界**：仅同步纯 UTF-8 剪贴板文本（上限 `256 KiB`），绝不桥接 Wayland `zwp_primary_selection_v1`。

---

## 已知限制

- **音频**：Aquicast v1 暂不经网络传输音频，音频继续保留在宿主机侧（例如 Oronix AAudio）。
- **多端并发**：Aquicast v1 遵循单活跃客户端策略（新认证客户端以关闭码 `4003` 顶替旧会话）；多面板 XR 扇出将在后续版本演进。
- **浏览器 Pointer Lock 平台差异**：Chromium 在按 `Esc` 释放 Pointer Lock 后存在约 1.25 秒的平台重锁冷却期；不支持 `requestPointerLock` 的浏览器（如 iOS/iPadOS Safari）会自动隐藏锁鼠控件并维持绝对指针坐标模式。
- **明文 HTTP MSE 编码**：非安全上下文降级至 `MSE` 时统一使用基线 `atlas-h264`（`avc1.640033`），不启用 HEVC。

---

## 许可证

MIT — 详见 [LICENSE](LICENSE)。
