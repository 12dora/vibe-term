# Ghostty Wasm 终端运行机制

本文说明浏览器侧终端底座 `packages/ghostty-terminal` 的分层、初始化、输出 / 输入 / 尺寸链路、wasm 资产维护约束与保留的 xterm 兼容面；面向改动终端渲染与输入的开发者。

## 背景

WebUI 终端底座已从原先的 xterm 直连实现切换为 Ghostty wasm 兼容层。当前方案并不是在浏览器中运行一个完整的 Ghostty 应用，而是将 Ghostty 的 VT 内核编译为 wasm，在前端中承担终端状态维护、VT 输出解析、格式化渲染、键盘编码和粘贴编码等职责。

后端的 tmux 会话、pane 管理、WebSocket 协议、设备连接与数据转发仍由 gateway 和 ws-borsh 链路负责。Ghostty wasm 只负责浏览器侧的“终端语义执行”。

## 目标

- 在不改动页面层主要 contract 的前提下替换终端底座。
- 保留现有 `TerminalRef`、resize hook、选择状态机和 E2E 调试入口。
- 通过独立 workspace 包隔离 Ghostty wasm 细节，避免 `apps/fe` 直接依赖底层导出。

## 整体结构

当前关键层次如下：

1. `apps/fe` / `packages/panels`
   - 页面层与业务面板；不直接接触 wasm。
2. `packages/terminal-ui`
   - 终端组件、渲染面（surface）、pane 数据面接线、resize / 触控 / 键盘策略。
3. `packages/ghostty-terminal`
   - Ghostty wasm 加载器。
   - C API 封装和结构体读写。
   - 终端控制器、输入事件桥接、canvas 渲染与 xterm 兼容 buffer。
   - 包内提交 `ghostty-vt.wasm` 与对应 metadata，由维护脚本手动更新。
4. `vendor/ghostty`
   - Ghostty 官方源码 submodule。
   - 锁定版本由 superproject gitlink 决定，包内 metadata 会镜像当前锁定 commit。

## 运行时职责分配

### 后端负责什么

- tmux 会话和 pane 的真实生命周期。
- 终端输出收集、输入转发和设备连接管理。
- canonical 数据面：`PaneData`、`Screen*` / `History*` 事务、`ResizePaneV11` 等 ws-borsh 消息。
  （1.1.23 之前这里是 `TERM_HISTORY` / `TERM_OUTPUT` / `TERM_RESIZE` / `TERM_SYNC_SIZE`，
  这四个 kind 已随整条 legacy 状态流删除，见 [ws-borsh v1 规范](./ws-borsh-v1-spec.md)。）

### Ghostty wasm 负责什么

- 解析从后端收到的 VT 字节流。
- 维护屏幕内容、scrollback、viewport 和终端 mode。
- 按当前终端状态提供渲染网格（行 / cell / 光标 / 调色板）与纯文本。
- 把浏览器键盘事件编码成终端输入字节序列。
- 按终端 mode 对粘贴文本做 bracketed paste 编码。

### React 终端组件负责什么

- 创建和销毁终端控制器实例。
- 将 ws-borsh 的历史输出和实时输出喂给 Ghostty。
- 将 Ghostty 编码后的输入重新发回 gateway。
- 协调主题、输入模式、尺寸同步、移动端交互和 E2E 探针。

## 初始化链路

入口在 `packages/terminal-ui/src/components/Terminal.tsx`。

组件挂载后会调用 `createTerminalController(...)`，创建过程位于 `packages/ghostty-terminal/src/terminal.ts`：

1. 调用 `getGhosttyBindings()` 加载 `ghostty-vt.wasm`。
2. 通过 `ghostty_type_json()` 读取 wasm 导出的类型布局信息。
3. 创建以下核心句柄：
   - `terminalHandle`：终端状态实例。
   - `keyEncoderHandle` / `mouseEncoderHandle`：键盘与鼠标编码器。
   - `renderState`：渲染状态资源（`render-state.ts` 的 `createRenderState`），每帧从 wasm 读回网格。
4. `open(container)` 时创建 `.xterm` 风格 DOM（`terminal-dom.ts`）、隐藏 `textarea`、内容表面，
   并把 `CanvasRenderer` 挂到渲染协调器（`TerminalRenderCoordinator`）。
5. 选区文本经全局探针 `__vibetermE2eTerminalSelectionText` 暴露给 E2E；其余 E2E 入口由
   `packages/terminal-ui` 侧的组件提供。

只读场景（设置页字体预览、分享日志回放）不要再复制一份 `createTerminalController`：
走 `packages/terminal-ui` 的 `ReadOnlyTerminal`（与普通终端同一套字体 / 字号 / 行高 / 主题 / 复制方式，
同一套选区 chrome，禁粘贴）。`TerminalPreview` 是它的薄封装。画布显式定宽高时必须清掉
`inset` / `right` / `bottom`（保留 `left`/`top = 0`），否则绝对定位被右锚定，平移视口会裁掉左侧列。
回放窗的首次 `fit` 要等容器有真实尺寸（对话框 zoom 期间是 0×0）。见 [终端分享 · 录制与回放](./terminal-share.md)。

其中，wasm 只会按模块级 Promise 懒加载一次，避免严格模式和多终端实例重复初始化。

## wasm 资产维护约束

- 运行时只读取 `packages/ghostty-terminal/src/assets/ghostty-vt.wasm`。
- 对应的版本信息记录在 `packages/ghostty-terminal/src/assets/ghostty-vt.meta.json`。
- 手动维护入口：`bun run --filter ghostty-terminal update:wasm`
  - 从当前锁定的 `vendor/ghostty` submodule 编译 wasm。
  - 覆盖包内 `ghostty-vt.wasm`。
  - 同步写回 metadata（锁定 commit、sha256、文件大小）。
- 自动化入口：`bun run --filter ghostty-terminal verify:wasm`
  - 只校验 wasm 与 metadata 存在。
  - 只校验 metadata 中记录的 commit 是否与当前锁定的 `vendor/ghostty` gitlink 一致。
  - 不触发任何编译。

这意味着自动化流程遵循“never build, only verify”，避免在测试、构建或 CI 中拉起 Zig / Ghostty 编译链。

## 输出链路

后端输出进入浏览器后的执行路径如下：

1. canonical 状态流经 `PaneSinkRegistry` 分发到该 pane 的 sink
   （`packages/terminal-ui/src/components/hooks/usePaneSinkRegistration.ts` 的
   `onOutput` / `onScreenSnapshot` / `onHistoryPage` / `onRebase`）。
2. 渲染面对换行做最小归一化，主要是把裸 `\n` 补成 `\r\n`，避免列位置异常。
3. 调用终端实例的 `write(...)`。
4. `GhosttyTerminalController.write(...)` 内部调用 `ghostty_terminal_vt_write(...)`。
5. Ghostty 更新内部终端状态后，控制器通知 `TerminalRenderCoordinator`（`terminal-render-coordinator.ts`
   + `terminal-render-loop.ts`）在下一帧渲染。
6. 渲染一帧的过程：
   - `render-state.ts` 从 wasm 读回本帧的行 / cell / 调色板 / 光标，并在读取过程中顺带算出**行级 dirty**
     （内核本身恒报 `full`，见 [热路径性能](../development/performance-hot-paths.md) 第 6 节）；
   - `CanvasRenderer`（`canvas-renderer*.ts`）负责分层：主层画网格内容，另有独立的选区层与光标层，以及按需创建的预测回显层（见 [预测回显](./predictive-echo.md)）。主层有两条实现：有硬件 WebGL2 时走 GPU 主层（`webgl-*.ts`，独立 chunk 懒加载，首帧先由 Canvas 2D 画出），否则走 Canvas 2D 主层（`canvas-main-layer.ts`，按行重绘 + 滚动 blit），见下文「主层渲染」；
   - `TerminalBuffer`（`terminal-buffer.ts`）用同一份行文本维护 xterm 兼容视图（`buffer.active`），
     scrollbar 数据同步 viewport / baseY / length。

因此页面上的终端内容是 Ghostty 维护的终端状态读回后由 canvas 绘制的结果，既不是前端自己解释 ANSI，
也不是 formatter 出的 HTML。

写入与渲染的节流规则：

- 不可见的保活 pane（`setRenderSuspended(true)`）不解析输出：字节进 `terminal-output-sink.ts` 的待写缓冲（上限 4 MiB），恢复可见时一次 `writeVt` 解析；期间任何读写内核状态的入口（resize、滚动、模式快照、按键 / 粘贴 / 鼠标编码）先把缓冲落地。超过上限丢弃缓冲并走 `TerminalSurface.rebase('pane_gap')` 重取首屏。
- 输出触发的帧在输出以 ESU（DECRST 2026）收尾、或距上次写入已静默 ≥1 ms 时当帧落光标，否则挂到下一帧（防止光标停在应用重绘中途的笔尖位置）。
- 链接工作避开输出流（`terminal-link-overlay.ts`）：OSC 8 URI 预热只在指针悬停 / 修饰键查询后的 2 s 窗口内随帧进行；正则检测与下划线只在输出静默 ≥120 ms 后重算，持续不停的输出最多顺延 1 s。已画的下划线逐段复核（`link-underline-tracker.ts`），不整层清空：每段记下画下时段内各格与左右边界格的文字 / 宽度类别 / OSC 8 标记（左边界是宽字符尾格时连主格一起记，窄格 `''` 与 `' '` 视为相同）；视口滚动按绝对行平移、移出视口的丢弃；脏行只在段自身格子或边界变化时丢该段（行首闪烁的 ●、链接后的计时器不影响），贴着软换行接缝的段（含末列为 spacer-head 的情况）在同一逻辑行任一其它可见行变脏时也丢；整屏上移时被丢的段可落到最近的同签名脏行（等距或位置被占则放弃；OSC 8 段还要求目标行同列的 URI 与画下时记录的相同，只在内核与已渲染行一致时读，读不到即放弃）。重算时若内核不同步且有未解析 URI 的 OSC 8 行，已有下划线保持不动，借下一帧预热后整体替换。集合不变时不碰画布，变了一次 `clearRect` + 落笔原子替换。resize / reset、换渲染器、挂起（隐藏保活面板）与销毁时 `reset()` 清层；层位图被 canvas 尺寸赋值清空后（含选区拖拽期间的整帧重画）按现有段立即重画，换主题时用新前景色重画。

### 主层渲染

| | GPU 主层（WebGL2） | Canvas 2D 主层 |
| --- | --- | --- |
| 启用条件 | 有 WebGL2 且驱动不是软件实现（SwiftShader / llvmpipe 等） | 其余情况；GPU 层上下文丢失、图集 2 s 内重置超过 3 次时本实例永久回退 |
| 文字 | 字形图集（`glyph-atlas.ts`）：按（文本、字形变体、前景色、跨度）用 `fillText` 光栅一次，裁到墨迹边界，存预乘 RGBA 页（≤4 页，每页 ≤2048²），纹理数组 + 实例化绘制 | 按样式 run `fillText` |
| 块元素 / 装饰线 | 复用 `drawBlockElement` / `drawCellDecorations` 的几何，转成纯色实例 | 同左，直接 `fillRect` |
| 增量 | 行实例按 `cells` 数组身份缓存（render-state 对未变的行复用同一数组，滚动位移也复用），只重建变化的行；每帧整屏三次绘制（底色 → 字形 → 前景纯色） | 脏行 ±1 邻行两遍重绘 + 滚动 blit |

- 按真实前景色光栅而不是白色蒙版再着色：Skia 的文本伽马随颜色亮度变化，按色光栅才与直接 `fillText` 一致。代价是逐字真彩渐变会快速占满图集，图集满时整体重置并递增代号（行缓存随之失效），反复重置即回退 2D。
- 连写字体：同样式连续的 ASCII 标点（`->`、`!=`、`===` 等）作为一个多格条目光栅，保留连字；括号、引号、逗号、分号不参与合并，跨度 ≤ min(8, `maxTextRun`)；字母类上下文替换（如 Fira Code 的 `0x`）按格绘制，不再成形。
- GPU 主层逐格对齐网格；2D 路径的 run 绘制在字体 advance 与 cell 宽不一致时（缺字回落字体、组合记号）会漂移，GPU 路径没有这个问题。
- 字体到达（`document.fonts` 的 `loadingdone`）只在到达的字体属于本终端字体栈时才处理：图集整体失效，打整屏重画标记并排到下一帧；BSU（DECSET 2026）期间只留标记，等 ESU 或 2026 兜底帧再画。切换主层（GPU ↔ 2D）仍同步重画。DPR / 字号变化随 resize 重建图集。
- 隐藏 pane 挂起渲染时释放 GPU 上下文（浏览器限制同页活动 WebGL 上下文数），恢复时同步重建。

## 输入链路

输入仍然通过浏览器事件进入，但编码职责已经切到 Ghostty：

1. 控制器在 `open()` 时创建一个隐藏 `textarea` 作为输入焦点承载。
2. `keydown` / `keyup` 事件进入 `encodeKeyboardEvent(...)`。
3. 该函数将浏览器事件转换为 Ghostty 需要的：
   - key code
   - modifier mask
   - composing 状态
   - 可选 UTF-8 字符
   - 可选 unshifted codepoint
4. 调用 `ghostty_key_encoder_encode(...)` 得到终端输入字节流。
5. 控制器通过 `onData(...)` 把编码结果抛回 React 组件。
6. `Terminal.tsx` 再调用 `sendInput(...)` 发给后端。

粘贴文本则通过 `ghostty_paste_encode(...)` 处理。若终端启用了 bracketed paste mode，则 Ghostty 会自动输出带包裹序列的内容。

触控板按主轴累计像素，满一格才滚动。普通屏滚动本地历史，备用屏优先使用应用请求的鼠标协议。前台为 `codex` 且未开启鼠标跟踪时，终端在备用屏发送纵向滚轮和无修饰左键单击，拖动保留本地选区。触屏上下滑动（含惯性与双指滚动）经 `handleViewportGesture` 共用这条 Codex 备用屏滚轮回退，同样按触摸点换算单元格坐标。滚轮与单击共用指针到终端单元格的坐标换算。Codex 会根据位置决定滚动区域，固定上报左上角会导致后续滚动失效。部分 Codex 版本忽略侧聊的关闭按钮，网关仅在收到首行同格的按下和抬起、复核前台程序和备用屏、确认命中唯一的侧聊关闭按钮后，才通过默认快捷键切到右侧并关闭该标签。离开备用屏、切回 shell 或恢复快照期间停止转发，不模拟方向键。

鼠标上报模式下的滚轮 / 触控板滚动走同一条 `onData` 路径，但不是逐行发送：`mouse-report-batcher.ts` 把一次手势的所有 SGR 序列合成一条数据、16 ms 内的后续手势并入同一条，节点网关再按序列拆开、一次只写一个进 pty（原因与取舍见 [热路径性能](../development/performance-hot-paths.md) 第 10 节：Claude Code 会整块丢弃含多个鼠标序列的读取）。键盘 / 粘贴 / 非滚轮鼠标事件会先冲刷待发批次，保证顺序。

鼠标跟踪模式的约束（避免向未开启鼠标模式的程序注入 `ESC[<35;col;rowM` 之类的报告）：

- 1000 / 1002 / 1003 互斥：内核逐位记录，因此每段输出解析后由 `OutputModeScanner`（`terminal-input-modes.ts`）按字节顺序扫描 `CSI ? Pm h|l`，按 xterm 语义得出最终效果并纠正内核：最后置位的协议生效；DECRST 其中任一个（含非当前协议，如 1003h → 1000l）即整体关闭；RIS 全清。纯文本块用 `indexOf(ESC)` 跳过，跨 write 拆开的序列可续接。1006 只改编码，不影响跟踪。
- 离开备用屏（DECRST 47 / 1047 / 1049）且之后没有再开启跟踪时，清掉跟踪模式。xterm.js 与 ghostty 内核退出备用屏都不动跟踪模式，这是 VibeTerm 的额外约束：TUI 退出时没关上报，鼠标报告也不会泄漏给 shell。判定按输出字节：扫描器按流跟踪是否处于备用屏（创建、RIS、快照恢复时按内核校准），只有此前确实在备用屏才清；主屏收到多余的 1049l 不影响。序列中途的 C0 / DEL 不打断序列，参数超过 24 个的 CSI 整条忽略（与内核一致）。
- 裸悬停（无按钮 motion）只在 1003 下上报；拖拽 motion 只在按住按钮且为 1002 / 1003 时上报。拖到窗口外松开导致 `mouseup` 丢失时，下一次 `buttons=0` 的移动补发释放并结束拖拽，不再发按钮为空的 motion。
- `TerminalSurface` 在收到 rebase（缺口、重连、缓存淘汰）的瞬间调用 `clearMouseTrackingModes()` 静音鼠标上报，恢复期间到达的 live 字节同样静音，直到下一份 canonical 快照落地；快照带 bit7 模式位图时由位图重新决定，旧版 gateway（无 bit7）保持关闭。静音期间指针行为等同普通终端（本地选区可用）。

## 链接

终端里的链接分两类，命中、下划线与打开都由同一套规则决定（`link-open-policy.ts`）：

- **显式链接（OSC 8）**：应用用 `ESC ] 8 ; params ; URI ST` 声明的链接。Claude Code、Codex 把所有 URL（含 markdown `[文字](URL)`）都这样输出，长 URL 被 TUI 硬换行成多段时每段都带完整 URI。节点网关的输出解析器把 OSC 8 重编码为 ST 终止的规范形式后转发（参数 ≤ 256 B、URI ≤ 4096 B，超限、畸形或含控制字节整段丢弃并补发关闭序列）；快照与历史页走 `capture-pane -e`，本身带 OSC 8。前端在读行时从 raw cell 位里取每格的 hyperlink 标记，URI 只对带标记的格子经 `ghostty_grid_ref_hyperlink_uri` 读取，按行 `cells` 身份缓存（`explicit-links.ts`）。缓存只在内核与已渲染行一致时写入，避免 BSU 清屏重绘、渲染前写入等窗口把错误 URI 缓存到会被复用的行上：指针悬停窗口内 `renderNow` 取完行后立即预热；下划线重算时若内核与屏上不同步且有未解析的 OSC 8 行，排一帧，在该帧取完行后预热并当帧补画下划线（保活 tab 切回后下划线不丢）。点击 / 轻点命中时，若指针所在行未解析、内核不同步且不在 BSU 内，先 `renderNow()` 出一帧再按屏上内容命中（触屏无悬停时的首击也能打开）。只接受 `http:` / `https:`，`file:` 按文件链接校验，其它协议不算链接。
- **文本链接**：对没有 OSC 8 的格子按正则识别 URL 与文件路径（`link-detector.ts`），与显式链接重叠时以显式为准。

打开规则：

- 平台主修饰键（macOS Cmd，其它 Ctrl）+ 单击：任何链接按下即打开，优先于鼠标上报。
- 无修饰单击（同一格按下松开、未拖选、非双击）：应用未开鼠标上报时任何链接都打开；开了上报时只打开显式链接，且这次按下、松开都不上报给应用，文本链接照常上报（vim 等仍可点击定位）。
- Shift、Alt 及非平台修饰键单击不打开链接；从链接上拖动仍是选区。
- 移动端轻点按无修饰单击处理；打开链接时不上报、不唤起软键盘。
- 悬停：会打开的位置显示手形光标；显式链接的可见文字与 URI 不同（markdown 链接、硬换行的片段）时用原生 `title` 显示完整 URI。

已知限制：同一位置用相同文字、相同样式重写但改指向另一 URI 时，内核单元格只有布尔标记，渲染层看不出变化，沿用旧 URI，直到该行内容变化。

## IME 与移动端输入

当前实现保留了一个最小、可测的 IME 处理策略：

- `compositionstart` 标记进入 composing 状态。
- `compositionend` 仅在事件本身携带最终文本时发送输入。
- 取消组合输入时不发送 fallback 文本。
- 非 composing 的 `beforeinput` 直接作为普通文本输入发送。

这样可以满足当前移动端 E2E 的直接输入、IME 提交、取消组合输入和粘贴行为约束。

## 尺寸同步链路

尺寸同步仍由 `useTerminalResize` 管理，Ghostty 控制器只提供测量和 `resize(...)` 能力：

1. `FitAddon.proposeDimensions()` 或容器尺寸回退逻辑计算目标 `cols/rows`。
2. `useTerminalResize` 根据场景决定发 `resize` 还是 `sync`。
3. 调用终端实例的 `resize(cols, rows)`。
4. 控制器内部执行 `ghostty_terminal_resize(...)`。
5. 新尺寸继续通过 ws-borsh 协议与后端 pane 尺寸收敛。

这里保留了与旧实现接近的接口形状，因此页面层和现有 resize 测试不需要大面积改写。

## 为什么还保留 `.xterm` 风格接口

虽然底层不再使用 xterm，但兼容层仍保留了以下表面形状：

- `.xterm`、`.xterm-screen`、`.xterm-helper-textarea` 等 DOM 类名（canvas 直接挂在 `.xterm-screen` 上）；
- `buffer.active.baseY / viewportY / length / getLine()`（`TerminalBuffer` 只保存当前视口文本）；
- `_core._renderService.dimensions.css.cell`；
- `FitAddon`（`proposeDimensions()` 仍是尺寸测量入口）；
- `getSelectionViewportRect()`：当前选区在 **client 坐标** 的并集包围盒（`unionSelectionViewportRect`，裁到画布可见区）；无选区或已滚出视口时 `null`。类型 `GhosttySelectionViewportRect` 从包入口导出。选区工具条用它锚定，见 [移动端软键盘](./mobile-keyboard.md) §3。

这样做的目的不是继续依赖 xterm，而是降低页面层、移动端交互逻辑和既有 E2E 的迁移成本。

## 关键文件

- `packages/ghostty-terminal/src/ghostty-wasm.ts`
  - Ghostty wasm 导出封装、结构体布局读写、formatter / key / mouse / paste 调用。
- `packages/ghostty-terminal/src/terminal.ts`
  - 终端控制器、DOM 适配、输入事件桥接、渲染调度入口；`getSelectionViewportRect()` 经 `TerminalSelection.viewportRect` 接线。
- `packages/ghostty-terminal/src/selection-viewport-rect.ts`
  - `unionSelectionViewportRect`：选区单元格矩形并成 client 包围盒，裁到画布可见区。
- `packages/ghostty-terminal/src/{render-state,canvas-renderer,terminal-render-coordinator}.ts`
  - 渲染状态读回与行级 dirty 判定、分层绘制（含选区层 / 光标层 / 预测层）、帧调度。
- `packages/ghostty-terminal/src/{accelerated-layer,canvas-main-layer,glyph-atlas,webgl-*}.ts`
  - 主层的两条实现：GPU 主层的选择 / 回退与懒加载、Canvas 2D 主层、字形图集、WebGL2 实例化绘制。
- `packages/ghostty-terminal/src/headless.ts`
  - 服务端 headless 模拟器（gateway 的 `run_command` / 读屏用，见
    [终端 Agent](./terminal-agent.md) §5）。
- `packages/terminal-ui/src/components/Terminal.tsx`
  - 与 ws-borsh、主题、输入模式、resize hook 和页面层 contract 的连接点。
- `packages/terminal-ui/src/components/ReadOnlyTerminal.tsx`
  - 只读 Ghostty 组件（预览 / 回放）；`TerminalPreview` 是薄封装。
- `packages/terminal-ui/src/components/useTerminalResize.ts`
  - 容器测量、sync/resize 防抖和尺寸上报策略。

## 当前边界

- 当前只覆盖 VibeTerm 真实使用到的能力，不追求完整 xterm API 等价。
- 渲染是 canvas：主层 WebGL2（字形图集）或 Canvas 2D（按行 dirty 重绘），选区、光标与预测回显各自成层；不做 DOM 逐 cell。
- 同一个 wasm 内核还被 gateway 以 headless 形式复用（服务端读屏与 `run_command`）。

## 结论

当前 Ghostty 在 WebUI 中的实际角色是“浏览器内的终端解释与编码内核”。它取代了原先 xterm 在终端语义层的职责，但没有接管 tmux 会话管理、ws 协议或页面级状态流。整个方案的核心价值在于：

- 终端语义由官方 Ghostty VT 内核提供；
- 页面层继续沿用原有 contract；
- wasm 细节被封装在独立包中，便于后续维护和升级。
