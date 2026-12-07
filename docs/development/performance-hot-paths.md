# 热路径性能：基准脚本与已落地的优化

本文记录终端字节从 tmux 到浏览器整条链路上的热路径优化（解析器零拷贝、retention 增量记账、canonical 帧精确尺寸、渲染桥行级 dirty、history 单次写入、编解码校验、React 订阅切片）、对应的基准脚本与实测数据，以及 Rust / WASM 移植的评估结论；面向改动这些热路径的开发者。前端流畅度与静态缓存见 [前端性能](./performance-frontend.md)。

## 背景

热路径的原则是「按实际增量付费」而不是「按最坏情况一律付全价」：解析器不逐字节 push 数组再整段复制、retention 不对每个分段全表扫描排序、canonical 帧尺寸不用 Borsh 实编做二分探测、Ghostty 渲染桥不每帧读满全屏 cell、history 每到一页不重排整个终端。每个改动都有可复跑的基准脚本。

## 目标与非目标

- 目标：降低 gateway 与前端在**持续输出**下的 CPU 与分配量；给关键热点留可复现基准；给内存无界增长的位置补硬上限。
- 非目标：不改 wire 协议语义、不改终端渲染的可观测字节流、不引入新的原生依赖。所有改动都先写特征化测试锁住既有行为，再改实现。

## 基准脚本

| 命令 / 路径 | 覆盖 |
| --- | --- |
| `bun run bench:parser`（`apps/gateway`） | pane VT 解析与 control-mode unescape 吞吐 |
| `bun run bench:retention`（`apps/gateway`） | retention `ingest()` 在不同 pane 数与分段大小下的耗时 |
| `bun run bench:frame-sizer`（`apps/gateway`） | canonical 帧尺寸计算与 `sendPaneData` |
| `packages/ghostty-terminal/bench/render-bridge.bench.ts` | 渲染桥 `updateRenderState + iterateRows + LineModel` |
| `packages/ghostty-terminal/bench/canvas.bench.mjs` | canvas 渲染器 run 批绘 |
| `apps/gateway/bench/control-output-pipeline.bench.ts` | 控制模式输出管线端到端 |
| `apps/gateway/bench/envelope-view.bench.ts` | mesh 中继只读 kind/seq 的 view 解码 |
| `packages/shared/bench/ws-wire-path.bench.ts` | 浏览器侧 canonical 帧解码 |
| `packages/panels/src/files/files-tree-render.bench.tsx` | 文件树 500 行 SSR |
| `apps/fe/bench/scroll-bench.ts` + `scripts/slow-mouse-tui.py` | 浏览器滚轮→远端 TUI 端到端：收发消息数、收敛时间、帧间隔，以及慢速 TUI 探针的实际滚动 / 丢弃行数（见第 10 节） |

bench 文件不是测试，`bun test` 不会发现它们，需手动跑。

## Gateway

### 1. Pane 解析器零拷贝

`unescapeControlModeData` 先 `indexOf(0x5c)`，**无反斜杠时直接返回 `subarray` view**，不再分配。`pane-stream-parser` 从「逐字节 switch + `number[]` push + 末尾整段复制」改为区间扫描写入可增长 `Uint8Array`：普通字节 run 用 `buf.set` 整段拷贝，只有控制序列进 handler；`findFirstOf2` 先用 `indexOf` 找主终止符再线性找次终止符，消除「找不到 BEL 就扫到 chunk 末尾」的 O(n²)；tmux passthrough 的结束回放从 `processByte` 递归改为入栈迭代。

1 MiB 输入：

| 输入 | BEFORE | AFTER | 加速 |
| --- | ---: | ---: | ---: |
| plain-ascii | 75.8 MB/s | 1639.6 MB/s | **21.6×** |
| ansi-heavy | 41.8 MB/s | 46.1 MB/s | 1.10× |
| osc-kitty-clipboard | 28.4 MB/s | 28.6 MB/s | 1.01× |
| tmux-passthrough | 34.1 MB/s | 38.5 MB/s | 1.13× |
| unescape（无转义） | 1382.5 MB/s | 40233 MB/s | **29.1×** |
| unescape（含转义） | 1146.0 MB/s | 1129.1 MB/s | 0.99× |

plain ASCII 是大块 `%output` 的主形态，收益集中在此。ANSI/OSC 密集输入仍必须逐序列检查（DEC 2031 / kitty / clipboard / OSC 133），memcpy 的赢面被控制序列密度吃掉——这是上限，不是遗留。

### 2. Retention 增量记账

`ingest()` 不再对所有 pane 做 `sweep()` 与 `Array.from + filter + sort`。全局 `retainedBytes` 随 append / trim / checkpoint / makeCold / epoch rotate / pane 删除增量维护；单次 ingest 只处理当前 pane 的 replay 字节上限与 TTL。全局 sweep 只在定时器、订阅变更（`refreshModes`）或 `retainedBytes` 越过 `maxRetentionBytes` 时运行。hot pane 用 Map 索引，`hot_limit` 只在 implicit 数量超额时排序；`retention_limit` 的最老 replay chunk 用懒 min-heap，不再每踢一条就全表 `filter + sort`。驱逐顺序由改动前写好的表征测试逐条锁定。

`bun run bench:retention`（每组 8000 次 ingest，µs/ingest）：

| pane 数 | 分段 | BEFORE | AFTER | 加速 |
| ---: | --- | ---: | ---: | ---: |
| 10 | 1 KiB | 2.77 | 1.03 | 2.7× |
| 10 | 16 KiB | 3.54 | 2.59 | 1.4× |
| 100 | 1 KiB | 8.57 | 0.62 | 14× |
| 100 | 16 KiB | 9.72 | 2.24 | 4.3× |
| 500 | 1 KiB | 36.44 | 0.64 | **57×** |
| 500 | 16 KiB | 35.91 | 2.00 | **18×** |

改前 per-ingest 随 pane 数线性增长；改后 1 KiB 路径与 pane 数无关，16 KiB 的剩余成本主要是 `copyBytes`。

语义上唯一的变化：其它 pane 的 replay TTL 不再在每次 ingest 时顺带清理，改由定时器 / 订阅变更 / 越过全局 cap 触发；定时器 deadline 补上了 `oldest replay + replayTtlMs`，避免 TTL 只能等到 grace/hot 边界才生效。

### 3. Canonical 帧精确尺寸

原来 `eventFits()` 每次完整 Borsh 序列化，`maxVariableDataBytes()` 用二分探测（1 MiB 上限约 20 次，每次新建 `Uint8Array`）。现在新增 `apps/gateway/src/ws/canonical/encoded-size.ts` 按 schema 直接算 payload 字节数（定宽字段 + `u32` 长度前缀 + option tag + enum tag + 16 字节 envelope），一次算出最大 data；按 `(eventKind, deviceId, paneId, serverEpoch 长度, paneEpoch 长度)` 缓存；已按 max 切好的 PaneData / ScreenChunk / HistoryChunk 走 `sendFitted()`，不再二次 `eventFits`。

| 路径 | cap | BEFORE hot | AFTER hot | fitChecks BEFORE → AFTER |
| --- | --- | ---: | ---: | --- |
| `maxPaneDataBytes` | 4 KiB | 357.49 µs | 872 ns | 12 → 0 |
| `maxPaneDataBytes` | 64 KiB | 1.82 ms | 227 ns | 16 → 0 |
| `maxPaneDataBytes` | 1 MiB | 5.52 ms | 254 ns | 20 → 0 |
| `sendPaneData` | 4 KiB | 219.31 µs | 4.40 µs | 14 → 0 |
| `sendPaneData` | 64 KiB | 2.02 ms | 11.49 µs | 19 → 0 |
| `sendPaneData` | 1 MiB | 5.42 ms | 10.88 µs | 23 → 0 |

即 sizing 约 400×–20,000×、`sendPaneData` 约 50×–500×，且计算结果（maxData）前后逐位一致，由 64 组随机 size-invariant 测试钉死。出站时仍需在 codec 编一次 envelope——那不属于 sizing。

### 4. 其它 gateway 侧细节

`notificationThrottles` 有 TTL prune（默认 30 s 一次）；入站 WS 帧不 `new Uint8Array(message)` 整帧复制——`decodeEnvelope` 走 zorsh `b.bytes()` 本就会把 payload 拷进新数组，不会把底层 buffer 留过回调。（1.1.23 前 legacy 选择切换的输出门控有独立的字节上限；该门控已随 legacy 状态流删除，canonical 下由 `SourceGap` + 重取整屏承担同一职责，见 [ws-borsh 状态机](../architecture/ws-state-machines.md)。）

### 5. DB 索引与 seq 分配

先用 `EXPLAIN QUERY PLAN` 验证再加索引，只加了两条（迁移 `drizzle/0018_agent_query_indexes.sql`）：

| 查询 | BEFORE | AFTER |
| --- | --- | --- |
| `agent_queued_messages WHERE session_id=? ORDER BY seq` | `SCAN` + `TEMP B-TREE FOR ORDER BY` | `SEARCH USING INDEX agent_queued_messages_session_seq_idx` |
| `agent_confirmations WHERE session_id=? AND status='pending' ORDER BY created_at` | `SCAN` + `TEMP B-TREE FOR ORDER BY` | `SEARCH USING INDEX agent_confirmations_session_status_created_at_idx` |

`appendAgentMessage` / `enqueueAgentMessage` 从「`max(seq)` + `INSERT` + `SELECT by id`」三趟同步语句收成一条 `INSERT … (SELECT COALESCE(MAX(seq), -1) + 1 …) RETURNING *`（用 `-1` 保持既有 0-based 语义）。`db/watch.ts` 另有 `listWatchRulesWithState()`（单条 LEFT JOIN），watch 列表接口尚未切换到它。

## 前端

### 6. Ghostty 渲染桥

调研结论先行：**当前 wasm 构建没有任何 damage / row-version / 内容哈希导出**，`ghostty_render_state_get(state, 3)` 每帧恒返回 `full`，每行的 `row_dirty` 恒为 `1`——也就是说改动前 canvas 每帧都在全屏重画，`dirty === 'partial'` 分支从未被真实数据触发过。

因此行级 dirty 只能在「反正要读」的过程中顺带算出来：

- `bindings.view()` 缓存整块 `DataView`，按 `memory.buffer` 对象身份判失效（不能省——`ghostty_render_state_update` 帧内会 `memory.grow` 导致 detach）。
- 每个 render state 一块常驻暂存区，替代原先每次读取一对 `alloc/free`。
- 调色板/meta 按 `snapshotVersion` 跨帧缓存，颜色变更靠 784 字节 memcmp 判定，不再每帧重建 256 个 palette 对象。
- style 打包成整数键内插，颜色按 `(r<<16)|(g<<8)|b` 内插；cell 与整行在内容未变时复用上一帧对象，行内容全同则整行复用并把 `row.dirty` 置 `false`。
- 迭代结束后把内核恒报的 `full` 按实际变化行数降级为 `partial` / `clean`；首帧、resize、主题切换一律保持 `full`。
- Canvas 侧：选区层与光标层记住上次画过的矩形与颜色，未变则整帧不动笔；光标重画只 `clearRect` 上一格。颜色/字体缓存键从字符串改为打包整数与定长数组。

120×40，120 个计时帧（`updateRenderState + iterateRows + LineModel`，不含 canvas）：

| 场景 | BEFORE mean | AFTER mean | 提升 |
| --- | ---: | ---: | ---: |
| full update（40/40 行重写） | 6.75 ms | 1.37 ms | 4.9× |
| single dirty row（1/40） | 6.41 ms | 1.24 ms | 5.2× |
| 20% dirty rows（8/40） | 6.55 ms | 1.28 ms | 5.1× |

下游效果更关键：single dirty 场景每帧判脏行数 40.0/40 → **0.8/40**，20% 场景 40.0/40 → 8.0/40，`meta.dirty` 非 `full` 的帧数 0/120 → 120/120。主画布从「每帧重画 4800 个 cell」变成「每帧重画约 1–8 行」，这部分收益不在上表毫秒数里。每 cell 的 wasm 导出调用 24.82 → **8.97**（−64%），`bindings.view()` 17.76 → 7.82 且不再每次 `new DataView`。

### 7. History 分页单次写入

gateway 的 history 是**自新向旧回溯**（`lineStart` 逐页递减，行号 0 最老），终端只有 append 原语、无法向 scrollback 顶部插入，所以落地 history 必须 reset + 整屏重排。现在页只在 `TerminalSurface` 里累积，取满时只重排一次（见第 10 节），逐页重排的 O(P²) 已不存在；下面的基准记录的是逐页重排时代的单次重排优化，仍然有效：新增 `buildCanonicalSnapshotPayload` 一次性拼出「清屏前缀 + 升序 history + 快照正文」，`writeCanonicalSnapshot` 从 `2P+2` 次 `terminal.write()` 降为**单次**；每页规范化字节用 `WeakMap` 缓存，`TextDecoder.decode` + 两次正则改写从每次重排重做变为每页只算一次。

64 页 × 128 KiB：

| 实现 | write 调用 | 交给终端的字节 | 耗时 |
| --- | ---: | ---: | ---: |
| legacy | 4288 | 263.4 MiB | ≈133 ms |
| batched | 64 | 263.4 MiB | ≈21 ms |

write 调用 −98.5%，CPU −84%（省掉的是 O(P²) 的 `TextDecoder` + 正则，剩下的是 O(P²) 的 memcpy）。字节流逐字节不变，由改动前写好的特征化测试锁死。

同时把 `applyHistoryPage` 的校验拆到 `terminal-history-validation.ts`，用判别联合把「结构性断链需重取首屏」（7 种 `recover`）与「容量到顶只停止分页」（2 种 `stop_paging`）在类型上分开，结构性判定优先于容量判定。

### 8. Shared 编解码

canonical `assertCanonicalEncoding()` 原先对 decoded 对象**重新序列化并逐字节比较**，改为用 reader 直接验证长度/枚举/canonical 约束：

| 载荷 | 校验 BEFORE | 校验 AFTER | 加速 |
| --- | ---: | ---: | ---: |
| PaneData 64 B | 2.53 µs | 0.36 µs | 6.9× |
| PaneData 4 KiB | 51.58 µs | 0.12 µs | 421× |
| PaneData 31 KiB | 355.61 µs | 0.12 µs | **2970×** |
| SetPaneSubscriptions ×16 | 22.91 µs | 1.76 µs | 13.0× |

即校验开销从「解码成本的 2–4 倍」降到「解码成本的 5%–25%」。

metadata diff 用「目标 window 直查 + 懒建全局索引」而非「全量 clone + 多次线性查找」（**每次 apply 都建全量索引比全量克隆更慢**，P 个 Map 条目加 P 个位置对象的分配不比 P 次浅拷贝便宜）。40 windows × 16 panes / 10 upserts：19.36 µs → 4.89 µs（4.0×）。差分测试用 500 组随机快照 + 200 步连续 diff 对照参考实现逐字段比对。

### 9. React 订阅与缓存失效

- 侧栏设备树：`SideBarDeviceList` 不再订阅整张 `snapshots` 大表，改为按设备切片的 `useDeviceWindows` / `useDeviceOnline`；`DeviceRow` / `WindowRow` / `PaneRow` 全部 `React.memo`，handler 与 id 数组用 `useCallback` / `useMemo` 稳定引用。结果：设备 A 的 metadata patch 只让 A 的 `DeviceRow` 重渲染，A 内部只有被 diff 触碰的 window / pane 重渲染。
- 遗留：`device-tree-navigation.ts` 仍订阅整张 `snapshots`，根组件在任意 patch 上仍会重渲染（子行被 memo 挡住，代价从 O(全树) 降到 O(设备数)，未归零）。
- react-query 缓存失效：网关的 `KIND_SETTINGS_UPDATE` 此前只有 `site` 命名空间被消费，其余（llm / webhooks / telegram / weixin / devices / file-roots / terminal-shortcuts）跨端不失效。新增 `SettingsEventsInit` 把 10 个网关命名空间全量映射到对应 query key。
- Watch 规则列表去掉了逐行拉状态的 N+1（用 `getQueryCache()` 的 key 列表断言：列表渲染 3 条规则 → 新增 cache 条目 0）。

### 10. 终端滚动：鼠标上报的节奏写入与 history 预取

**症状**：Claude Code 等开启鼠标上报的 TUI 在会话很长时，浏览器里滚轮/触控板滚动粘滞、滚不到位，远端节点尤甚。

**真因（实测）**：Claude Code 每个 SGR 滚轮事件只滚一行并整屏重绘（DEC 2026 块，3.5–7 KB）；更关键的是它**一次 `read()` 里若含多于一个鼠标序列就整块丢弃**（同坐标 2 个、不同列 10 个、不同行 10 个、移动+滚轮混合，全部零输出）。浏览器原本每行发一条 `TerminalInput`，节点侧每条一个 `send-keys -H`；应用一忙，事件就在 pty 里堆成一个 read → 整批丢失。快机器上应用跟得上所以看不出来；用「30 ms 渲染 + 只认单序列」的慢速探针（`scripts/slow-mouse-tui.py`）以 120 Hz 发 100 行，改前只滚 35 行、丢 63。

**落地**：

- 节点网关 `pane-input-pacer.ts`（挂在 `DeviceSessionRuntime`，本地与 SSH 连接共用）：纯鼠标序列的输入按序列拆开、**逐条等上一条的 tmux `%end` 回执再写**（与 2.0.3 的每条消息串行等回执一致），从不丢滚轮；移动事件合并到最新位置并封顶；上报关闭（DECRST 1000/1002/1003）时撤销队列与窗口里尚未写入的鼠标条目；控制传输退出/替换时按代次失效；键盘 / 粘贴走独立的键盘道，不受鼠标节拍限制：只等正在进行的那一条鼠标写入拿到回执，随后抢在排队的鼠标条目之前写出，不再排在积压的滚轮之后；键盘条目之间流水线（本地 4 条 send-keys 在途），鼠标条目之间仍逐条等回执。**输出门控（`outputGate`，默认关）**：等应用对上一条产生输出 / 2026 帧结束 / 自适应回退后再写下一条，并按写入节拍折算 120 ms 待写预算丢多余滚轮——这是 2.0.4/2.0.5 的默认行为，实测 Claude Code 能一次消化小块多事件，逐帧等待反而让快速滚动「慢一拍」、粘手，2.0.6 起默认关闭，只保留给 `DeviceSessionRuntime.inputOutputGate` 显式开启的场景与测试。
- 网关鼠标过滤（`pane-mouse-state.ts` / `pane-mouse-gate.ts`）：每个 pane 维护鼠标状态（跟踪模式 none / 1000 / 1002 / 1003、1006 编码、是否已知、校准时间），来源是 `%output` 里的 DECSET/DECRST（按 tmux 语义：开启互斥替换、关闭任一即全关，RIS 全清，DECSTR 只作废已知状态）和经控制通道的 `display-message` 读 `mouse_*_flag` + `pane_current_command`（5 s 超时、不毒化队列；pane 挂载 / 传输就绪 / 快照抓取后、前台命令切换时、以及状态未知或校准超过 2 s 且仍有上报时查询，每 pane 最多一条在途、2 s 一次）。前台是普通 shell 时视为关闭。入队前硬丢弃 pane 未请求的上报：关闭时全丢，裸悬停只在 1003 放行，拖拽需 1002/1003；状态未知时按键 / 滚轮照常放行、移动事件丢弃直到查询应答。X10 与 urxvt 编码同样识别。积压时无按键移动只保留最新一条；丢弃计入 `mouse_reports_dropped`，调试日志每 pane 每分钟至多一条。键盘输入从不丢弃或重排，连续的键盘 / 粘贴条目共用一个提交对象，以便命令窗口合并等待中的 `send-keys -H`。
- 浏览器 `mouse-report-batcher.ts`：一次滚轮手势的 N 行合成一条 `emitData`，网关再拆开；尾随合批窗口 `MOUSE_REPORT_COALESCE_MS` 默认 0（16 ms 的窗口会让后续手势晚一拍，2.0.6 关掉）；键盘/粘贴/非滚轮鼠标事件先冲刷批次，鼠标模式关闭、`disableStdin`、dispose 时丢弃。每行的 `getBoundingClientRect` 改为带失效的缓存矩形；`encodeMouseEvent` 复用桥接层的模式缓存。
- history 回填（`paneHistoryRequest.ts` 的 `HistoryBackfillController`）：首屏落地且浏览器空闲后，自新到旧一次取满预算（10000 行 / 22 页 / 约 2 MB），每页一到立刻续发下一页（下一页游标只在上一页里，不能双在途）；页只累积，取满时整屏重排一次，重排前后保持「距底部行数」不变。取的过程中用户已向上滚动，则在那一页先落地一次。隐藏 pane 不取，重新可见时接着取。在途请求按 RTT 放大的时限（15–60 s）超时后，以 1 s 起的指数退避（上限 30 s，最多 5 次）用同一游标重发；迟到的原回包与重发回包重复时，按已收行区间当旧回包丢弃，不触发重取首屏。备用屏（TUI）里不发请求，回到主屏后接着取；已在途的最后一页若落在备用屏里，重排推迟到回到主屏（避免 TUI 闪屏），届时经 `PaneSinkRegistry.rewritePaneHistory` 重写并回放快照以来的 live 帧，回放缓存已失效时改为重取首屏。重写之后都要回放快照以来的 live 帧（`CanonicalLiveReplay`），回放只在渲染面确实重写了终端时发生；boot state 改为单例、只有网格真变才发强制 sync-size；wasm 终端按宿主实测尺寸（列数下限 200）创建，宽终端不再只剩 ~4000 行回滚。节点侧 history 捕获改走已有的控制通道（先读元数据算范围，再连发校验+捕获两条命令），不再每页 spawn 两次 `tmux`。
- 分屏：滚动 blit 的 scratch canvas 改为每个渲染器自持，空闲 5 s 释放。
- **按帧下发（2.0.7）**：网关 `PaneData` 批处理原本对同一 pane 有 16 ms 尾随冷却，TUI 每帧以 `ESC[?2026l` 收尾，两帧常被并进一次消息，浏览器只画得到一半的帧（实测 Claude Code 甩动 50 帧只下发 20 条）。现在网关（`pane-stream.ts`）与浏览器合批器（`pane-output-coalescer.ts`）都在看到帧结束时立即刷出（跨段也识别，判定在 `packages/shared` 的 `endsSynchronizedFrame`），消息与帧 1:1；不包帧的输出仍按 16 ms / 4 ms 合批。原生基线：tmux 控制模式下 send-keys→帧结束 p50 13.8 ms（Claude 自身渲染），浏览器链路首帧 12–33 ms。

**取舍**：Claude Code 每帧只滚一行、且对堆积的输入有自己的丢弃/去重规则（大块整丢；之后有时要等一个移动事件才恢复），不值得逆向；网关只保证「每条序列一次 pty 写入、不合并」，节奏交给应用与 tmux 回执，这与原生终端行为最接近。慢速探针（30 ms/帧）120 Hz 发 100 行：改前 35 行 / 丢 63；2.0.5 后 46 行 / 应用侧 0 丢弃 / 派发一结束即收敛（无拖尾）。快速探针（5 ms/帧）甩动：2.0.4 有 150–500 ms 拖尾，2.0.5 无拖尾且多滚 6–25%。真实 Claude Code 本机甩动：消息约 45 条、帧间隔无一超过 33 ms、派发结束即收敛。

**复现 / 验收**：`bun run dev`（隔离 socket）→ `tmux -L vibeterm-bench new-session -d -s slow "python3 scripts/slow-mouse-tui.py 30"` → 建设备 → `cd apps/fe && bun run bench/scroll-bench.ts --device <id> --events 100 --gap 8 --headed --synthetic`，看输出里 `line0` 的 `APPLIED/DROPPED` 前后差。远端拓扑用 `apps/fe/tests/helpers/relay-boot.ts` 起中继 + 租户节点，`--mesh <state.json> --session <名>`。

### 11. 全屏重绘的主线程成本

192×58 高彩全屏 TUI（每 6 字换一次前景 / 背景色）30 fps 时，主线程大头依次是 `fillText`（run 级文字整形）、逐 cell 读 render-state、wasm 解析，另有每帧链接检测与每段输出的 JS 二次扫描。对应改动：

- **GPU 主层**：有硬件 WebGL2 时文字走字形图集 + 实例化绘制（设计见 [Ghostty 终端](../architecture/ghostty-terminal.md)「主层渲染」），`fillText` 只在新字形首次出现时调用；软件 GL 下合成需要逐帧 `ReadPixels` 回读、主线程反被阻塞，因此按驱动名排除，留在 Canvas 2D。
- **逐 cell 读取**：raw cell 按两个 u32 在 JS 里解码（不再每格分配 BigInt、不再调 `ghostty_cell_get_multi`），单码点格的码点直接取自 raw，`GRAPHEMES_BUF` 只用于多码点字素簇；每格 wasm 调用 4 → 2 次。位布局在建 scratch 时用合成值对照 wasm 自检，不一致（如升级 wasm 后 Cell 布局变化）则永久走原路径。上面「打包行 ABI」评估结论不变：需要 fork 上游并重编 wasm，没有做。
- **链接**：输出流动期间不做正则检测与 OSC 8 预热（见上述架构文档的节流规则）。
- **鼠标模式**：每段输出由 `OutputModeScanner` 扫描模式序列，纯文本块用 `indexOf(ESC)` 整段跳过，不再写入前后各读一次模式位。
- **隐藏 pane**：挂起渲染期间输出只进缓冲，可见时一次解析；积压超过 4 MiB 即丢弃并请求快照重同步（缺口后的字节在重同步前一律不进内核），没有重同步监听者时改为就地解析。

| 指标（headless Chromium，30 fps） | 改前 | 改后 |
| --- | ---: | ---: |
| `CanvasRenderer.render` 每帧 JS，Canvas 2D | 4.45 ms | 同左（路径未变） |
| `CanvasRenderer.render` 每帧 JS，GPU 主层 | — | 1.56 ms |
| 逐 cell 读取，bun 微基准（彩色 ASCII / CJK） | 2.83 / 4.62 ms | 2.06 / 2.39 ms |

headless 下 WebGL 是 SwiftShader，GPU 主层的出屏耗时不代表真实 GPU，上表只比较主线程 JS；真实 GPU 上的帧时间需要实机复测。

## Rust / WASM 移植评估

**结论：现在不做。** 依据是实测，不是偏好。

- 单次 wasm 导出调用约 **8.3 ns**；`get_multi(3 keys)` 为 23.5 ns，而 3 次 `single_get` 为 24.9 ns——把 3 次边界穿越合并成 1 次只省约 1 ns。**成本在 wasm 函数体内部的 key switch 分发与写回，不在 JS→wasm 的穿越本身。** 按每 cell 能合并掉 4 次调用算，全屏收益约 4800 × 5 ns ≈ 24 µs/帧，占 1.28 ms 的 2%。
- 因此「打包行 ABI」（一次调用把整行按定长 struct 写进调用方缓冲）的理论上限只有约 **2–2.5×**（1.28 ms → 约 0.5 ms），赢在彻底不做逐 key 分发，而不是少穿越。
- 代价是真实的：`vendor/ghostty` 是钉死 commit 的上游 submodule，`packages/ghostty-terminal/scripts/build-wasm.sh` 会强制校验 submodule HEAD 与超项目记录一致；加 ABI 意味着长期背一个 fork patch，并在每次跟进上游时 rebase + 重编 wasm。
- 同理，gateway 侧的 parser / canonical codec 也不移 napi-rs：JS zero-copy 改造后 plain ASCII 已到 1.6 GB/s，NAPI 单次传 4–64 KiB 才可能超过 2×，而按字节或按控制事件回调 JS 会把收益全吃掉；managed gateway 用 Bun `--compile`（已需 externalize `cpu-features`），再加多平台 native prebuild 的分发成本不划算。
- 1.28 ms/帧在 16.7 ms 预算里已不是瓶颈，真正的大头（每帧全屏 canvas 重绘）已被行级 dirty 判定拿掉。

**什么时候回头做**（满足其一即重新评估）：

1. **上游 ghostty 补上真正的 damage / dirty 追踪**——这是数量级改动，优先级最高。现在「哪一行变了」只能靠把整屏读出来逐 cell 比对，读取本身就是那 1.28 ms；有 damage API 就能整行跳过不读，空闲帧掉到几十微秒。若要向上游提 PR，提 damage API 的性价比远高于提打包行 ABI。
2. **视口显著变大**——240×80 约 19200 cell，按当前系数约 5 ms/帧，届时应动手。
3. **profile 显示 parser 稳定占 gateway CPU 20% 以上**，且 NAPI 原型 benchmark 实测超过 2×。

## 已知边界

- **ghostty scrollback 容量**：`max_scrollback` 的单位是字节，`ghostty-wasm.ts` 的 `scrollbackLinesToBytes` 按**创建时列数**把行数折成页预算（`ghostty-wasm.scrollback.test.ts` 锁定 10000 行不再被截到 1129）；预算在创建后固定，所以宽终端必须用实测列数创建（`useTerminalBootSurface` 传入，列数下限 200）。客户端 history 预算 `MAX_SURFACE_HISTORY_BYTES = 10_000 × 200` / `MAX_SURFACE_HISTORY_PAGES = 22` 与之对齐。
- 出站仍会 Borsh 编码一次 envelope：要做到「编一次、sizing 与 send 共用 payload」，需在 `packages/shared` 暴露「只算长度」或「接受已编码 payload」的 helper。
- `DeviceConnectionAdapter` 的 `useMemo` 依赖整张连接态表，任一设备连接态变化会击穿所有 `DeviceRow` 的 memo——**故意保留**（连接态必须实时反映到每行，且变更频率远低于终端输出）。
