# 路径优选与选路模式

本文说明节点间每对端的选路器（`PathSelector`）如何用同一口径的 RTT 在 DataChannel、ws-secure、中继之间挑出新出站流走的路径，以及五元组 ECMP 背景下开链竞速、慢路径重掷、中继上行重赛三条「捡快路」机制。面向排查跨境延迟的运维与改动 `apps/gateway/src/mesh/` 选路与拨号的开发者。直连拨号保护见 [节点直连](./peer-direct-connect.md)，中继 uplink 见 [公共中继](./relay.md)，运维改模式见 [mesh 运维](../operations/mesh-operations.md)。

## 背景：五元组 ECMP

跨境运营商常按 `(srcIP, dstIP, proto, srcPort, dstPort)` 哈希选路。同一对机器上，换一个源端口就可能从「直连」跳到「绕行」，RTT 差一倍；单条长连接一旦哈希到慢路，会一直慢下去。

现网一对链路（浙江移动 ↔ 大阪 / 东京）的观测：去程 TCP 握手呈双峰，约 90–98 ms（19/28）与 170–213 ms（8/28），ICMP 全部落在绕行；回程直连无绕行。去程在运营商出口分叉：一部分上海→东京，一部分经美西再回东京。

对 VibeTerm 的含义：peer DataChannel（一条 UDP 流）、ws-secure / 中继 uplink（一条 TCP 流）都可能一开链就落在慢五元组上，必须换源端口重拨。开链竞速、慢路径重掷、上行重赛只是多掷几次五元组，不能创造不存在的路径；选路器负责在已经存在的路径之间挑当前最快的一条。

## 路径模型

**路径**是到某对端的一条打开的 session：传输 `dc`、`ws-secure` 或 `relay`（经某个中继 URL）。每个对端同一传输至多保留一条路径（见「生命周期」），所以至多 3 条。路径有三种角色：

| 角色 | 含义 |
|---|---|
| `live` | 本端打开**新出站流**所用的路径，每对端一条 |
| `standby` | 已打开、被 ping、有评分的备选路径 |
| `retiring` | 正在排空（quiesce、排空在途流、`PEER_RETIRE_*` 上限），不再接新出站流 |

**每条打开的路径都按 live 的方式收发**：回 ctl ping、接收 ctl（含 `node.status`、`key.log.*`，在同一 session 上回复）、派发入站流（`session-binding.ts`；每条 session 只绑一次，`openStream` 只包一次）。因此「本端用哪条路径开流」只是本地选择，两端不需要对「哪条是 live」达成共识：对端从任何一条路径打进来的流都会被正常派发。`node.status` / `key.log.*` 只在本端 live 上发。

非当前、非退役的绑定标 `dead`：对入站 OPEN 回 `stale-link` RST 并只关一次；对端送来 `stale-link` 时，本端同样关掉这条 session。

## 度量：每路径一个评分

- 每条打开的路径（live 与 standby）都由 ctl ping 测量：路径挂上即发首个 ping，之后每 `PEER_PING_INTERVAL_MS`（5 s）一个槽。
- 评分 = 近 60 s 内最多 12 个样本的**中位数**；样本少于 3 个为未测量（`null`）。常量见 `path-policy.ts`，估计器 `PathRtt`（`path-estimator.ts`）。三种传输用同一口径，可直接比较；`/api/mesh/nodes` 的 `rttMs` 就是 live 路径的评分。
- 漏 pong：一个槽发出的 ping 在下一个槽之前没有 pong，记一次 miss（与入站数据帧无关）。连续 **2** 个 miss（约 10 s）为 `unhealthy`，立即失去 live 资格并触发改选，不等 streak。路径是否判死关闭仍由自适应 missed-pong 窗口决定（按入站帧计，≥ 15 s），live 与 standby 同规则；DataChannel 另有 10 s `ChannelLiveness`。
- 优先发送：ctl 流帧（ping/pong）、WINDOW / RST / END 在三种传输上都排在排队的数据帧之前，且不拆分单条消息。DataChannel 用 `controlQueue`；ws-secure 与中继在 `SecureChannelLink` 里分紧急 / 数据两个明文队列，加密与计数器顺序仍与交给传输的顺序一致；数据帧只在内层 `flow.writable(帧长)` 为真时交出：ws 传输要求队列空、未暂停、客户端 `bufferedAmount` < 1 MiB；中继流（`byteTransportFromStream`）要求没有普通写在途、且这一帧能立刻占到 hub 流的发送信用。紧急帧走 `flow.sendUrgent`：ws 传输把它插在已排队的普通帧之前，中继流用 mux 优先写（独立写链 + 16 KiB 预留信用），不等普通信用。`SecureChannelLink` 同一时刻只交出一帧，插队不会打乱密文计数器顺序；END 仍由 mux 在该流 DATA 全部交出后才发。DataChannel 收包回调里不发送，回调期间入队的帧在下一个宏任务统一 flush，放行点不随后续收包顺延。ping 因此度量的是网络与内核排队，而不是 JS 队列或载体信用等待。
- DataChannel 快路径不为 ctl ping/pong 与 SCTP 存活帧生成冗余副本，空闲 standby DC 不产生副本与定时器。

中继 uplink 的心跳与中继自动优选有自己的度量，只用于挑 uplink，不参与对端路径选择（见「上行路径周期采样与劣化重赛」与 [公共中继](./relay.md) §9）。

## 决策规则

每个节点只为自己的 live 做决定。`PathSelector.evaluate(peer)` 在该对端任一路径的 pong、路径打开 / 关闭、模式变化时运行：

1. **资格**：打开、非 `retiring`、非 `unhealthy`、未被对端拒绝（`refusedUntil`）、模式允许。
2. **没有合格 live**（无 live，或 live 已关闭 / `unhealthy` / 被退役）：立即从合格路径里装评分最低者；未测量的排在已测量之后；评分相同或全部未测量时按 `dc > ws-secure > relay` 裁决（排名**只**用于平局）。没有任何合格路径时由前台拨号产生一条，见「前台拨号」。
3. **live 还没有评分（初选）**：驻留与 streak 不适用，每次评估都按下面的固定全序重选，使先赢得前台竞速的路径（常是中继）在更优路径出现后尽快被换掉：
   - 评分用「≥ 3 样本的中位数」，不足 3 个样本时用已有样本的中位数作临时分；没有任何样本的路径**不参选**，因此未采样的路径永远不会抢占已有样本的 live。
   - 以最低临时分 `min` 为基准，临时分在 `min + max(5 ms, 5% × min)` 以内的路径为同档；同档内按 `dc > ws-secure > relay` 选，rank 相同取建链更早者；live 在同档且 rank 不低于选中者时保留 live。结果只取决于输入、与比较顺序无关，延迟不变时不会来回换。
   - 所有路径都没有样本：按 rank 选。
   - live 自己还没有样本、别的路径已有样本时，先保留 live，等它的第一个 pong（通常 1 RTT）。live 一直收不到 pong 会因 `unhealthy` 被换下。
   - 没有 `multi-path` 的旧对端打开的新 session 在对端侧还只是候选，本端不在初选里抢用。
4. **live 已有评分**：候选 `c` 的单次评估「获胜」当且仅当两边都已测量且 `c.score + margin < live.score`，`margin = max(5 ms, 5% × live.score)`。streak 按候选单独累计：该候选连续 ≥ 3 次获胜且跨度 ≥ 15 s，并且 live 已驻留 ≥ 30 s，才切换；候选任何一次未获胜只清自己的 streak，其他候选的评估不影响它。多个候选同时满足时取评分最低者。
5. **切换**：新路径成为 live，原 live 降为 standby，**不关闭、不退役**，其上的流继续跑；新开的流走新 live；可续传的转发 ws 流会被迁移（见「切换时的流迁移」），其余流留在原路径直到结束或该路径死亡。
6. 每次切换一行日志，`reason` 为 `faster`（评分更优）、`initial`（live 未测量时的初选）、`live-lost`（原 live 失效）、`mode`（模式不再允许原 live，含 relay 模式关直连）、`dedupe`（lifecycle owner 去重退役了 live）：

```
[mesh][path] switch peer=<id8> from=<transport>/<score> to=<transport>/<score> reason=faster|initial|live-lost|mode|dedupe
```

`score` 未测量时为 `-`。阈值全部在 `path-policy.ts`，没有环境变量。

## 前台拨号

没有 live 时用户取链走前台拨号：DC 先起，ws-secure 在 DC 预算耗尽后（或 DC 结束时）起跑；`lostDirect` 或 DC 近期刚失败的对端先试 ws-secure。仅当没有 live 且中继 presence 显示对端在线时，中继与直连**并行**竞速；否则先直连竞速、失败再走中继。先成功的 session 成为 live；晚到且已登记为路径的 session 不会被关掉，作为 standby 保留，之后由初选 / 决策规则判断是否接管。

## 切换时的流迁移

切换只改变新出站流的去向，已打开的流默认留在原路径上。为了让已经打开的浏览器终端也受益，入口转发会把**可续传的流**主动迁到新 live：

- **迁哪些**：入口转发（`ForwardWsPumps`）开在旧 live 上、已完成首次握手（HELLO 已转发给浏览器，且对端支持 canonical 状态）的 pane ws 流。迁移走现有 failover / 续流机制：先作废旧流，以 `path-switch` 关闭它，再按游标在新 live 上续流，浏览器连接不断，字节连续；日志 `[mesh][stream] migrate stream=<id> node=<id> from=<transport> to=<transport>`，随后 `failover … resumed=1`。
- **不迁哪些**：HTTP、exec、端口映射、文件传输，以及尚未完成握手的流，都留在旧路径上，旧路径作为 standby 保持打开或继续排空。
- **旧 live 已死**：断链（路径已收尾关闭）触发的切换不迁移，这些流自己走 failover，保留真实关闭原因；退役排空中、失健康的旧 live 仍迁移，且不受冷却限制（紧迫迁移）。
- **冷却**：同一条流两次非紧迫迁移至少间隔 10 s（`STREAM_MIGRATE_COOLDOWN_MS`），选路短时连切不会反复关流。
- **暂时迁不了**：续流中、首次握手未完成、冷却中的流记下最新的切换目标（pending），在 failover 结束、握手完成、冷却到期时重试；重试前确认目标仍是该对端当前 live，否则丢弃。

## 补路径（ensurePaths）

`PathMaintainer.ensurePaths(peer)` 让活跃对端的每种允许传输都有一条打开的路径。15 s 扫描（`PEER_UPGRADE_SCAN_MS`）对每个有 live 的对端调用它，条件全部满足才拨：

- 对端在 `link.hello` 里报了 `multi-path`（见「滚动兼容」）。
- 对端**活跃**：有用户流，或近 `PEER_IDLE_MS`（5 min）内开过用户流；不为闲置对端补路径。
- live 不是 LAN 级：评分 < 15 ms 进入、> 25 ms 才退出（滞回）。LAN 级对端不维护 standby，已有 standby 由 lifecycle owner 以 `replaced` 退役。
- 该传输当前没有打开的路径（任一方向发起都算），且没有 `(peer, transport)` 在途拨号；全局最多 4 个并发；失败按传输 10 s 起翻倍退避、封顶 5 min。

后台拨号只返回 session，经 `registerPath` 登记：没有 live 时直接装 live，否则一律进 standby，不会直接抢 live。三种单传输拨号复用原有保护：

| 传输 | 拨号 | 保护 |
|---|---|---|
| `dc` | `RtcPeerManager.connectToPeer`；offerer 为 nodeId 字典序较小的一端，应答侧发 `rtc.wake` | DC 熔断、应答冷却、`DcUpgradeCoordinator` 的 rearm 与 DC 丢失后 5 / 15 / 30 / 60 / 120 s 重试阶梯（请求 ensurePaths 补 DC） |
| `ws-secure` | 端点排序 + happy-eyeballs + 开链竞速 | 端点退避、`DirectDialLimiter` |
| `relay` | `chooseRelay` 选中继 + 握手，路径保留 `viaRelay` | 中继拨号熔断。`chooseRelay` 选出的中继与现有中继路径所经的 URL 不同，且按两端 uplink RTT 之和的估分比现有路径评分快出 margin 时，再拨第二条中继路径：排除现有路径所经的中继（`excludeRelays`），候选耗尽时失败而不回退主 uplink（它多半就是被排除的那台）；同一 URL 5 min 内只试一次；之后同传输去重留较优者 |

两端各自对自己能拨的传输运行 ensurePaths，重复由「生命周期」收敛。每条中继路径（live 或 standby）都计入 `noteLiveRelayStream`，uplink 切换排空按内层用户流计数。

## 生命周期：去重与退役

nodeId 字典序较小的一端是 **lifecycle owner**。同一传输出现两条打开的路径（同时拨号、重掷、重连）时，只有 owner 决定留哪条，且仅在对端报了 `multi-path` 时执行；非 owner 不会因选路原因关闭健康路径，只因失败（漏 pong、传输错误）、空闲、模式 / 暂停 / 吊销关闭：

| 情形 | owner 的处理 |
|---|---|
| 两条都已测量 | 新路径快出 `margin`（同决策规则）才保留新的，否则退役新的 |
| 都未测量、各端各拨了一条（同时拨号） | 留 owner 自己发起的那条 |
| 同一端拨的两条都未测量，或新路径未测量 | 等测量；新路径 60 s（`PATH_DEDUPE_MEASURE_MS`）仍测不出评分则退役新的 |
| 要退役的是 live | 直接退役，退役触发的改选按统一规则挑新 live，切换原因记 `dedupe` |

退役一律是 `replaced` + quiesce 排空，不硬关。**quiesce 语义**：任一端退役一条路径都会发 `link.quiesce`；收到的一端把本地这条路径标 `retiring`（不再接新出站流），若它是 live 就先 `evaluate` 改选，再回 `link.quiesce.ack`；在途流排空后关闭。排空上限 `PEER_RETIRE_MAX_MS`（30 s，失活 / 闲置类退役）与 `PEER_RETIRE_STREAM_LEAK_MS`（30 min，有流时的泄漏上限，到点以 `retired` 关闭）见 [节点直连](./peer-direct-connect.md)。retiring 的路径不会重新成为 live。

**对端级空闲**：空闲按对端而不是按路径计时，没有任何用户流的 standby 不会单独被拆。对端所有路径都无用户流满时限后整对端一起关闭：任一打开的路径是 DC 时为 `PEER_DC_IDLE_MS`（30 min），否则 `PEER_IDLE_MS`（5 min）。

## 选路模式

落库键 `gateway_kv` `mesh.routeMode`，契约 `MeshRouteMode`：`auto` | `direct` | `relay`，缺省 / 非法值读成 `auto`（不回写）。进程内单例 `MeshRouteModeStore`（`get` / `set` / `subscribe`），HTTP `GET/PUT /api/settings/mesh-route` 与 CLI 共用，不走 `SETTINGS_EVENT`。设置页文案「延迟优化」，三选项：智能 / 直连 / 中继。模式是路径**资格**，评分规则不变：

| 模式 | 资格与补路径 | 入站 dc / ws-secure |
|---|---|---|
| `auto` | 三种传输都合格，ensurePaths 补全 | 照常登记 |
| `direct` | 中继只在没有任何直连路径时合格（兜底）；已有直连路径时 ensurePaths 不拨中继 | 照常登记 |
| `relay` | 只有中继合格，ensurePaths 只拨中继 | **拒绝登记**；已打开的直连路径先发 `route-relay` 通知（对端不计熔断）再退役；live 仍是直连时用户取链会先补一条中继再切 |

模式变化立即对全部对端重新 `evaluate` 并 ensurePaths，原 live 被模式排除时按 `reason=mode` 切换。

## 重掷：路径来源

重掷只负责再造一条同传输的路径，不参与选择：新 session 只是同传输的另一条路径，登记为 standby，留哪条由 lifecycle owner 去重决定（旧路径评分已过期、新路径更快时，selector 切过去，旧路径随后被 `replaced` 排空）。

### 最佳评分记忆

`PathBestScores` 为每个对端的每种传输记录近 30 min（`PATH_BEST_WINDOW_MS`）内的最佳评分（中位数口径）。**只与同传输比较**：DC 不会拿 TCP 握手或 ws-secure 的样本当参照。`port-reach` 的 tcp-connect 样本只服务端口可达性与中继状态，不进入对端选路与重掷判定。

### 触发与预算

live 评分每更新一次就对照同传输最佳评分判定。DC 与 ws-secure 共用同一套阈值与每对端每小时预算（`dc-reroll-policy.ts`）：

| 名 | 值 |
|---|---|
| 慢的定义 | `score > max(1.5 × best, best + 40 ms)` |
| 最少样本 / 最小链龄 | 评分已成立（≥ 3 样本）；链龄 ≥ 60 s |
| 预算 | 每对端每滚动小时 ≤ 3 次，两次间隔 ≥ 60 s |
| 角色 | 拨号仅 offerer（nodeId 字典序较小的一端）；应答侧在对端报过 `reroll` 时发 `link.reroll-request`。需已协商 `quiesce` |
| DC 额外 | 对端 `link.hello` 报过 `reroll` 能力位；offerer 要熔断放行 |
| ws-secure 额外 | 入站本就会接新连接，不依赖 `reroll` 位 |
| 互斥 | 该对端有 DC 拨号或 ws 重掷在途时不触发 |

NAT 后的应答侧往往采得到 offerer 的公网 peer 口，offerer 却采不到应答侧，所以只有应答侧看得出「当前 DC 比同传输最佳慢一倍」。应答侧跑同一套判定，命中后发 `{ t: 'link.reroll-request', transport, currentMs, bestMs }`，由 offerer 校验后走与本地触发相同的重拨路径（`reason=peer-request`）。校验项：活链路、transport 一致、本端是 initiator、已协商 quiesce、无在途拨号、熔断放行、本端预算未尽、距上次重掷 ≥ 60 s；接收端不论校验成败，每对端 60 s 最多处理 1 条请求。两端预算各 3/小时，peer-request 也记入 offerer 的次数。

### 信令与应答

- `link.reroll-request` 走现有 DC ctl；DC 路径存在时，offer / answer / ICE 走**中继 uplink**。
- 应答侧用 `DcRerollCoordinator.interceptOffer()` 接住 **epoch 高于任一打开 DC 路径的 `rtcEpoch`** 的 offer，且排在 `deliverRtcSignal` 之前，已建 DC 的残留监听不会吞掉它。epoch ≤ 当前最高 epoch 的迟到 offer 不接管、不起 attempt；握手成功后 `ignoreNewerOffers = true`，已建 DC 对更高 epoch offer 只 `dropped cause=established`。在途（未建成）的 answerer PC 仍 `superseded`。
- 接 offer 与发 request 的预算解耦：预算耗尽、距上次 > 90 s（`DC_REROLL_REQUEST_WINDOW_MS`）时仍应答更高 epoch 的 offer；预算只限制本端 `start` / `requestReroll`。应答自己发出的 request 不二次记账。
- **应答冷却**（与 offerer 熔断分立）：同一对端连续 3 次 peer-initiated timeout 后忽略其 offer，冷却 30 s → 2 min → 10 min，日志 `answerer_backoff`；建成 / healthy / reset 清零；回应**本端** `reroll-request` 的 offer 绕过冷却。
- 重掷 offer 尚未到达时，更高 epoch 的 ICE 候选写入 `rtcInbox`（30 s TTL，候选最多 16 条），offer 落定后清掉 epoch 不匹配的候选。

### 兼容与开关

- 2.3.1 及更早只在 `link.hello` 里报 `quiesce`，不报 `reroll`：策略**永不对旧节点发 DC 重掷 offer**，也永不发 `link.reroll-request`。
- `VIBETERM_DC_REROLL=off`：本端既不触发，也不报 `reroll` 能力位，任一端关掉这对节点就不会 DC 重掷。评分采样不受影响。需重启。
- 手动入口 `PeerManager.rerollDc(nodeId)`：只跳过 RTT 阈值，其余门照旧。

### 日志

```
[mesh][rtc] reroll peer=<id8> transport=dc|ws-secure reason=slow-path|peer-request cur_ms=<n> best_ms=<n> try=<k>/3
[mesh][rtc] reroll_request peer=<id8> transport=dc|ws-secure cur_ms=<n> best_ms=<n> try=<k>/3
[mesh][rtc] reroll_offer_ignored peer=<id8> reason=epoch|inflight|not-capable|inbox-full|cooldown
[mesh][rtc] answerer_backoff peer=<id8> cooldown_ms=<n> consecutive=3
[mesh][rtc] dc reroll disabled by VIBETERM_DC_REROLL=off
```

`reroll_request` 在应答侧发出请求时打（预算在此时消耗）。配套：`[mesh][rtc] dial start … epoch=…`（debug）、`signal dropped … cause=superseded|epoch-mismatch|established`、`reroll_request_ignored reason=rate|…`。重掷计数不进 `GET /api/mesh/nodes`，看日志。

## 滚动兼容：`multi-path`

本端在 `link.hello` 里广告能力位 `multi-path`（standby 照常派发入站流）。对没有该位的旧对端：

- 不运行 ensurePaths、不做去重、不因 LAN 级收 standby，只保持单会话语义：登记对端打来的 session，最多是 live 加对端自己打开的路径。
- 旧对端不认 standby，可能在这条路径上 RST `pending-measure` 或 `parked`：本端把该路径 `refusedUntil = now + 20 s`（`PATH_REFUSED_MS`）置为不合格并立即 `evaluate`；forwarder 仍把这两种 RST 归为派发前可重试，请求在新 live 上重放。
- 收到 `link.route-close` 之后的 `channel-closed` 不计入 `UnstableDcBackoff`；旧对端的 `route-promoted` 等已废弃 ctl 被忽略，旧对端用旧原因关闭的 session 按普通关闭处理。

## 观测

- `GET /api/mesh/nodes` 的 `transport`、`rttMs`（live 评分）、`reach`、`peerAddress` 保持原意；`paths: [{ transport, rttMs, live }]` 给出全部打开的路径（live 在前，`rttMs` 为评分或 `null`）。self、未连接或旧后端缺省 / 空数组。前端不渲染它。
- `vibeterm nodes show <node>` 多一行 `paths`，格式 `transport/rttMs`，live 标 `*`，未测量为 `-`，例如 `paths          ws-secure/94*  dc/137  relay/-`。`nodes ls` 不变。
- 日志：`[mesh][path] switch …`（见上）与既有拨号日志。

## 入口 failover

拿到链路之后，HTTP 响应等待是 `max(剩余预算, 10 s)`，不随冷的 `getLink` 缩短；`getLink` 自己仍用转发截止。成功以新流上的第一帧入站为准。排队中的浏览器 HELLO 在新流上发出。连续 3 次打开都没有入站字节，以 `failover-no-hello` 关掉浏览器。已经拿到过链路之后的失败是 `link_lost`（含截止 / 首包超时、`retired`、`missed-pong`、`too-many-streams`、`peer link replaced`、`stale-link`）；这一次根本没拿到链路是 `no_link`。前端对 `no_link` / `not_admitted` / `relay_reset:offline` 仍是 15 s 硬退避。同一 `(sid, via, cid)` 且旧网关会话还活着，是接管（`replaced-by-failover`，关 1001），不是 `duplicate-connection`。同一传输上，流在 HELLO / ack 之前被拆，只允许再试一次（`SAME_TRANSPORT_PRE_ACK_RETRIES`）。

POST 在派发前被拒（`stale-link`，或旧对端的 `pending-measure` / `parked`）时，只有声明了 `Content-Length` 且 ≤ 64 KiB 的请求体会先缓冲再重放一次；没有长度、或更大的流式上传原样透传，不重放。GET / HEAD 按原有次数换链路。

## 1. WebSocket 开链竞速

拨号时同时开 `N` 条 WebSocket（不同源端口 → 不同五元组），取最先 `open` 的一条，其余立刻 `close(1000, 'ws-race-loser')`，**不发任何字节**。输家在中继鉴权之前就关掉，不会触发 `replaced` / `relay-replaced`，也不会进注册表。

覆盖面：peer **ws-secure**、中继 uplink（含副中继）的默认 factory。注入过 `wsFactory` 的调用方（测试 / harness）不竞速。

| 项 | 值 |
|---|---|
| 环境变量 | `VIBETERM_WS_DIAL_RACE` |
| 默认 | `2` |
| 范围 | 整数，夹紧到 1..4；非法 / 缺失回默认 |
| 关闭 | `1`（需重启：import 时读一次） |
| 局域网 | 回环 / RFC1918 / 链路本地 / IPv6 ULA / `localhost` 恒为 1，不打日志 |
| 入站限流 | peer 握手 `PEER_HANDSHAKE_RATE_LIMIT` = **30**/IP/min（一次拨号最多消耗 `race` 个 Upgrade 名额） |
| 线协议 | 无改动，与 2.3.1 对端兼容 |

日志（info，`[mesh][dial]`）：

```
[mesh][dial] ws race url=<host> winner_ms=<n> others_ms=<a,b|-> count=<n>
```

`url=` 只有 hostname（无端口）。`winner_ms` 是发起竞速到赢家 `open` 的毫秒。`others_ms` 是赢家出现前已结算的其它 lane，逗号分隔；正常情况赢家一出就把其余关掉，所以是 `-`。LAN 目标不打这行。分布：`grep -o 'winner_ms=[0-9]*' <log> | sort -t= -k2 -n | uniq -c`。

## 2. 上行路径周期采样与劣化重赛

中继上行是一条长寿 WebSocket。它可能一开链就落在慢五元组上，或中途被运营商改路。节点对已配置中继行（hostname 去重，每拍懒读）做参考采样，心跳连续偏慢且链路空闲时以 `path-rerace` 关掉活链、走第 1 条的开链竞速重连。

| 名 | 值 |
|---|---|
| 采样周期 | 每 5 min |
| 每次 | 对已配置中继行里每个公网 host 并行 3 次 TCP connect（hostname 去重；目标列表每拍懒读；跳过 LAN；目标端口取 URL，https/wss 默认 443） |
| 参考 TTL | 30 min（`UPLINK_PATH_RTT_TTL_MS`） |
| 心跳样本 | 活链 RTT 记 `ws-secure`；判定用的是**写入前**的 best，避免当前样本把自己变成参考 |
| 慢的定义 | `rtt > max(1.5 × best, best + 40 ms)` |
| 连续慢 | ≥ 3 次心跳（中继 15 s → ≥ 45 s） |
| 最小链龄 | 60 s |
| 空闲 | 内层用户流（含建流中、在途密钥日志操作）为 0。忙只回 `busy`，连续慢计数保留，下一拍空闲再判；骑在中继 peer session 上的内层流计入，peer session 载体本身不计 |
| 每 host 每滚动小时 | ≤ 3 次 |
| 两次间隔 | ≥ 2 min |
| 关链 reason | `'path-rerace'`：池不 `noteFailure`、不走会话后最小退避；client `retryAttempt = 0`；副中继 `slot.attempt = 0` 且跳过 backoff |
| 结算 | `re-race_result` 只由**同一连接**重赛后第一代结算：新链攒够 3 个心跳才打；再换代（普通重连）即作废 |
| 开关 | `VIBETERM_UPLINK_PATH_SAMPLING=off` 不启动采样、心跳也不触发重赛 |

日志（info，`stamp` 前缀 ISO 时间）：

```
[uplink] path re-race url=<host> cur_ms=<n> best_ms=<n> try=<k>/3
[uplink] path re-race_result url=<host> old_ms=<n> new_ms=<n> better=<true|false>
```

`url=` 只有 hostname。`better=true|false` 是 `new_ms < old_ms`。次数：`grep -c 'path re-race url=' <log>`。

### 中继自动优选与上行排空

三层选路不要混：

| 层 | 挑什么 | 输入 | 何时动 |
|---|---|---|---|
| 对端路径选择（本文） | 这一对节点本端新流走哪条路径 | 每路径 ping 评分中位数 | 每个 pong / 路径变化 |
| 按对 `chooseRelay` | 中继路径用哪台中继开流 | `rtt(本机,R)+rtt(对端,R)`，所有已连接中继 | 拨中继路径时 |
| 中继自动优选 | 哪台中继当**主**（密钥日志写者） | uplink 心跳 RTT EWMA + pathBest + 负载 + 失败罚分 | `VIBETERM_RELAY_AUTO_SELECT`，≥ 2 条未踢中继默认开；有 `preferredUrl` 固定则冻结；见 [公共中继](./relay.md) §9 |

换主、回切、自动优选、令牌轮换时，旧 uplink 留到它上面的用户流归零，或满 30 s（`UPLINK_RELAY_DRAIN_TIMEOUT_MS`，每 3 s 复查）。计入的是骑在中继 peer session 里的内层用户流。排空期间新的出站中继流拒绝（`uplink-retiring`），入站仍接受，直到这条 uplink 真正关闭。

## 舰队上怎么验证

1. **开链竞速是否在挑快路**：`grep '[mesh][dial] ws race' <log>`，看 `winner_ms` 分布是否出现双峰（~90 vs ~180）。
2. **选路是否稳定**：`grep '[mesh][path] switch' <log>`。同一对端稳态下每小时切换应寥寥无几；连续来回切换说明两条路径评分长期落在 margin 附近，看 `vibeterm nodes show` 的 `paths` 评分。切换后的流迁移看 `grep '[mesh][stream] migrate' <log>`，频率应与切换次数同量级；浏览器终端不应因此重连。
3. **备选路径是否在位**：活跃对端的 `paths` 应列出 `dc` / `ws-secure` / `relay` 中可拨的传输及评分；LAN 级对端、闲置对端、旧版本对端只有 live 是预期。
4. **直连是否在换五元组**：`grep '[mesh][rtc] reroll ' <log>`；重掷成功表现为同传输多出一条路径，随后 owner 去重，慢的那条被 `replaced` 排空。重掷后 `dial failed` 集中上升，说明对端还是 2.3.1（没报 `reroll`）。
5. **上行是否在重赛**：`grep 'path re-race' <log>`。`vibeterm relay list` 在该行有 `pathBestMs` 时多一列 `BEST`（毫秒）。`GET /api/mesh/relay/status` 行可选 `pathBestMs` / `reraces`（`reraces` 为 0 时不下发）。

## 限制与关闭

- **不能创造不存在的路径。** 两边都只有绕行时，竞速 / 重掷 / 重赛只会反复落到同一条慢路上，预算耗尽后停手。选路器只在已存在的路径之间选当前最快者。
- **NAT 表压力。** `race=2` 让每次公网拨号的出站 TCP 翻倍（最多 `endpoints × race`）。现网 NAT 表紧张时设 `VIBETERM_WS_DIAL_RACE=1` 即时回退（需重启）。
- **standby 的成本。** 活跃的非 LAN 对端最多同时保持 3 条打开的路径，每条每 5 s 一个 ping；中继 standby 占中继配额。选路模式设为「直连」时已有直连路径就不拨中继。
- **关掉某一条**：
  - 开链竞速：`VIBETERM_WS_DIAL_RACE=1`
  - 直连重掷：`VIBETERM_DC_REROLL=off`（采样仍在）
  - 上行采样 + 重赛：`VIBETERM_UPLINK_PATH_SAMPLING=off`
- 这几个键都不进 `config.ts`，mesh 模块本地读 env。选路器自身的阈值没有环境变量。
- 选路模式：设置页「延迟优化」或 `vibeterm settings mesh route-mode set auto|direct|relay`；`relay` 强制只用中继，`direct` 只在没有直连路径时才用中继。
