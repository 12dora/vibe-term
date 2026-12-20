# 公共中继（relay）角色

本文是 relay 角色的实现参考，覆盖隐私边界、租户密钥、密钥日志记录、加入串、存储、HTTP 与 uplink 协议、节点侧行为、CLI / 网页、配额与运维；面向中继运营者与改动 `apps/gateway/src/relay/`、`apps/gateway/src/mesh/relay-*.ts` 的开发者。首发版本 **1.1.23**。
读之前建议先看 [多节点架构](./mesh-architecture.md) 的鉴权与密钥日志部分——
中继复用同一套用户自持根钥与 `user_key_log`，上级是一台什么都看不懂的盲转发器。

## 背景与目标

relay 的目标是把上级做成**盲中继**：

- 只按节点编号转发密文，既看不到终端内容，也看不到设备清单、endpoints、SDP 与密钥日志内容；
- 多租户：一台中继同时服务多个互不可见的 VibeTerm 用户（租户），运营者能计量与限额；
- 成员判定仍在租户自己的节点上完成，中继的注册表只是链路准入缓存，丢了能重建。

代价是中继不能替租户仲裁：它看不懂日志，也验不了 passkey 签名。相关取舍集中在 [§13 已知边界](#13-已知边界)。

## 1. 角色与运行方式

`VIBETERM_ROLES`：`standalone` | `node` | `relay` | `relay,node`。遗留值 `hub,node` 映射为 `node` 并告警（见 [多节点架构](./mesh-architecture.md) §5）。非法角色名的错误文案是
`VIBETERM_ROLES must be one of standalone | node | relay | relay,node`。

| 取值 | 说明 |
|---|---|
| `relay` | 纯中继。不建 mesh、不建 standalone 登录面、没有前端，也不挂网关应用面（`/api/*`、`/ws`、`/api/exec/ws`、`/n/*` 一律回 404 `RELAY_NO_FRONTEND`，请求不进 gateway），只处理 `/relay/uplink`、`/api/relay/*`、本机 `/api/local/*` 与 `/api/tls*`，以及 `GET /healthz` |
| `relay,node` | 中继 + 本机 node。有完整前端与本机用户，运营者界面就在设置页 |

挂载顺序（`packages/app/src/runtime/assemble-routes.ts`）：TLS/local → setup → **relay** → mesh → gateway → 静态。
WS 升级也先判 `relay.isUplinkSocket`，停机时先 `relay.stop()`。

### 环境变量

| 变量 | 必填 | 说明 |
|---|---|---|
| `VIBETERM_RELAY_PUBLIC_URL` | 是（relay 角色） | 中继对外地址。uplink 认证签名绑定它的 host（Borsh 字段名 `hub_host`，冻结），redeem 返回的 `relays` 也用它。缺失时 assemble 直接抛 `VIBETERM_RELAY_PUBLIC_URL is required when VIBETERM_ROLES includes relay` |
| `VIBETERM_RELAY_ADMIN_TOKEN` | 否 | 管理令牌。缺失时首启生成一枚 32 字节 b64url；**production 写回 `app.env`**，dev/test 不落盘。日志从不打印令牌本身：落盘时提示到 `app.env` 查看该键，未落盘时提示自行设置该键。库里只存 sha256 |
| `VIBETERM_RELAY_MAX_TENANTS` | 否 | 管理面未设 `maxTenants` 时的默认租户上限，读入 `RelayRuntimeConfig.defaultMaxTenants`（缺省 50，上限 65536）。正整数；非法值启动失败 |

`VIBETERM_RELAY_PUBLIC_URL` 允许带非默认端口（`https://relay.example.com:13443`）：归一化、签名与 `r3.` 串全程保留它。
运营商封 80/443 时把中继架在高位端口，见 [非标端口部署](../operations/nonstandard-ports.md)——
那里也说明了内置候选端口表与「地址没写端口时自动探测」的行为（`vibeterm relay enroll` / `relay join` 与网页接入表单共用一套）。

两个键只有 `relay` / `relay,node` 角色才会被 `init` 写进 `app.env`（`relayEnvDefaults()`）；其它角色的 `app.env` 不含它们。
STUN 复用既有 `VIBETERM_STUN_SERVERS`，随 `auth.ok` 与 `relay.list` 下发给租户节点：**只在中继自己设了自定义列表时才下发**，
否则下发空数组（表示「我没有自定义」，租户节点用自己的 env 或发行版内置列表）。TURN 见下一节。

中继自己**不需要**链路身份密钥，不写 `users` / `node_certs` / `nodes` / `peer_cache`。

### 内置 TURN

中继进程自带一台纯 TS 实现的 TURN/STUN 服务器（`apps/gateway/src/relay/turn/`，`node:dgram`，无新依赖），
和中继同生共死，运营者只需放行端口。外部 TURN 走下面的三元组。

| 变量 | 默认 | 说明 |
|---|---|---|
| `VIBETERM_TURN_PORT` | `40000` | 控制口（UDP）。同一个口也应答 STUN Binding，节点的可达探测打的就是它。`0` / `off` 关闭内置 TURN。旧默认 `3478` |
| `VIBETERM_TURN_RELAY_PORT_RANGE` | `40001-40049` | 中继端口段，每个 allocation 占一个 UDP 端口。耗尽回 508。旧默认 `49160-49259` |
| `VIBETERM_TURN_EXTERNAL_IP` | 未设 | 写进 `XOR-RELAYED-ADDRESS` 的公网 IPv4。云主机网卡上通常只有私网地址，未设时自动解析 |
| `VIBETERM_TURN_HOST` | 未设 | 广告出去的 host。未设时广告解析到的公网 IPv4 字面量 |
| `VIBETERM_TURN_DENIED_PEERS` | 空 | 追加的 peer 拒绝名单：逗号或空白分隔的 IPv4 CIDR，裸 IPv4 视为 `/32`（如 `203.0.113.0/24, 198.51.100.7`）。非法项启动时告警一次并跳过 |
| `VIBETERM_TURN_BIND_HOST` | `auto` | 控制口与分配口绑定的本机地址：`auto` = 主出站 IPv4（对 `1.1.1.1:53` 做 UDP `connect()` 取本地地址，跳过 fake-IP / 回环，再退到第一块非内部网卡，最后才 `0.0.0.0` 并告警）；也可写 IPv4 字面量或 `0.0.0.0`。绑到具体地址时 `EADDRNOTAVAIL` 回退通配并告警 |
| `VIBETERM_TURN_URL` / `_USERNAME` / `_CREDENTIAL` | 空 | 三者齐全 = 用外部 TURN，内置**不启动**（`source: 'external'`） |

- **凭据**：首启生成（用户名 `vt-<node_id 前 8 位或随机 4 字节>`、口令 32 随机字节 b64url），存 `gateway_kv` 的
  `relay.turn.credentials`，重启不变、不自动轮换。realm 固定 `vibeterm`。
- **公网 IP**：`VIBETERM_TURN_EXTERNAL_IP` → 对 `VIBETERM_TURN_HOST`（未设则 `VIBETERM_RELAY_PUBLIC_URL` 的 hostname）做
  DoH 感知解析（fake-IP `198.18/15` 与私网地址不算数）→ 对内置 STUN 列表做自检。三者都拿不到就不起服务，
  `turn: null`、状态里带 `error`。每 30 min 复核一次；IP 变了只更新 `XOR-RELAYED-ADDRESS` 与广告 URL，**不重启、不重绑**，
  已有 allocation 不断。端口被占（`EADDRINUSE`）按 5 s → 60 s 退避重试；与 `VIBETERM_RTC_PORT_RANGE` / `VIBETERM_PEER_PORT`
  冲突时直接不起并记 `error`。中继主机上 ICE 缺省 `40050-40099`（`DEFAULT_RELAY_HOST_RTC_PORT_RANGE`），与 TURN 控制口 / 分配段错开；`describeTurnPortConflict` 拒绝重叠。
- **绑定地址**：默认不再绑 `0.0.0.0`。2.3.0 的通配绑定在跑 mihomo / clash 一类 TUN 代理（`auto-route`）的宿主上会让回包命中
  `from 0.0.0.0 iif lo lookup <tun>` 策略路由、以 fake-IP 源地址从 TUN 发出，成员的 Binding 探测全部超时而日志无异常；
  绑到主出站地址后回包按主表走物理网卡。状态 `turn.bindHost`、启动日志 `bind=<host>`、`vibeterm doctor` 都会显示实际绑定地址。
- **广告**：`turn:<host>:<port>?transport=udp`，在 `createRelayRuntime` 返回前就绪，因此第一帧 `auth.ok` / `relay.list` 就带得上。
- **协议**：RFC 5389 Binding（不鉴权）+ RFC 5766/8656 Allocate / Refresh / CreatePermission / ChannelBind /
  Send / Data / ChannelData，长期凭据（HMAC-SHA1），所有响应带 FINGERPRINT。只做 **UDP/IPv4** 中继。
- **边界**：未指定配额时 allocation 总数与单用户上限夹紧到中继段端口数（默认段 49 口 → `max_alloc=49`，单用户仍 32）；显式传入的配额不夹。permission 每 allocation 32、单个 CreatePermission 最多 16 个
  `XOR-PEER-ADDRESS`（超额整请求 400）；租期请求值与 600 s 取大、封顶 3600 s；nonce 1 h 轮换、上一枚有 5 min 宽限（超期 438）；
  peer 命中拒绝集时 CreatePermission / ChannelBind 回 403，Send / ChannelData / 入向 peer 报文静默丢弃（防环、防 SSRF）；超长报文静默丢弃；
  未认证应答（Binding 与 401/438 challenge）按每源 20/s（突发 40）、全局 2000/s 限流，挡反射放大。
- **peer 拒绝集**（`turn/denied-peers.ts` 的 `PeerDenySet`，TURN 上下文持有一份）：
  - 静态段：`0/8`、`10/8`、`100.64/10`（CGNAT）、`127/8`、`169.254/16`、`172.16/12`、`192.0.0/24`、`192.0.2/24`、`192.168/16`、
    `198.18/15`、`198.51.100/24`、`203.0.113/24`、`224/4`、`240/4`，以及 `::1`、`fc00::/7`、`fe80::/10`；IPv4-mapped IPv6 按 IPv4 判定。
  - 本机地址：解析出的 `externalIp`、实际绑定地址与 `os.networkInterfaces()` 的全部地址（含 IPv6）。构造、`start()` 绑定后与每次
    外网 IP（重新）解析（`setExternalIp`，含 30 min 复核）时整组重算：旧外网 IP 不再命中本机规则，除非仍落在其它规则里。
  - 运维追加：`VIBETERM_TURN_DENIED_PEERS`。
  - 另保留控制口规则：peer 端口等于控制口、且地址等于监听地址（通配监听时任意地址）一律拒绝。
- **日志**（`[relay][turn]`）：`builtin turn listening port=… bind=<host> external_ip=… host=… relay_range=40001-40049 max_alloc=49`、
  `builtin turn disabled reason=…`、30 min 一条 `turn allocations=N`。跨境节点如何挑快路上行见 [路径优选](./path-selection.md)。

## 2. 隐私边界

| 中继看得到 | 中继看不到（都在密文里） |
|---|---|
| 租户编号、根公钥、根 epoch | 节点名、设备清单、endpoints、tmux 状态 |
| 节点编号 → 链路公钥（Ed25519）、X25519 公钥、`pending`/`admitted`/`revoked` | 节点能否直连（`direct_capable`，在 K_meta 封里） |
| 在线状态、流量字节、并发流数、协议版本、客户端版本号（版本门用） | 密钥日志 payload（passkey、TOTP、中继列表、租户密钥） |
| `admit-node` / `revoke-node` / 根轮换三类记录的明文 sidecar（用于建注册表、跟上根公钥） | SDP / ICE candidate（`relay.rtc` 的 `enc` 字段） |
| 每条密钥日志行的写入者节点编号（`by`）、该行成员记录经根签名验证时的操作（`rv`）、写入路径（`via`：`uplink` / `http`）、根签名 admit 准入的节点（`an`），见 §5b、§8 | |
| | relay 流的内层（`SecureChannelLink`） |

`direct_capable` 不是 `relay.status` / `relay.list` 上的明文字段，而在 K_meta 封里的状态块（`RelayStatusBlob`）中。
同一块还可带两个**可选**字段（2.3.0 解码器忽略未知键）：`peer_reach?: { [nodeIdPrefix8]: 'ok' | 'refused' | 'timeout' }`（≤32 条，发送方对其他成员 peer 口的探测结论）与 `turn_ok?: boolean`（发送方对该中继 TURN 控制口的 Binding 结论；`undefined` = 未探测）。

成员 `turn_ok` 按中继 URL 分桶（key = 归一化后的公开地址，失败则 trim 去尾斜杠），超过 30 min 的条目在 snapshot 时删除。管理面 `withMembersProbe` 默认用 `VIBETERM_RELAY_PUBLIC_URL` 过滤，只统计本机这条 TURN，不再把副中继的报告混进本机磁贴；无公网 URL 时退回并集。`GET /api/relay/status` 与 `GET /api/local/status` 的 TURN 快照带 `membersProbe: { ok, total, updatedAt }`（`total` 只计写出了布尔值的成员）以及 `maxAlloc`（内置 TURN **已监听**时的分配上限；外部/关闭/未绑定位 `null`）。TURN 磁贴有该字段时显示「成员可达 ok/total」。

## 3. 租户密钥

两把 32 字节对称密钥，都只在节点之间流转，中继永远拿不到。

| 密钥 | 轮换 | 用途 |
|---|---|---|
| `K_log` | 不轮换 | 加密存放在中继的密钥日志记录 |
| `K_meta`（带 `epoch: u32`） | 吊销 / 根轮换即换代 | 加密 `relay.status` 状态块、`relay.rtc` 信令、`relay.list` 里对端的状态块 |

分发都靠密钥日志记录：`K_log` 随 join 串与 `set-relays` 下发，`K_meta` 走 `meta-key` / `set-relays.meta_key`，
按每个节点的 X25519 公钥（节点证书里的 `x25519_pk`）逐个封装。

**按节点封装**（`packages/shared/src/relay/tenant-cipher.ts`）：

```
eph      = x25519.keygen()
ss       = X25519(eph_sk, node_x25519_pk)
wrapKey  = HKDF-SHA256(ss, salt = utf8("tmex-relay-wrap/v1"), info = node_id(16B), 32)
ct       = AES-256-GCM(wrapKey, nonce 12B 随机, K)        // 无 AAD，node_id 已进 info；恒 48 B
```

wire 形态 `WrapEntry = { node_id: 32hex, eph_pk: b64url, nonce: b64url, ct: b64url }`。

**信封**（承载状态块 / RTC 块 / 日志记录）：

```
Envelope = { v: 1, epoch?: u32, n: b64url(nonce 12B), ct: b64url(AES-256-GCM 密文+tag) }
AAD      = utf8("tmex-relay/<kind>/v1")            // kind ∈ keylog | status | rtc
```

`kind` 受 `^[a-z][a-z0-9-]{0,31}$` 约束；密钥或 AAD 不对一律抛 `RelayCipherError`。
实现只用 WebCrypto AES-GCM + `@noble/curves` x25519 + `@noble/hashes` hkdf，浏览器与 Bun 共用。

**密钥日志块的明文帧**（`packages/shared/src/relay/keylog-frame.ts`，节点侧与 CLI 共用同一份）：

```
plaintext = utf8(JSON.stringify({ bytes: b64url(recordBytes), sig: b64url(sig) }))
blob      = sealEnvelope(K_log, 'keylog', plaintext)     // 不带 epoch
```

明文帧不用 `recordBytes ‖ sig` 直接拼接：passkey 签名是**变长** Borsh 断言，拼完切不开，所以用与 key-log HTTP 响应同形的 `{bytes, sig}` JSON。

`K_log` 不随吊销轮换，换代计划后续版本支持；本版只在中继侧收紧：吊销落库后，吊销前签发的租户令牌不能再用于凭令牌的 HTTP 接口（§15），被吊销节点的 uplink 因注册表 `revoked` 被拒，因此它从中继拉不到新记录。

节点侧把解出来的密钥落 `mesh_secrets {kind, epoch, key_enc}`（`key_enc` 用 `VIBETERM_MASTER_KEY` 加密）；
`K_log` 固定占 `epoch = 0` 那一行。旧世代的 `K_meta` 行保留，用来解旧块。

## 4. 密钥日志新记录

两条新记录类型加进 `user_key_log`（迁移 0040 放开了 `type` 的 CHECK 约束，否则写库直接失败）。

| 记录 | 签名者 | 版本门 | 载荷（Borsh 字段顺序即编码顺序） |
|---|---|---|---|
| `set-relays` | `root` / `passkey` | `minVersion 1.1.23`，`allowForce: false` | `mode(u8 enum，0=ordered) ‖ relays(vec<RelayTarget>) ‖ log_key(vec<WrapEntry>) ‖ meta_key(MetaKeyPayload)` |
| `meta-key` | `root` / `passkey` | 同上 | `epoch(u32) ‖ entries(vec<WrapEntry>)` |
| `rename-node` | `root` / `passkey` | `minVersion 1.1.24`，`allowForce: false` | `node_id(16) ‖ name(string)` |
| `readmit-node` | `root` / `passkey` | `minVersion 1.1.26`，`allowForce: false` | 与 `admit-node` 相同：`authorization_bytes ‖ authorization_sig ‖ certificate_bytes ‖ cert_sig` |

```
RelayWrapEntry : node_id(16) ‖ eph_pk(32) ‖ nonce(12) ‖ ct(48)
RelayTarget    : url(string) ‖ tenant_id(16) ‖ token(32) ‖ priority(u8)
MetaKeyPayload : epoch(u32) ‖ entries(vec<RelayWrapEntry>)
```

上限：`relays ≤ 16`、`url ≤ 512` 字节、wrap 条目 ≤ 1024。`rename-node.name` 须 UTF-8、trim 后非空且 ≤ 64 字符（与加入向导节点名上限一致）。

应用规则（`packages/shared/src/auth/relay-records.ts`）：

- `set-relays`：`relays` 为空 = **离开中继**（投影里 `relays` 置 null，`uplink_kind` 回到 `'none'`，无上级）。
  `meta_key.epoch` 允许等于当前世代（同世代补发）或更大，更小则整条记录判为无效并返回 `relay_epoch_regression`。
  url 走公开地址归一化（scheme/host/port/path），这里**不强制 https**（方便 docker / 内网实测；只有 join 串强制）。
- `meta-key`：`epoch` 必须**严格大于**已应用的世代，否则 `relay_epoch_regression`。
  找不到自己那条 `WrapEntry` = 被排除，节点保留旧世代只读（打 warn，不报错）。
- `rename-node`：`name` trim 后非空且 ≤ 64 字符；`node_id` 必须已在 `state.nodeCerts` 中，否则 `unknown_node`；投影写入 `state.nodeNames`。
- `readmit-node`：验签规则与 `admit-node` 相同（授权签名对**当前** `state.rootPublicKey` 或 passkey 断言、证书签名、enroll_pk / uid），但要求 `state.nodeCerts` 里已有该节点**未吊销**且 `certificateBytes` 完全相同的证书，然后只替换 `authorizationBytes` / `authorizationSig`。否则 `unknown_node` / `node_revoked` / `certificate_mismatch`。

### readmit-node

根轮换（`rotate-root-keep`）不会重签历史 `admit-node`。中继租户是按**当前**根公钥与 `root_epoch` 创建的，`relay.auth` 要求成员证明记录的 `root_epoch` 等于租户当前 epoch，且必须由当前根签过。迁到中继之前（以及此后每次根轮换之后），必须对每个未吊销节点补一条 `readmit-node`：解码原 `Authorization`，按相同 `uid` / `enroll_pk` / `exp` 等绑定重编码为 `signer: 'root'`、`credential_id: null`、当前 `root_epoch` 的授权并由当前根签名；证书字节不变。原先由 passkey 承认的成员因此也能用当前根重新确认。`node_certs.admit_record_seq` 指向这条新记录，节点再向中继出示时才能过 `member-epoch_mismatch`。

`GET /api/mesh/relay/readmit/prepare` 列出 `admit_record_seq` 对应记录的 `root_epoch` 小于当前 epoch 的未吊销证书（含本机）。`GET /api/mesh/relay/status` 的 `readmitPending` 与 `POST /api/mesh/relay/enroll` 的 `readmitRequired` 是同一计数。CLI `vibeterm relay enroll` / `reauth` 与网页接入的顺序是 **readmit → enroll → set-relays**：先走本机 `GET /api/mesh/relay/readmit/prepare` 补签全部成员，再取 proof 并调用远端 enroll（令牌换发不可逆），最后才提交 `set-relays`。节点侧 `POST /api/mesh/relay/enroll` 在调用远端之前再次检查，若仍有待 readmit 的成员，则返回 HTTP 409 `{ code: 'readmit_required', count }`，不换发令牌。响应中的 `readmitRequired` 保留供调用方校验。

`UserKeyState` 因此多了四个字段：`relays`（投影）、`metaKeyEpoch`、`metaKeyEntries`、`nodeNames`（`rename-node` 投影，nodeId hex → 已 trim 的显示名）。

### admit / revoke / 根轮换之后的 meta-key 跟进

既有的 `admit-node` / `revoke-node` / `rotate-root*` 格式一字未改，由**发起方**在其后补一条 `meta-key`：

| 触发 | 记录 | 世代 | 封装范围 |
|---|---|---|---|
| 承认新节点 | `POST /api/mesh/relay/meta-key/prepare {op:'admit', node_id}` | 当前 +1，**复用**当前 `K_meta` | 全部未吊销节点 |
| 吊销节点 | `{op:'rotate', exclude:[nodeId]}` | 当前 +1，**换新** `K_meta` | 未吊销节点减 `exclude` |
| 改密 / 根轮换 | 前端 `account-security-password-change.ts` 在 rotate 之前签好一条 `{op:'rotate'}`，rotate 落账后记入欠账，静默重新登录成功后立即重发 | 当前 +1，换新 | 全部未吊销节点 |

admit 不能「用当前 epoch 只封装给新节点」：`meta-key` 要求 epoch 严格递增，且只封装给一个节点会让其余节点停在旧世代只读。所以 admit 也换世代（但复用同一把密钥，旧块照样解得开），并且两种操作都覆盖全部节点。

`rotate-root`（全量重置）与 `rotate-root-keep`（常规改密）在服务端应用记录的那一刻都会 `revokeAllSessions`，而 `POST /api/auth/keylog` 要 node-session，
所以紧随其后的 `meta-key` 与密封包重封都会 401。前端因此在 rotate 之前就用新根钥签好 `meta-key`，rotate 落账后**不在旧会话里发送**，
先把已签好的记录存进 `localStorage`（`vibeterm.relay.metaKeyPending`）、密封包记欠账（`vibeterm.relay.packDebt`，根种子不落存储）。
静默重新登录成功后，`finishPasswordChange` 用内存里的新密码当场还账：先送这条预签的 `meta-key`（本地 head 没动，字节仍然接得上），
再按新头、新 kdf 参数、新 `root_epoch` 重封密封包。没接回会话或中继暂时不通时，欠账留在 `localStorage`，
关掉标签页也不会丢；节点页挂告警，`meta-key` 自动重发、密封包需输入密码手动重试。
入口仍是 2.14.0 时，常规改密不撤销会话，流程相同。

#### 补发落不下去时：`metaKeyLagging`（服务端真相）

admit 之后那条 `meta-key` 是**必需**的，缺了它新节点解不开元数据块：读不到别人的状态块、也封不出自己的，
名字与版本永远上报不了（`relayListToNodeList` 回落 `peer_cache`，没有缓存行就只剩一串 node id），
`rename-node` 还会被版本门当成「版本未知的旧节点」挡下——形成死锁。

因此欠账不再只记在浏览器的 `sessionStorage` 里（换台机器、换标签页、刷新就没了）。
`GET /api/mesh/relay/status` 增加 `metaKeyLagging: [{nodeId, name, since, admitSeq}]`：
服务端按**当前生效的 `meta-key` / `set-relays` 记录里的逐节点封装条目**（`UserKeyState.metaKeyEntries`）
与未吊销证书求差集算出来（`apps/gateway/src/mesh/relay-meta-lag.ts`），任何入口拉一次状态都看得到。

- 前端：设置页「节点管理」卡与「接入更多设备」面板各挂一条告警条（`relay-meta-lag-notice.tsx`），
  动作「补发成员密钥」按名单逐台 `appendMetaKey({op:'admit', nodeId})`；节点表里该行挂「成员密钥未送达」标记。
- 版本门：中继模式下名单里的节点从 `meta-key` / `set-relays` / `rename-node` 的阻塞名单里摘掉
  （`exemptMetaKeyLaggingNodes`）。版本未知是这条 bug 的症状而非证据，而它们是用 r3 加入码进来的，
  天然满足 `MIN_RELAY_RECORD_VERSION`。`readmit-node` / `notification-sink` / `rotate-root-keep` 仍 fail-closed。
- 「批准加入」的两条入口（enrollment 引擎与节点表的待批准行）都会补发；
  引擎的重发路径从已签字节里解出 node id，`node_id_reused` 按「早就已加入」收尾（清 pending + 照常补发）。
- 「确认加入」界面把 `admit-node` 与这条 `meta-key` 当作同一次操作的两步：第二步由引擎在 admit 落账后紧接着发起，
  「节点已加入」只在它也落账后报一次；没签成时结果停在「成员密钥待补发」并带补发按钮。
  状态与 passkey 为何要验证两次见 [「接入更多设备」面板](../development/connect-devices-panel.md#确认加入准入--下发成员密钥)。

## 5. join 串 r3

```
"r3." + base64url(
    enroll_sk   32
  ‖ root_pk     32
  ‖ head_hash   32
  ‖ K_log       32
  ‖ n           u8              (1..16)
  ‖ [ len       u16 LE          (1..512)
      ‖ url     utf8[len]       (https；仅回环允许 http)
      ‖ tenant_id 16
      ‖ token     32 ] × n
) [ "." <64 位小写 hex CA 指纹> ]
```

定长头 128 字节，每条地址后面跟 48 字节自己的凭据。**每台中继各自签发租户编号与令牌，不能跨中继复用**，
所以有序 failover 的每一跳都必须带自己的那一份。解码侧拒绝：`n=0`、`n>16`、url 长度越界、非 https（非回环）、
表截断、尾部多余字节；编码缓冲（含 `enroll_sk`、`K_log`、令牌）返回前清零。

CA 指纹只有一个，语义是「表里每台都必须出示指纹相符的 CA」。

96 字节 join 串已删除；`isRelayJoinToken()` 只判 `r3.` 前缀，加入只走 `r3.`。

`GET /api/mesh/relay/join-material` 默认只返回当前 attach 的那一台；密封包要按中继分别封装时用 `?scope=all` 拿全表（每台自己的 `url` / `tenantId` / `token`）。
`POST /api/mesh/relay/enrollments` 会把同一条 enrollment 并发写到 `mesh_relays` 里的每一台（HTTP `POST /api/relay/tenants/:id/enrollments`，每台 5 s 超时，`Promise.allSettled`；attached 那台 HTTP 够不着时才退回 uplink `relay.enroll.create`）。
201 响应的 `relays` 是对象数组：接受的带 `token`，拒绝的带 `error`、不回令牌——浏览器用接受方拼 r3 串，不必再打一次 join-material。至少一台接受才保留本地 enrollment；全部失败则作废并 502 `RELAY_ENROLL_FANOUT_FAILED`。加入方遇到某台 404 `RELAY_ENROLLMENT_UNKNOWN` / `RELAY_NOT_FOUND` 时换下一台，CA 指纹不符仍直接失败。

加入方落库的中继表：回放校验后的密钥日志有非空 `set-relays` 时原样落库（根签名的顺序与令牌，同 `reconcile()` 的写入结果），所以经由任意一台中继加入的节点都配置 mesh 里的全部中继，另一台无需额外请求——节点凭 admit sidecar 直接接入；没有 `set-relays` 才退回 r3 自带的中继表。铸造 r3 需要先处于中继模式（已有 `set-relays`），r3 令牌又取自 `set-relays` 的投影，不会比日志新，故不叠加、r3 独有的中继也不落库（`reconcile()` 无对应投影会清空表）；退回 r3 只服务于没有 `set-relays` 的夹具 / 旧日志。

## 5b. 密码加入（密封包）

第二台机器可以用 **中继地址 + 租户编号 + mesh 账户密码** 加入已有租户，不必持有 `r3.` 加入码。
中继只存公开的 KDF 参数与一块自己解不开的 `sealed_pack`；真正的 `K_log`、租户令牌与日志头钉在密封包里。

### 密封包格式

```
KEK = HKDF-SHA256(root_seed, salt = utf8("tmex-relay-pack/v1"), info = tenant_id(16B), 32)
AAD = utf8("tmex-relay-pack/v1") ‖ tenant_id(16) ‖ root_public_key(32) ‖ root_epoch(u32 LE)
plaintext (Borsh) = { v:u8=1, log_key(32), token(32), head_seq(u64), head_hash(32), issued_at(u64) }
sealed_pack 线格式 = nonce(12) ‖ AES-256-GCM(ct‖tag)     // 上限 4096 B
```

`root_seed = deriveSeed(password, kdf_params)`（与 mesh 根钥同一套 Argon2id）。实现见 `packages/shared/src/relay/relay-pack.ts`：WebCrypto AES-GCM + `@noble/hashes` hkdf，浏览器与 Bun 共用；KEK / 明文缓冲用完清零。

### 中继侧存储与路由

迁移 `0043_relay_pack.sql` 给 `relay_tenants` 增加可空列 `kdf_params_json`、`sealed_pack`。这两列**不得**出现在 `/api/relay/status` 或其它管理响应里。根轮换（`rotate-root*` sidecar）会把两列清空，未刷新密封包之前密码加入会 404。

| 方法 路由 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/relay/tenants/:id/kdf` | 无 | → `{ kdf_params, root_epoch }`；未知租户或尚未上传密封包 → 404 `RELAY_TENANT_NOT_FOUND`。按源 IP 限流（与 enroll 失败同一套 `RelayEnrollLimiter`）；按租户的失败计数只告警、不拒绝 |
| `POST /api/relay/enroll` `mode:'join'` | 无（根钥 proof） | body 在现有 enroll 字段上加 `mode:'join'`、`tenant_id`。验 `tmex/relay-enroll/v1` proof，根公钥必须等于**该租户当前**根公钥，且 `root_epoch` 一致。成功 → `{ tenant_id, kdf_params, sealed_pack, root_epoch, key_log_head_seq }`。**不**签发令牌、不跑站点口令、不 `enforceTokenReissue`。缺 `mode` 或 `mode:'enroll'` 行为与今日完全相同 |
| `POST /api/relay/tenants/:id/pack` | 租户令牌 | body `{ sealed_pack, kdf_params, root_epoch, head_seq }`。`root_epoch` 必须等于租户当前值；`head_seq` 不得大于中继 `key_log_head_seq`（密封包不能声称中继尚未持有的日志头）；超 4096 B → `RELAY_PACK_TOO_LARGE`。事务写入 |
| `GET /api/relay/tenants/:id/keylog` | 租户令牌 | 分页密文日志，供加入方下载。查询 `from_seq`、`limit` |
| `POST /api/relay/tenants/:id/keylog` | 租户令牌 + 归属 | 追加一条加密记录，可带 `member` sidecar 与节点签名 `node_id` / `node_sig`。只凭令牌不够，写入必须可归属（见下） |

join 失败（错根、错 epoch、被踢）记入该 IP 的失败桶；成功则 `reset` 该 IP。按租户的失败只做告警日志，匿名失败不能锁住某个租户的密码加入与恢复。被踢租户 → 401 `RELAY_TENANT_KICKED`，令牌不动。

HTTP 追加的归属规则（按序，满足一条即可，行上记下写入者 `by`）：

1. 带 `node_id` + `node_sig`，签名者是本租户已准入、未吊销的节点。签名域为新增的 `tmex/relay-keylog-append/v1`，消息为 `len‖domain ‖ len‖relay_host ‖ len‖tenant_id ‖ seq(u64 LE) ‖ sha256(信封规范 JSON)`（长度为 u32 LE，实现见 `packages/shared/src/relay/relay-append-proof.ts`，gateway 再导出）；
2. 口令加入的自我 admit：`member` 是中继验得过的根签名 `admit`，被准入节点在中继上没有行或只是 `pending`，且请求带该节点用证书 `ed_pk` 签的 `node_id` + `node_sig`（同一签名域），归属给它准入的节点。不带 `node_sig`（2.14 CLI）只在中继**完全不认识**该 node_id 时放行。当前 CLI 的 admit 也带节点签名。其它根签名 sidecar（revoke / 根轮换、已知节点的 admit）经 HTTP 一律另需规则 1 的已准入节点签名；
3. 兼容 2.14 CLI 密码加入：上一行是 2 分钟内经 **HTTP** 落库的根签名 admit，且该行写入者就是它准入的节点（`by == an`）时，紧随其后的一条不带 `member` 的令牌追加（`meta-key`）归属给该节点，只放行这一条。经 uplink 落地的 admit 不打开这个窗口。

`node_sig` 里的 `relay_host` 只认 `VIBETERM_RELAY_PUBLIC_URL` 的 host。中继没有已配置的别名列表，而请求自带的 `Host` 头可由调用方任意填写，接受它就等于让签给别的中继的 `node_sig` 在这里通用；用 IP 或别名加入时 `node_sig` 验不过，按上面规则 2、3 处理。

都不满足 → 403 `RELAY_APPEND_UNATTRIBUTED`。日志超出每租户上限 → 507 `TENANT_LOG_FULL`（§11.2）。

### 加入流程（节点）

1. 本机已有 mesh 用户或已绑定节点身份 → 失败 `local_user_exists`（standalone 本机登录账户不在此列，与 `relay join` 一致）。
2. `GET …/kdf` → 校验 KDF 预算（`memory_kib ≤ 262144`、`iterations ≤ 10`、`parallelism ≤ 4`、salt 16 B）→ `deriveSeed` → 签 enroll proof → `POST /api/relay/enroll` `mode:'join'`。
3. 开密封包；用包内令牌分页下载密钥日志并解密；`verifyKeyLogChain`；**`head_seq` 处记录的 hash 必须等于包内 `head_hash`**，日志更短也拒绝。
4. 回放（passkey 走链内 replay verifier）。用户键入的规范化 `(url, tenantId)` **必须**出现在根签名的 `set-relays` 投影里，否则 `relay_not_authorized`（HTTP 403）/ `该中继不在根签名的中继列表里`（拒绝把 pack/log 拷到未授权中继上加入）。
5. **先**向中继追加 `admit-node`（带 `admit` sidecar）再追加换代 `meta-key`，每条都走中继 CAS（`seq = head+1`）。两条 HTTP 追加都带 `node_id` + `node_sig`（域 `tmex/relay-keylog-append/v1`，`relay_host` 为 CLI 所连中继公开 URL 的 host）：admit 用加入节点自己的身份钥签，中继按规则 2 归属；meta-key 按规则 1 归属。2.14 CLI 两条都不带签名，新中继用规则 2、3（2 分钟窗口）兼容。`SEQ_MISMATCH` 时重新下载日志、按新 head 重建两条记录再试（最多 4 次，与 CLI `relay join` 相同）。`member_ignored: true` 视为硬失败，中止且**不**写本机状态。两条都成功后才 `commitJoin` / 落证书 / `mesh_relays`（整张 `set-relays` 表入库，只替换命中行的 token——这里密封包里的令牌可能比日志里的新；同一 URL 只落一行，也不会追加未列出的 URL，所以经由任意一台中继加入都会配置全部中继）/ `mesh_secrets`。
6. 按新 head 重封并 `POST …/pack` → 写 env（`VIBETERM_ROLES=node` 或本机已跑 relay 时 `relay,node`，走 staged-env/promote）→ 重启。

第二条追加失败时同样不写本机状态。此时中继上可能留下一条已承认、尚无本机 `K_meta` 的 **orphan pending node**（`node_id` 会出现在错误信息里）；运营者可在中继成员表里撤销该 pending 节点后让加入方重试。

CLI：`vibeterm relay join <url> --tenant <id> [--password] [--name] [--ca-fingerprint] [--no-restart]`，实现 `performRelayPasswordJoin` / `runRelayPasswordJoin`。`--ca-fingerprint` 复用 `relay-ca.ts` 钉 CA；未给则走系统信任库，**绝不静默降级 TLS**。

### 首次 enroll / 改密时上传密封包

每台中继有自己的 tenant id 与 token，密封包必须 **按中继分别密封**（KEK `info` = 该中继 tenant id，明文 token = 该中继 token）。CLI 持有根种子时直接对每台中继 `POST /pack`；网页经本机 `POST /api/mesh/relay/pack` 转发。

请求体（网页 enroll 对话框、reauth、根轮换、根签追加之后刷新密封包时用同一形状）：

```jsonc
{
  "kdf_params": { "salt": "<b64url 16B>", "memory_kib": 65536, "iterations": 3, "parallelism": 1 },
  "root_epoch": 0,
  "head_seq": 4,
  "packs": [
    { "url": "https://relay-a.example", "sealed_pack": "<b64url nonce‖ct>" },
    { "url": "https://relay-b.example", "sealed_pack": "<b64url nonce‖ct>" }
  ]
}
```

节点按 `url` 对照 `mesh_relays` 把各包转到对应中继。一轮内仍接受旧的单包体 `{ sealed_pack, kdf_params, root_epoch, head_seq, urls? }`，视为本机已接入中继的那一包（`urls` 省略则同一包转发给全部已配置中继）。

密封材料来自 `GET /api/mesh/relay/join-material`（`logKey` + **各**中继的 `url` / `tenantId` / `token`）加上 `GET /api/auth/keylog/head`。节点**不持有**根种子，所以密封发生在浏览器或 CLI。`vibeterm relay enroll` / `reauth` 与 CLI 改密在持有根种子时直接打各中继 `/pack`。

### 残余风险

密封包钉住的 `head_hash` 只保证「至少与**上一次刷新密封包**时一样新」。这与 r3 加入码钉 head 的保证级别相同：码签发之后链上可以继续追加，加入方必须收下更新的后缀；若运营者很久没刷新密封包，加入方钉到的是旧头，仍能通过验证并追上后续记录。根轮换若未立刻重封，密码加入会 404，直到持有新根种子的节点上传新包。

admit-node 已上中继、meta-key 尚未成功时，中继成员表会看到该 `node_id` 处于 pending/admitted 而加入方本机无用户；撤销该节点后可重新加入。

## 6. 存储

### 中继侧（迁移 `0039_relay.sql`）

```
relay_config      id(=1) PK CHECK(id=1), password_hash TEXT NULL, password_epoch INT=0,
                  min_token_epoch INT=0, admin_token_hash TEXT NULL, default_quota_json TEXT,
                  max_tenants INT NULL, total_bandwidth_bytes_per_sec INT NULL, fair_share INT=1 NOT NULL,
                  updated_at INT   ← 后三列由 `0049_relay_limits.sql` 追加
relay_tenants     id TEXT PK(32hex), root_public_key BLOB UNIQUE, root_epoch INT,
                  token_hash TEXT, token_epoch INT, quota_json TEXT NULL, label TEXT NULL,
                  kicked INT=0, created_at INT, last_seen_at INT NULL,
                  bytes_in INT=0, bytes_out INT=0, key_log_head_seq INT=0
relay_nodes       PK(tenant_id, node_id), ed_pk BLOB, x25519_pk BLOB,
                  status CHECK in ('pending','admitted','revoked'), admit_seq INT NULL,
                  last_seen_at INT NULL, proto_version INT NULL, client_version TEXT NULL, created_at INT
relay_enrollments id TEXT PK, tenant_id FK, enroll_pk BLOB UNIQUE, authorization_bytes BLOB,
                  authorization_sig BLOB, expires_at INT, used_at INT NULL, node_id TEXT NULL, created_at INT
relay_key_log     PK(tenant_id, seq), blob TEXT（Envelope 的 JSON 原样，中继从不解开）, created_at INT
```

- `password_hash` 存 argon2id 的 JSON（与根密钥同参数：`memoryKib 65536 / iterations 3 / parallelism 1`）。
- `admin_token_hash` 是 sha256 hex，令牌原文不落库。
- `relay_tenants.id` 是中继随机生成的 16 字节，与租户 uid 无关。
- 三张子表都 `ON DELETE CASCADE`，删租户即清空。
- 中继级限额（`max_tenants` / `total_bandwidth_bytes_per_sec` / `fair_share`）单独列，不并进
  `default_quota_json`：默认配额是**按租户**语义且会原样推给租户，中继级限额绝不能进 `relay.quota` 帧。

### 节点侧（迁移 `0040_mesh_relay.sql`）

```
mesh_relays   url TEXT PK, tenant_id TEXT, token_enc TEXT, enroll_password_enc TEXT NULL,
              enroll_password_epoch INT NULL, priority INT, kicked INT=0, updated_at INT
mesh_secrets  PK(kind, epoch), kind CHECK in ('log','meta'), key_enc TEXT, created_at INT
node_identity + uplink_kind TEXT DEFAULT 'none' NOT NULL, + name TEXT
user_key_log  type CHECK 追加 'set-relays'、'meta-key'、`rename-node`、`readmit-node`（重建表）
```

`token_enc` / `key_enc` / `enroll_password_enc` 都是 `VIBETERM_MASTER_KEY` 加密后的 base64。
`enroll_password_enc` / `enroll_password_epoch`（迁移 `0058_relay_enroll_password.sql`）保存本机最近一次被中继**校验通过**的接入密码明文及其 `passwordEpoch`，供链接详情回显与改密时自动填 `current`；空/未记录为 SQL NULL。`set-relays` 整表替换时按 url 保留已有密文与 epoch。其它节点不会立刻收到轮换通知：它们仍展示自己记下的那份，直到下一次 rotate 用该副本作 `current` 被中继以 `relay_password_invalid` 拒绝，节点才清掉本地副本（`known` 变 false），界面下次改密会要求手输当前口令。
`uplink_kind` 取值 `'relay' | 'none'`，非 `'relay'` 一律视为未挂载。迁移 `0057_remove_hub.sql` 重建 `node_identity`：去掉 `hub_url` 列，把原 `'hub'` 行改成 `'none'`，默认改为 `'none'`。
退出 mesh（`POST /api/local/leave`）时 `MeshMembershipStore.clearAll()` 会一并删掉 `mesh_relays` 与 `mesh_secrets`。

## 7. HTTP 接口

### 7.1 中继侧 `/api/relay/*`

错误体一律 `{ error: { code, message } }`；写接口成功返回 `{ ok: true }`。
未知路径 404 `RELAY_NOT_FOUND`，方法不符 405 `RELAY_METHOD_NOT_ALLOWED`。
**relay 角色缺席时整族路由不存在**，由 gateway 兜底 404——设置页的标签门禁就靠这一点（见 §10）。

#### 无鉴权

| 方法 路由 | 请求 / 响应 |
|---|---|
| `GET /api/relay/health` | → `{ ok, version, tenants, nodesOnline, uptimeMs }` |
| `POST /api/relay/enroll` | body `{ password?, root_public_key: b64url32, root_epoch: int, proof: { bytes, sig } }` → `{ tenant_id, token, password_epoch, passwordVerified }`。`passwordVerified` 为 true 当且仅当中继当时设有 `password_hash` 且本次口令校验通过；未设口令恒为 false |
| `POST /api/relay/password/rotate` | 租户令牌（`x-vibeterm-relay-token`）。body `{ tenantId, current?: string, next: string, mode?: 'keep' \| 'kick' }`（`mode` 默认 `keep`；**无 `force`**，租户不能绕过离线守卫）。校验令牌属于 `tenantId`。`next` 缺失、为 `null` 或空串 → 400 `RELAY_INVALID_BODY`：租户路径只能换口令、**不能清除**中继口令（清除只由运营者 `POST /api/relay/password` 完成）。中继尚未设接入密码 → 409 `relay_password_unset`。`next` 短于 8 → 400 `relay_password_too_short`；`current` 不对 → 401 `relay_password_invalid` 并计入 enroll 同源限流（口令校验走同一道 KDF 闸）。成功只推进 `password_epoch`、不抬全局 `min_token_epoch`，响应 `{ ok: true, passwordEpoch }`。`kick` 的离线守卫只统计**调用租户**自己的 admitted 成员（409 `relay_members_offline` `{ online, admitted }`），且只作废调用租户（§15）。限流触顶 → 429 `RELAY_RATE_LIMITED`（带 `retry-after` / `retryAfterMs`） |

`proof` 是 `tmex/relay-enroll/v1` 的 Borsh 签名：
`domain(string) ‖ relay_host(string) ‖ root_public_key(32) ‖ ts(u64)`，用根钥 Ed25519 签，时间窗 ±5 分钟。
它防的是「拿别人的根公钥占坑」。

错误码：`RELAY_INVALID_BODY` 400 / `RELAY_BAD_PROOF` 401（域、host、pk、时间窗、签名任一不符）/
`RELAY_PASSWORD_REQUIRED` 401 / `RELAY_PASSWORD_INVALID` 401 /
`RELAY_RATE_LIMITED` 429（同一来源 15 分钟内 5 次口令失败后，**任何** enroll / 租户 rotate 都拒；口令 KDF 并发或速率已满时也立即 429，不排队；响应带 `retry-after`）/
`RELAY_QUOTA_TENANTS` 409（已达生效的租户上限，默认 50，见 §11.2；判定在口令校验**之后**，免得满员中继变成口令探测器。
同一根公钥的重发令牌不受影响）。

口令校验（argon2id，64 MiB）跑在主线程上，经 `RelayEnrollLimiter.reserveKdf()` 闸控：限流 key 为 `limiterIpKey`（IPv4 原址，IPv6 取 /64）；开算**之前**先记一次失败，口令正确才清掉；同一来源同时只允许一个在算；全中继最多 2 个并行、每分钟最多 30 次，超出立即 429。未放进 Worker：生产网关打包成单文件运行时，Worker 只能用内联源码（同 `loop-watchdog`），加载不了 hash-wasm；单次 KDF 约 0.5 s，上述并发与速率上限把事件循环被占用的时长与比例压在固定上界内。

同一根公钥重复 enroll = 重新签发令牌（被踢后重输口令的路径）：`tenant_id` 不变、`token_epoch` 置为当前
`password_epoch`、清 `kicked`，并**立刻踢掉持旧令牌的 uplink**。匹配用的是租户**当前**根公钥，
`root_epoch` 只由根轮换 sidecar 推进，enroll body 里的自称值只在建新租户时当初值。

#### 租户令牌（header `x-vibeterm-relay-token: <token 原文 b64url>`）

| 方法 路由 | 请求 / 响应 |
|---|---|
| `POST /api/relay/tenants/:tenantId/enrollments` | body `{ id, enroll_pk, authorization, authorization_sig, exp }` → `201 { ok: true }`。与 uplink `relay.enroll.create` 共用创建逻辑：验当前根公钥、`exp` 上限、每租户未使用上限 32（`ENROLLMENT_QUOTA`）、16 条 / 60 s（`ENROLLMENT_RATE_LIMITED`）。同 `id` 同 payload 幂等；同 `id` 不同 payload → 409 `RELAY_ENROLLMENT_CONFLICT` |
| `POST /api/relay/tenants/:tenantId/enrollments/redeem` | body `{ certificate, cert_sig, pop }`（都 b64url；**不上传 name**）→ `{ tenant_id, relays: [publicUrl], rtc, key_log: [{seq, blob}], has_more }`。`key_log` 是从 seq 1 起、累计不超过 8 MiB 的连续前缀；`has_more: true` 时新 CLI 在提交本机状态前分页 `GET …/keylog`（`from_seq`/`limit`）直到完整。旧 CLI 不翻页，日志超过前缀时会因锚点不在链上而失败（以前整包超过 16 MiB 也会失败） |
| `GET /api/relay/tenants/:tenantId/enrollments/:enrollPkB64url` | → `{ authorization, authorization_sig, exp, used_at, now }` |

lookup 这条路由是必需的：`applyAdmitNode` 硬性要求 `certificate.uid === authorization.uid`，
而 r3 串里没有 uid，redeem 又是一次性的，加入方必须在造证书之前先读出租户 uid。

查询和兑换均检查加入码有效期。新节点通过中继返回的 `exp` 和 `now` 计算剩余时间，旧中继未返回 `now` 时使用本机时间。等待批准沿用原到期时间，最后查询一次批准结果。未获批准的过期申请需要重新生成加入码。

redeem 校验顺序：令牌 → enrollment 存在且属本租户 → `enroll_pk` 一致 → 未用过 → 未过期 → `cert_sig` →
PoP（`encodeRedeemPopMessage`，用证书里的 `ed_pk` 验，必填）→ 节点已 revoked 则拒 → 同 node_id 已有不同公钥的行则拒（409 `RELAY_MEMBER_CONFLICT`）→ 新节点查 `maxNodes` 配额 →
消费 enrollment → `relay_nodes` 建 `pending` 行（已有行不改）→ 向该租户全部在线节点广播 `enroll.redeemed`。

错误码：`RELAY_UNAUTHORIZED` 401 / `RELAY_TOKEN_INVALID` 401（令牌不符或 epoch 过旧）/
`RELAY_JOIN_CODE_STALE` 401（加入码里的租户令牌已因撤销节点轮换失效，lookup 与 redeem 均返回）/
`RELAY_TENANT_KICKED` 401 / `RELAY_TENANT_NOT_FOUND` 404 / `RELAY_INVALID_BODY` 400 /
`RELAY_BAD_CERTIFICATE` 400 / `RELAY_ENROLLMENT_UNKNOWN` 400（含跨租户，不区分以免泄露）/
`RELAY_ENROLLMENT_USED` 400 / `RELAY_ENROLLMENT_EXPIRED` 400 / `RELAY_BAD_CERT_SIG` 400 /
`RELAY_BAD_POP` 400 / `RELAY_NODE_REVOKED` 409 / `RELAY_MEMBER_CONFLICT` 409 / `RELAY_QUOTA_NODES` 409 /
`RELAY_ENROLLMENT_CONFLICT` 409 / `ENROLLMENT_QUOTA` 409 / `ENROLLMENT_RATE_LIMITED` 429。
lookup 找不到（含 b64url 非法、跨租户）一律 404 `RELAY_NOT_FOUND`。

#### 管理（bearer 管理令牌 **或** 本机 node-session）

鉴权：`Authorization: Bearer <token>` 或 `x-vibeterm-relay-admin-token`，比的是 sha256 的常数时间比较；
`relay,node` 时 assemble 额外注入 `isLocalUserAuthenticated`，本机已登录会话直接可用。失败一律 401 `RELAY_UNAUTHORIZED`。

| 方法 路由 | 说明 |
|---|---|
| `GET /api/relay/status` | `{ config: { hasPassword, passwordEpoch, minTokenEpoch, defaultQuota, limits }, tenants: [...], totals: { tenants, nodes, nodesOnline, streams, bytesIn, bytesOut }, turn }`；`turn.maxAlloc` 为内置 TURN **已监听**时的分配上限（默认 min(64, 中继段端口数)，缺省段 49），外部/关闭/未绑定位 `null`。`bytesIn/Out` = 落库值 + 未刷新的内存增量；`totals.nodes` 是全部租户 pending+admitted 之和（与配额占用同口径）；`limits` 见 §11.2 |
| `POST /api/relay/password` | `{ password: string \| null, mode: 'kick' \| 'keep', force?: boolean }` → `password_epoch += 1`；`kick` 时 `min_token_epoch = password_epoch` 并立刻断开 `token_epoch` 过旧的链路 |
| `PATCH /api/relay/config` | `{ defaultQuota? , limits? }`，二者至少给一个（都不给 400 `RELAY_INVALID_BODY`）。`defaultQuota` 落库并把新配额推给所有「跟随默认」的在线租户（非法 400 `RELAY_BAD_QUOTA`）；`limits` 落库并热更新中继级带宽闸（非法 400 `RELAY_BAD_LIMITS`） |
| `PATCH /api/relay/tenants/:id` | `{ quota?: RelayQuota \| null, label?: string \| null }`；`quota: null` 回到默认，`label` 空串或 null 清空（≤128 字符） |
| `POST /api/relay/tenants/:id/kick` | 可选 body `{ force?: boolean }`；置 `kicked` + 断开；该租户须重新 enroll 才能再连 |
| `DELETE /api/relay/tenants/:id` | 断开 + 删注册表、enrollment、密钥日志、计量 |

租户表每行：`{ id, label, createdAt, lastSeenAt, nodes, nodesOnline, streams, bytesIn, bytesOut, quota, tokenEpoch, kicked }`。
配额越界（如 `maxNodes > 256`）回 400 `RELAY_BAD_QUOTA`。

### 7.2 节点侧 `/api/mesh/relay/*`

全部要求本机 node-session；无会话 401 `{"code":"UNAUTHORIZED"}`，路径不匹配 405 `{"code":"method_not_allowed"}`，
其余错误体是 `{ code, reason? }`（**与中继侧的 `{error:{code,message}}` 不同形**）。
standalone 机器也能用（本机登录门生效时），这是「一台机器从零变成中继租户」的起点。
例外：`GET /api/mesh/relay/status` 对可信本机客户端（`isTrustedLocalClient`：入口直达且套接字对端为回环/内网）免密；
浏览器自报的 `x-vibeterm-client-source` 与 peer 转发请求一律不放行。`vibeterm relay list` 打本机回环时先走这条路径，401 再退回 node-session。

| 方法 路由 | 说明 |
|---|---|
| `GET /api/mesh/relay/status` | 任何模式都回答，见下 |
| `POST /switch` | body `{ url }`，换主中继并写入 `relay.preferredUrl` 固定；见 §9 |
| `POST /unpin` | 清除 `relay.preferredUrl`，`{ ok: true }`。未固定也是 200，不 404 |
| `POST /enroll/proof-material` | body `{url}` → `{ url, relayHost, ts, maxSkewMs, rootPublicKey, rootEpoch }`；调用方据此本地签 proof。错误 `400 INVALID_URL`、`404 UNKNOWN_USER` |
| `POST /enroll` | body `{ url, password?, proof: {bytes, sig} }` → `{ tenantId, token, passwordEpoch, metaEpoch, payload, payloadHash }`。错误 `400 INVALID_URL\|MALFORMED\|BAD_PROOF`、`401 <中继返回的 code>`、`409 NO_ADMITTED_NODES`、`502 RELAY_UNREACHABLE\|RELAY_BAD_RESPONSE\|RELAY_ENROLL_FAILED`。仅当中继响应 `passwordVerified: true` 时写入该 url 的 `enroll_password_enc`（及 epoch）；未设口令（`passwordVerified: false`）则存 `null` |
| `GET /password?url=` | → `{ known: boolean, password: string \| null, passwordEpoch: number \| null }`。明文只回给已鉴权本机会话（`cache-control: no-store`）。未接入该 url → 404 `relay_not_attached`。无会话 / 转发或远端会话 / 分享会话 → 401。解密失败视为 `known: false` |
| `POST /password` | body `{ url, current?: string, next: string, mode?: 'keep'\|'kick' }` → 转发到该中继 `POST /api/relay/password/rotate`（带本机租户令牌）；省略 `current` 时用已存接入密码。`next` 必须是非空字符串，`null` / `''` / 缺省 → 400 `MALFORMED`：租户路径不能清除中继口令（清除只走运营者 `POST /api/relay/password`）。成功后 `setEnrollPassword(url, next, passwordEpoch)`。若用已存副本作 `current` 被拒 `relay_password_invalid`，清掉本地副本（`known` 变 false）。错误映射 `relay_password_invalid` / `relay_password_too_short` / `relay_password_unset` / `relay_members_offline`（带 `{ online, admitted }`）/ `RELAY_RATE_LIMITED`（429，带 `retryAfterMs`）/ `relay_unreachable` / `relay_not_attached` |
| `POST /leave/prepare` | 仅 relay 模式 → `{ metaEpoch, payload, payloadHash }`（空 `relays` 的 `set-relays`） |
| `POST /resend-token/prepare` | 按当前中继表生成 `{ metaEpoch, nodes, payload, payloadHash, requireRelayAck: true }`；这里只准备待签记录，提交后须检查 `relayAck` |
| `POST /remove/prepare` | body `{url}`，摘掉多中继里的某一条，**世代不变**、密钥重新封装给全部未吊销节点。错误 `400 INVALID_URL`、`404 RELAY_NOT_FOUND`、`409 RELAY_LAST\|RELAY_NOT_CONFIGURED\|NO_ADMITTED_NODES\|RELAY_KEY_MISSING` |
| `POST /meta-key/prepare` | body `{op:'admit', node_id}` 或 `{op:'rotate', exclude?:[]}` → `{ epoch, payload, payloadHash }`。错误 `409 RELAY_NOT_CONFIGURED\|NO_ADMITTED_NODES`、`404 UNKNOWN_NODE`、`400 MALFORMED` |
| `GET /join-material` | 仅 relay 模式 → `{ logKey, relays: [{url, tenantId, token}] }`；`?scope=all` 返回全表 |
| `POST /enrollments` | body `{enroll_pk, authorization, authorization_sig, exp?}` → `201 { ok, id, expiresAt, relays: [{url, tenantId, token, accepted:true} \| {url, tenantId, accepted:false, error}] }`，并发扇出到全部已配置中继。错误 `409 DUPLICATE_ENROLL_PK\|RELAY_NOT_CONFIGURED`、`502 RELAY_ENROLL_FANOUT_FAILED` 等 |
| `GET /enrollments/:id` | → `{ status: 'pending'\|'redeemed', enroll_pk, alreadyAdmitted, nodeId?, certificate?, cert_sig? }`，`404 NOT_FOUND` |

`GET /api/mesh/relay/status` 的响应：

```jsonc
{
  "mode": "relay" | "none",
  "tenantId": "<32hex>" | null,
  "relays": [{ "url": "...", "tenantId": "<32hex>", "priority": 0, "online": false, "attached": false,
               "role": "primary" | "secondary" | null,
               "rttMs": null, "peersOnline": null,
               "turn": { "url": "turn:…", "probeOk": true } | null,
               "lastError": null, "kicked": false,
               "pinned": true, "autoSelected": true, "score": 42,
               "enrollPassword": { "known": false } }],
  "preferredUrl": "https://…" | null,
  "autoSelect": { "enabled": true, "lastSwitchAt": 0, "switchReason": "auto-rtt", "nextEvalAt": 0 },
  "metaEpoch": 1,
  "nodesViaRelay": 0,
  "multiAttach": false,
  "reauthRequired": false,
  "quota": { "maxNodes": 16, "maxStreams": 64, "bandwidthBytesPerSec": null, "currentNodes": 3 } | null,
  "keyLog": { "skipped": 0, "blockedSeq": null, "caughtUp": true }
}
```

`keyLog.blockedSeq` 是字符串化的 u64 或 null（见 [§13](#13-已知边界) 的投毒边界）。`quota.currentNodes` 是中继在 `relay.quota` 里下发的当前占用（pending+admitted）。

多中继相关字段（语义见 [§9](#9-节点侧行为)）：

| 字段 | 含义 |
|---|---|
| `tenantId`（行级） | 该中继为本 mesh 签发的租户编号；每台中继各不相同，旧节点不下发。**永远与同一行的 `url` 配对**使用 |
| `tenantId`（顶层） | 当前主中继那一行的租户编号；没有挂上任何中继时取 `priority` 最小的一行。旧客户端「主中继 url + 顶层 `tenantId`」因此仍是同一行 |
| `role` | `primary`（写新记录、出名册、`switch` 的目标）/ `secondary` / `null`（未连接） |
| `online` | **该行**已认证。`attached` 仍只对 primary 为真（2.2.x 前端靠它画「已挂载」） |
| `rttMs` | 每条已连接 uplink 各自最近一次 ping→pong 时延（毫秒；重连清零；未测到为 null） |
| `peersOnline` | 该中继花名册里 `online` 的对端数。行级是否出数看 uplink client 是否 `online`（离线为 null，CLI `-`）；有花名册即计数，**不再**二次要求 `presence.connected`。主中继 `applyList` 与 `setConnected` 曾脱节，二次要求会把主中继 PEERS 打成空。uplink 掉线后花名册仍按 90 s stale hold 保留（见 [§9](#9-节点侧行为)） |
| `turn` | 该中继下发的 TURN 与本机探测结论：`{ url, probeOk, members?, localHint? }`。`probeOk: null` = 还没探。`members` 为该行中继的成员 tally（排除 self；`{ ok, total, updatedAt }`）。`localHint: 'tun'` 仅当 `probeOk === false` 且 TCP 金丝雀判定本机栈就地完成握手（TUN/代理）；金丝雀未跑或已过期不下 hint。新字段全可选，旧壳可忽略 |
| `nodesViaRelay`（顶层） | 全部已连接中继的**在线对端并集**，不是某一条的数字 |
| `multiAttach`（顶层） | 配了 ≥ 2 条未被踢的中继（副中继已启用） |
| `preferredUrl`（顶层） | 用户固定的主中继；未固定且自动优选关闭时不下发 |
| `autoSelect`（顶层） | 自动优选运行状态；关闭时不下发 |
| `pinned` | 该行等于 `preferredUrl` |
| `autoSelected` | 当前主中继由 `auto-rtt` / `auto-failover` 提升（只在 primary） |
| `score` | 自动优选打分（越小越好，毫秒）；只在已连接行、自动优选开启时下发 |
| `enrollPassword` | `{ known }`：本机 `mesh_relays.enroll_password_enc` 是否非空。明文与 `passwordEpoch` 不在 status 里，按需 `GET /password` |

`quota` / `keyLog` 仍是 primary 的原值，`awaitingToken` 在任一副中继待换令牌时也为真。
文件传输**实际生效**的 `maxFileBytes` 另取全部已连接中继里的最小值（`setRelayQuotaProvider`，见 [§11](#11-配额与计量)）。

所有待签 payload 都由调用方（浏览器或 CLI）自己 `buildKeyLogRecord` + 签名 + `POST /api/auth/keylog?hub=sync` 提交
（查询名 `hub` 是冻结别名）；节点在记录**被应用**时才真正切换上级。

### 7.3 `/api/auth/keylog?hub=sync` 的行为

查询名 `?hub=sync` 与响应字段 `hubAck` / `hubError` 是冻结别名。任意 `roles.node` 都走「本地落账后再尽力推给中继」：成功响应仍带 `hubAck: true`（= 本地已应用）。客户端不得依赖 `hubAck` 判断扇出，须看 `relayAck`。

`planKeyLogAppend()`（`apps/gateway/src/mesh/auth-key-log-plan.ts`）：一律 `localFirst: true`。`set-relays` / `meta-key` 在尚未接入中继时 `publish: false`（首次接入没有可问的上级）；已在中继模式下则照常 publish。

「中继模式」的判定来源是已应用的密钥日志本身（`currentState(uid).relays` 非空），
比 `node_identity.uplink_kind` 早一步生效。

本地优先落账时返回 `{ ok, seq, hash, hubAck: true, localApply: true }`，另返回 `relayAck: boolean`，失败时带 `relayError: string`。只有中继实际确认追加，`relayAck` 才是 `true`；离线、超时或 `SEQ_MISMATCH` 均返回 `false`，HTTP 200 与本地落账不回滚。相同记录的重试会重新尝试发布并等待确认。
`localApply` 只是排查用的附加字段。中继回的 `SEQ_MISMATCH` 之类 ack 错误**刻意不转成 HTTP 错误**：
它同样可能只是「中继落后于本地」，转成 409 会把节点永久卡死。

版本门 `KEYLOG_TYPE_UNSUPPORTED_BY_NODES` 读 `peer_cache.version`（只检查未吊销证书对应的对端）。对端已在 peer cache 里但
version 缺失或无法解析时 fail-closed。空 peer cache 只豁免节点侧三类记录
（`set-relays` / `meta-key` / `rename-node`），方便首台节点 bootstrap；`rotate-root-keep` 仍然 fail-closed。
全体未吊销对端须 ≥ `MIN_ROTATE_ROOT_KEEP_RECORD_VERSION`（1.1.16）才放行。

## 8. uplink 协议 `relay/v1`

`WS /relay/uplink`，沿用 `packages/shared/src/link` 的帧与多路复用，ctl 帧 ≤64 KiB（`RELAY_CTL_MAX_BYTES`）。
ctl 是 JSON `{t, ...}`，编解码在 `packages/shared/src/relay/codec.ts`。
`seq` 在 wire 上是 `number | string`（u64 超 2^53 时走字符串），用 `relaySeqToWire` / `relaySeqFromWire` 转换。

| `t` | 方向 | 载荷 | 中继行为 |
|---|---|---|---|
| `auth.challenge` | R→N | `{nonce: b64url32}` | 连上即发，`RELAY_AUTH_TIMEOUT_MS` 10 s 内不认证就断 |
| `relay.auth` | N→R | `{tenant_id, token, node_id, sig, proto, client_version, member?}` | 见下 |
| `auth.ok` | R→N | `{tenant_id, key_log_head_seq, rtc, observedIpv4?}` | 认证成功后回告中继看到的 uplink 源 IPv4（可选；旧节点忽略） |
| `ping` / `pong` | 双向 | | 心跳 15 s，连丢 3 次断 |
| `relay.status` | N→R | `{blob: Envelope(K_meta), epoch}` | 只存内存最新一块 + 触发广播；节点断开即消失 |
| `relay.list` | R→N | `{version, nodes: [{id, online, status, epoch?, blob?}], rtc, key_log_head_seq}` | 全量；先滤掉 `revoked` 再截断到 256 条；整帧超 64 KiB 时退化成不带 `blob` 的清单；100 ms 防抖 |
| `relay.keylog.append` | N→R | `{id, seq, blob, member?: {op, bytes, sig}}` | `seq` 必须 = head+1，否则 `SEQ_MISMATCH`（根签名记录也一样，中继从不改写已有的行）；写入者即链路节点，须仍为 admitted；日志行与 head 同事务提交（CAS） |
| `relay.keylog.ack` | R→N | `{id, ok, seq?, error?, head?, member_ignored?, member_error?}` | 冲突回 `error: 'SEQ_MISMATCH'` 带最新 `head`；另有 `NODE_NOT_ADMITTED`、`TENANT_LOG_FULL` |
| `relay.keylog.req` | N→R | `{from_seq, limit?}` | limit 1..64，默认 32 |
| `relay.keylog.res` / `relay.keylog.push` | R→N | `{records: [{seq, blob}], has_more?}` | append 成功后向**同租户其他**在线节点推 push |
| `relay.rtc` | 双向 | `{rtcSession, from:'browser'\|'node', to, enc: Envelope(K_meta)}` | 校验 `to` 同租户、admitted、在线后转发 |
| `relay.enroll.create` | N→R | `{id, enroll_pk, authorization, authorization_sig, exp}` | 用当前根公钥验 authorization → 落 `relay_enrollments` |
| `relay.enroll.ack` | R→N | `{id, ok, error?}` | |
| `enroll.redeemed` | R→N | `{certificate, cert_sig, enroll_pk, node_id}` | 广播给该租户**全部**在线节点（中继不知道 entry node，**没有 `entry_sid`**） |
| `relay.quota` | R→N | `{maxNodes, maxStreams, bandwidthBytesPerSec, maxFileBytes?, currentNodes?, usage?}` | 认证后与配额变更、节点状态变化时；`maxFileBytes` / `currentNodes` / `usage` 可选（旧中继不下发，缺失即不限） |
| `relay.kicked` | R→N | `{reason: 'password_rotated'\|'kicked'\|'revoked'}` | 随后关闭 |

### `relay.auth` 的准入判定

未完成认证的 uplink 每个来源键（`client-ip.ts` 的 `clientLimiterKey`：`limiterIpKey` 归桶，IPv6 取 /64）最多 16 条、全中继最多 256 条，超出在升级前 429、升级后关闭（`too-many-preauth`），同一 NAT 出口后的多台节点同时重连不会被挡。来源键不能代表单个客户端时不按来源计、只计全局上限：经代理（带 `x-forwarded-for` 等任一转发头）却没开 `VIBETERM_TRUST_PROXY` 时套接字只是代理自己，或开了信任代理但配置的客户端地址头缺失。反代后面的中继应开启信任代理并选对 `VIBETERM_CLIENT_IP_HEADER`，否则全部 uplink 共用全局 256 条。

顺序：`proto === 1` → `client_version ≥ 1.1.23`（`MIN_RELAY_CLIENT_VERSION`，`_dev` 后缀会被剥掉）→
租户存在且未 kicked → `token_epoch ≥ min_token_epoch` → 令牌哈希常数时间比较 → 成员判定 → 验 `sig`。
`sig` = Ed25519(`nonce ‖ relay_host`)，`relay_host` 来自 `VIBETERM_RELAY_PUBLIC_URL`。

节点未知或 `pending` 时必须带 `member`（明文 `admit-node` 记录的 `bytes` + `sig`）：
- 根签名：nonce 签名用 member 里的公钥验过之后才写注册表（建 `admitted` 行或把同公钥的 `pending` 行升为 `admitted`）；建新行前按 `maxNodes` 查配额（与 redeem 同口径），满了 → `quota-nodes`。
- passkey 签名中继验不了：`relay.auth` **不建行也不升行**。只在该租户已有 admitted 节点、且中继上已有同公钥的 `pending` 行（redeem 留下的）时放行，链路照旧是 `pending`（不能追加、不能被选作流目标）；中继上没有该行 → `member-passkey_unadmitted`。passkey admit 进注册表只走已准入链路节点的 `relay.keylog.append`：入口节点在网页确认后推这条记录，新节点被拒时按退避重连，推到之后即为 `admitted`。
- 同一 node_id 已有不同公钥的行 → `member-conflict`。
`revoked` 是终态，任何 admit 都抬不回来。

断连原因字符串（`link.close(reason)`）：`unknown-tenant` / `tenant-kicked` / `token-epoch` / `bad-token` /
`proto-unsupported` / `client-too-old` / `member-required` /
`member-<malformed|type_mismatch|bad_signature|node_mismatch|epoch_mismatch|seq_mismatch|passkey_unverifiable|passkey_unadmitted>` / `member-conflict` / `quota-nodes` /
`revoked` / `bad-sig` / `unauthorized` / `auth-timeout` / `heartbeat-timeout` /
`relay-password_rotated` / `relay-kicked` / `relay-revoked` / `relay-replaced` / `relay-tenant-gone` / `relay-stop`。

认证之后**每条消息**都复查令牌哈希与 `kicked`，防止「库改了但链路还没断」的窗口。

### `member` sidecar 的绑定规则

`member.op` 三取值，中继据此重建注册表 / 跟上根公钥：

| `op` | 对应记录 | 中继采信的签名者 | 效果 |
|---|---|---|---|
| `admit` | `admit-node` | `root`（`passkey` 在有 admitted 节点时容忍） | 新 node_id 建 `admitted` 行；同公钥的 `pending` 行升为 `admitted`；**已有行的公钥永不改写**，公钥不同回 `member_error: 'member_conflict'` |
| `revoke` | `revoke-node` | 仅 `root` | 置 `revoked`（终态）并踢掉该链路；中继上没有该节点行时插一条 `revoked` 行（之后不能再 admit / redeem）。无论有没有行都收紧令牌（§15） |
| `rotate-root` | `rotate-root` / `rotate-root-keep` / `reset-root` | 仅 `root`（**旧根**签名） | CAS 换 `root_public_key`，`root_epoch += 1` |

三条硬规则（缺一条就能重放旧记录把已吊销节点抬回 admitted）：

1. `record.root_epoch` 必须等于租户**当前**根 epoch（`epoch_mismatch`）；
2. 随 append 上来的记录必须就是该 `seq` 的那一条（`seq_mismatch`）；
3. root 签名必须恰好 64 字节（`bad_signature`）；passkey 签名是变长 Borsh 断言，
   codec 允许 ≤4096 字节（`RELAY_CTL_MAX_SIG_BYTES`），但 `revoke` / `rotate-root` 一律 `passkey_unverifiable`。

校验不过时 ack 仍是 `{ok: true, member_ignored: true, member_error: '<原因>'}`——**日志行照旧落库**，
成员判定本来就在节点侧。

**日志只追加**：每次追加都必须归属到一个已准入节点（uplink 链路节点、HTTP 上的已准入节点签名，或 §5b 的口令加入规则），中继不删除、不截断、不改写已有的行，带根签名 sidecar 的记录同样只能落在 head+1。

节点侧（`RelayKeyLogSync`）：本地超前时分页补推；中继拒收本机记录（未准入、日志已满等）时记 `blockedSeq`，`GET /api/mesh/relay/status` 的 `keyLog.caughtUp` 为 `false`，之后每轮追平照常重试，重推被接受即解除，重连时清掉。`SEQ_MISMATCH` 且中继 head 不低于该 seq 表示别的节点先推了，下一轮照常拉取，不记 `blockedSeq`。

### relay 流

OPEN 首帧：中继侧只接受 `{"to":"<32hex nodeId>"}`，转发出去的首帧带上 `{"to":...,"from":...}`。
中继校验 source / target 同租户且均 admitted，否则 `RST unknown-target`。
并发流按**租户**计数（`reserveStream` 先占位再 await，避免并发穿透），超额 `RST quota-streams`。
带宽是每租户令牌桶，只延迟 pump 不丢帧。

## 9. 节点侧行为

### uplink 池

`UplinkPool` 在 `node_identity.uplink_kind = 'relay'` 时把候选来源换成 `mesh_relays`（按 `priority` 升序），`createClient` 造 `RelayUplinkClient`，
`probeHealthz` 打 `GET <relay>/api/relay/health`，`isLocalCandidate` 恒 false。
failover / fail-back / 退避机制与单上联池相同。`uplink_kind = 'none'` 时不构造 client、不拨号。

`RelayUplinkClient` 使用 `relay/v1` ctl：`rtc.signal` → `relay.rtc`（K_meta 封装 `{sdp, candidate}`）、
`key.log.append` → `relay.keylog.append`、`ping/pong` 直通。
因此 `createKeyLogPublisher` 与 `MeshRtcSignalRouter` 一行未改就能在中继模式工作。
心跳 ping→pong 记下最新 RTT，经 `/api/mesh/relay/status` 的对应行 `rttMs` 暴露；重连清零。

### 多中继：主 + 副全连（2.3.0 起；N 条，2.4.x）

配了 ≥ 2 条未被踢的中继时，节点对**每一条**都保持一条活的 uplink（上限 `RELAY_RECORD_MAX_RELAYS = 16`，不是 2）。
池里那条 live client 是**主中继**（唯一密钥日志写者），其余全部是副中继
（`relay-secondary-attach.ts`，各自 1 s → 60 s 退避重连）。角色仍是二元 `primary | secondary`，没有 tertiary。单中继配置不产生副中继。
`primaryUrl` 取池的 `primaryTarget()`——**已挂上的中继 URL，否则正在拨的 URL，否则上次尝试的 URL**，只有池空闲/已停才为 null；
不要回退到 presence 里的旧值，否则故障转移后 secondary 会与池抢同一 URL。主中继重拨空窗期只排除正在拨的那一条，
其余已挂上的副中继原样保留（不拆、不重置退避），避免重挂风暴与在飞流中断；仍在配置里的行断开一律走 `stop`
（`markDisconnected` + decay 宽限），只有配置里真的没了才 `gone`（`presence.remove`）。循环自然退出必须释放槽位并 `reconcile`，
否则残留僵尸槽不再重试。detach 时清 presence 的 primary。

| | 主中继 | 副中继 |
|---|---|---|
| 新密钥日志记录 | 只由它 `appendAndAck`（单写者，避免分叉） | 只做追平：拉取缺失记录、推送已应用的记录 |
| 成员名册 | `relay.list` 的权威来源，写 `peer_cache` | 只更新在线状态索引（presence） |
| 入站中继流 / `relay.rtc` 信令 | 受理 | 同样受理 |
| `POST /api/mesh/relay/switch` | 切换的就是它 | 不受影响，继续连着 |

- **按对选中继**（`chooseRelay`）：在「已连接、且该对端在其清单里在线」的中继里取 `rtt(本机,R) + rtt(对端,R)` 最小的一条；
  缺样本的行排在有样本的行之后，并列回落主中继与 `priority`。对端 RTT 来自加密状态块新增的可选字段 `rtt_ms`
  （每条 uplink 上报自己到该中继的心跳 RTT，2.2.x 解码器忽略它）。开流失败且原因恰为 `offline` / `unknown-target` 时，
  在主中继上重试一次。握手完成前的连接错误（含 `uplink-retiring`、`quota-streams`、`open-failed`）换成 `relay-open-local`，
  换下一条中继，分类为 skip，不记到对端熔断上。`offline` / `unknown-target` 仍是原来的错误，可以记到对端。
  日志 `[mesh][peer] relay choose peer=… via=… score_ms=… candidates=N`。
- **中继拨号熔断**只计能归因到对端的失败（握手超时、`open-failed`、对端 RST、peer-id 不符、`offline`、`unknown-target`）。
  本端中止、冷却、上行不在线、`relay-open-local` 等 skip。补路径（ensurePaths）的后台中继拨号不进前台熔断，也不进它的 single-flight。
  本机网络指纹变化时清掉 DoH 失败、副中继退避和这份熔断。`healthz` 使用钉扎的 CA，不清共享的 DoH 偏好。
- **在线名册取并集**：中继模式下 mesh 的「在线」= 各中继清单的并集；某条 uplink 掉线后它那份在线状态保留 90 s，
  到期只把**仅在该中继上可见**的对端置离线。
- **TURN / STUN 合并**：每条中继各贡献至多一条 TURN，按主中继优先去重成数组；某条中继下发 `turn: null` 或断开，
  只撤回**它自己**那条。STUN 取并集。libjuice 最多纳入 2 条 TURN（`MAX_TURN_ICE_ENTRIES`）：每次拨号重建 ICE 时，若有探测记录则**只纳入 `ok` 的条目**，再按 RTT 升序、主中继、原序取前两条；没有任何探测记录时回落到已按探测过滤的 gated `turn` 列表，而不是未过滤的 `turnConfigured`。未探测成功的 TURN 不会进入 ICE（mux 打开时 libjuice gathering 会卡住）。选集变化打一条 `[mesh][rtc] turn pick urls=… dropped=… by=probe-rtt`。
- **被踢**：`relay.kicked` 只标它自己那一行，其余中继不受影响。
- `POST /api/mesh/relay/switch { url }` 的语义因此变成**换主中继并固定**：目标已是在线主中继回 409 `RELAY_ALREADY_ATTACHED`。
  目标当前是**在线副中继**时，接管那条 `RelayUplinkClient`（名册、enrollment、RTC、密钥日志发布），不 `stop()`。接不下来（没有 `adoptPrimaryWiring`，或还没 online）就在新主认证完成前保持这条副连接；拨号失败不释放它，认证成功后才按副中继槽位收掉。被换下来的旧主仍走排空（见 [路径优选](./path-selection.md)「中继 uplink 排空」），排空结束后按副中继重新挂上。成功后写入 `gateway_kv` 键 `relay.preferredUrl`。
- `POST /api/mesh/relay/unpin` 清除该固定，`{ ok: true, unpinned: boolean }`；本来就没固定也是 200（`unpinned: false`）。
- **自动优选主中继**（`VIBETERM_RELAY_AUTO_SELECT`，未设时 ≥ 2 条未踢中继默认开）：按 uplink 心跳 RTT 的 EWMA 打分，
  `scoreMs = ewmaRtt + 0.15×pathBestMs + 0.05×(peersOnline/maxNodes)×1000 + 失败罚分`，
  候选需在线、未踢、≥ 2 个真实心跳 RTT 样本；相对当前好出 `max(15 ms, 30%)` 且连续 2 次评估（两次计入间隔 ≥ 评估周期）、距上次挂上主中继 ≥ 10 分钟、
  `healthz` 立刻通过、当前主中继排空在途流（`reason=auto-select`）后，走与 HTTP switch 同一条 `runRelaySwitch(..., { persistPin: false })`，
  **不写** `preferredUrl`。成功后写入进程内、不落库的 `autoPreferredUrl`，`candidates()` 按 `preferredUrl ?? autoPreferredUrl` 排序，让自动选中的主中继排在候选首位，从而停掉 `probePreferred` 的 failback 探测；手动 pin 优先于 autoPreferred；unpin 后把当前主中继留在 autoPreferred，避免立刻被探测拽回 priority 0。autoPreferred 对应行被踢或从列表删除时清除。有固定且该行未踢/未消失时冻结自动切换（failback 仍会回到固定）。
  评估周期 `VIBETERM_RELAY_AUTO_SELECT_INTERVAL_MS`（默认 60 s，范围 1 s…24 h），心跳 RTT / 上线离线 / 被踢也会触发（合并，但滞环计数仍锚在评估周期上）。
  排空醒来后会重跑打分与 pin 检查，决策变了或期间出现固定则放弃本次切换。
  日志 `[relay][auto] switch from=… to=… reason=auto-rtt score_from=… score_to=…`；门挡住时 `[relay][auto] hold …`（60 s 节流）。
  按对选路 `chooseRelay` 仍独立于谁是主中继。
- **增删副中继不重启主 uplink**（2.3.2）：`set-relays` 只改动非主行时，`runReconcile()` 走轻路径——`uplink.refreshCandidates()` + `RelaySecondaryAttach.reconcile()` 增删 slot，**不碰 live client**。日志 `[relay] targets updated rows=<n> primary=<host> secondaries=<n> (no restart)`（`primary` 取已挂上联的 host，未挂上为 `-`）。主中继被重排但仍挂在旧主上 → 排空重建；已经挂在新主上（例如手动 `switch` 先切过去）→ 仍走轻路径，只刷副中继。主中继行凭证变化、令牌需重认证或中继集合清空，仍走排空重建（`attach.stop()` → `reconfigureUplinkPool()` → `attach.start()`）。同 URL 副中继的租户 / 令牌轮换按凭证摘要拆掉该 slot 并重挂，不重启主 uplink。
- **failback 探测顺序**：`probePreferred` 先对更优先候选做 `healthz`，打 `[uplink] probe ok …` / `[uplink] probe fail …`，**命中才**打 `[uplink] probe waiting drain reason=switch-back …` 并等当前上行排空再 switch-back。不要把健康检查藏在最长 10 分钟的排空等待之后。
- **副中继日志**：连接失败打 `[uplink] secondary connect failed … attempt=… reason=… next_retry_ms=…`，上线打 `[uplink] secondary online …`；失败日志与主 uplink 同一套 30 s 节流（`UPLINK_CONNECT_LOG_INTERVAL_MS`）。`waitUntilClosed` 对已中止信号与离线状态也能返回。

**当前错误**：`RelayUplinkClient` / `UplinkClient` 认证成功即清空 `lastConnectError`；`UplinkPool` 在 promote 时清空该 URL 的诊断；live 链路终止原因（心跳丢失、被踢、远端关闭）在清理前写回该 URL 的诊断。码表在 `packages/shared/src/relay/link-error.ts`（`RELAY_LINK_ERROR_CODES`）；gateway `relay-link-error.ts` 的 `classifyRelayLinkError` 把原始错误归一化为闭集 `RelayLinkErrorCode`（`connect-failed` / `connect-timeout` / `auth-timeout` / `auth-rejected` / `heartbeat-lost` / `kicked` / `revoked` / `dns` / `refused` / `tls` / `protocol` / `unknown`），`stopped` / `aborted` 视为无错误。状态行 DTO 在 `packages/shared/src/relay/status-row.ts`。`GET /api/mesh/relay/status.relays[n]` 带 `lastErrorCode`；`online === true` 时 `lastError` / `lastErrorCode` / `lastErrorAt` 一律为 `null`（api-client 的 `normalizeRelayStatus` 再兜底一次）。前端只在离线时按 `relay.tenant.linkErrors.<code>` 显示。

**手动切换主中继**：`POST /api/mesh/relay/switch { url }`（node-session 鉴权，`apps/gateway/src/mesh/relay-switch-route.ts`）：规范化 URL → 未配置 404 `RELAY_UNKNOWN` / 被踢 409 `RELAY_KICKED` / 已是在线主中继 409 `RELAY_ALREADY_ATTACHED` → `UplinkPool.switchTo(url, signal)` make-before-break，10 s 超时即取消该次切换并回 502 `RELAY_SWITCH_FAILED`（body 带 `lastError` / `lastErrorCode`）；被并发切换取代的调用返回结构化失败。成功后把 URL 写入本机 `gateway_kv` 键 `relay.preferredUrl`，`relay-wiring` 启动时把首选排在候选首位；不改签名的 `set-relays` 记录。前端 `apps/fe/src/node/mesh-relay.ts` 的状态 store 带代数：切换成功后 +1，旧代的轮询结果与在途去重一律丢弃。

**实时用量**：`relay.quota` 帧可带 `usage`，节点侧只对当前 attached 的中继有值，见 [限额与指标](./relay-limits-and-metrics.md)。

本机同时跑 `relay,node` 时，`resolveRelayDialUrl` 若发现目标 host 等于本机 `VIBETERM_RELAY_PUBLIC_URL` 的 host，
把 HTTP/WS 拨号改成 `http://127.0.0.1:<GATEWAY_PORT>`（避开 hairpin NAT）。认证签名仍绑公网 host；回环拨号跳过 CA pin。

### 系统 DNS 失败时的 DoH 重拨（`dial-resolve.ts`）

上联 / 中继拨号与 `healthz` / CA 探测共用 `resolveDialHost`：先系统 lookup（3 s），失败再走 DoH，
按解析到的 IP 重拨。**注意 Bun 1.3.14 的 WebSocket 客户端只按 URL host 校验证书、URL 为 IP 字面量时跳过 SAN 校验，
`tls.serverName` 只设 SNI**（`fetch` 则按 `serverName` 校验），所以 WS 按 IP 重拨前先用 `fetch` 对 `https://<ip>/healthz`
（中继为 `/api/relay/health`）以原主机名做一次证书校验（`dial-identity.ts`），失败则不重拨并记 `dns fallback identity check failed`；
HTTP `Host` 头用含端口的 `URL.host`。**系统解析失败、或系统答案是 fake-IP（`198.18.0.0/15`）且 TCP 连接失败时，DoH 解析成功才重拨**（`via === 'doh'`）。
系统答案为 fake-IP 时，第一次拨号只用短预算（`min(3000, floor(timeoutMs / 3))` ms），失败后再用剩余预算打 DoH 真实 IP；真实 IP 仍走整段超时、单次尝试。
`ECONNREFUSED` / `ConnectionRefused`（非 fake-IP）、鉴权拒绝、协议错误原样抛出；解析受调用方 signal 与探测超时约束。
正缓存 60 s、负缓存 15 s。日志 `[uplink] dns fallback host=… ip=… via=doh` 与
`[uplink] dns recovered host=…`（系统解析恢复后）。默认开；`VIBETERM_DIAL_DNS_FALLBACK=off` 关闭。
DoH 端点必须是 **https 的 IP 字面量**（系统解析器坏掉时域名端点自己也解析不出来），缺省
`223.5.5.5` → `120.53.53.53` → `1.1.1.1` → `8.8.8.8`（境内优先，300 ms 交错并发、单端点 2 s、超时端点记忆 60 s、4xx 只跳过本次），`VIBETERM_DOH_ENDPOINTS` 可覆盖；
隧道边缘与 STUN 解析共用同一份列表。动机与排障见 [mesh 运维「常见排障」](../operations/mesh-operations.md)。

### 记录应用与重连

`set-relays` / `meta-key` 应用后触发 `RelaySecrets.reconcile()`：重放密钥日志 → 解出自己的 `K_log` / `K_meta`
入 `mesh_secrets` → 整表写 `mesh_relays` → 设 `uplink_kind`。仅副中继行集合变化、或主中继已经挂在新主上时走轻路径（刷新候选、增删挂载，不重启主 uplink）；
主中继被重排却仍挂旧主、主行凭证变化或令牌需重认证才 `uplink.stop()` + `start()`。同 URL 副中继凭证轮换只拆该 slot 重挂。只是世代变了就立刻 `sendStatus()` 重发状态块（否则对端要等下一个心跳才看得见本节点）。

### 密钥日志双向同步

本地 head > 中继 head → 分页上传缺失记录（每页 64 条）；反之下载、解密、逐条验签应用。
**解不开或接不上链的记录会被跳过并计数**，游标推过那一页继续，不会永远卡在同一页；
`skipped` / `blockedSeq` / `caughtUp` 经 `keyLogHealth()` 暴露在 `GET /api/mesh/relay/status` 的 `keyLog` 字段里。
单次追平最多 4096 页（防伪造的天文 seq 空转）。

### 对端清单

`relay.list` → 解开对端状态块后写 `peer_cache`（含 `direct_capable`）；
解不开（旧世代 / 被排除）时回落到本地 `peer_cache.directCapable`。
清单处理串行化并按 `version` 丢弃过期帧，避免大清单晚于小清单完成导致回退。
帧上可选 `boot`（中继进程启动时生成的 8 字节 id）。`boot` 变了，或这条 uplink 重新连上（本端 `listBoot` 清空），就把已见版本归零，中继从 1 再计的序列照收。旧中继不带 `boot`，行为与以前相同。presence 的 `connected` 表示这条客户端链路在线，不是清单版本标志。谁可以对外连接由 `UplinkPool.primaryTarget()` 决定：正在拨的目标，否则已挂上的主。

### 被踢与重认证

收到 `relay.kicked` → `mesh_relays.kicked = true`，`status.reauthRequired` 翻真。
重新 enroll（同一根公钥）会拿到新令牌、`replaceRelays` 把 `kicked` 清零；`RelayUplinkClient` 认证成功也会清。

### 加节点

中继的 `enroll.redeemed` 没有 `entry_sid`，所以浏览器不能靠 `/mesh/ws` 实时推送，只能轮询
`GET /api/mesh/relay/enrollments/:id`。节点侧收到广播后会把证书并进本地 `enrollment_tokens`
（`acceptRelayEnrollRedeemed`），轮询才拿得到 `status: 'redeemed'`。

### 节点名

中继模式下节点名由节点自持（`node_identity.name`，`relay join --name` 写入），随状态块下发；
取不到时回落 `site_settings.siteName`。改任意节点的名字走密钥日志记录 `rename-node`
（`root` / `passkey` 签名，`minVersion 1.1.24`）：前端本地 `buildKeyLogRecord` 后
`POST /api/auth/keylog?hub=sync` 提交已签名记录（查询名是冻结别名；与 `set-relays` 同一条路径）。
每台节点应用时更新 `peer_cache.name`；若 `node_id` 是本机则同步 `node_identity.name` 与站点名。

## 10. CLI 与网页

### 运营者命令（中继机本地）

读安装版 `app.env` 的 `GATEWAY_PORT` 与 `VIBETERM_RELAY_ADMIN_TOKEN`，一律打 `http://127.0.0.1:<port>`，
带 `Authorization: Bearer`。缺令牌时报
`VIBETERM_RELAY_ADMIN_TOKEN missing from app.env; this machine is not running the relay role`。

| 命令 | HTTP |
|---|---|
| `vibeterm relay status [--json]` | `GET /api/relay/status`；末尾一行 `turn: builtin\|external\|off …`（监听状态、地址、公网 IP、端口段、分配数、错误） |
| `vibeterm relay tenants [--json]` | 同上，打印租户表 |
| `vibeterm relay metrics [--members] [--json]` | `GET /api/relay/metrics?members=0\|1`；默认 `members=0` 省略成员数组，`--members` 发 `1` 并打成员表；`--json` 打原始 JSON |
| `vibeterm relay passwd [--clear] [--kick\|--keep]` | `POST /api/relay/password`；默认 `keep`，先打印后果说明再隐藏输入两遍 |
| `vibeterm relay kick <tenantId>` | `POST /api/relay/tenants/:id/kick` |
| `vibeterm relay remove <tenantId> [--yes]` | `DELETE /api/relay/tenants/:id`；非 TTY 且无 `--yes` 直接报错 |
| `vibeterm relay quota <tenantId\|default> [--max-nodes N] [--max-streams N] [--bandwidth <KBps>\|unlimited] [--max-file-mb <MB>\|none] [--inherit]` | `PATCH /api/relay/config` 或 `PATCH /api/relay/tenants/:id`；`--inherit` 发 `{quota: null}` |
| `vibeterm relay limits [--max-tenants N\|none] [--total-bandwidth-kb <KBps>\|none] [--fair-share on\|off]` | `PATCH /api/relay/config` 的 `{limits}`；不带参数只读并打印当前限额 |
| `vibeterm relay label <tenantId> <text...>` | `PATCH /api/relay/tenants/:id` |

```bash
vibeterm relay status --json
vibeterm relay passwd --kick                     # 隐藏输入两遍，旧令牌全部作废
vibeterm relay quota default --max-nodes 16 --bandwidth 512
vibeterm relay quota abcd…ef --inherit
vibeterm relay label abcd…ef 上海 A 机
vibeterm relay remove abcd…ef --yes
```

### 租户命令（任意节点本地）

都需要本机用户密码（`VIBETERM_PASSWORD` 或隐藏输入）来派生根钥并登录本机 gateway 拿 node-session。
`relay leave` 仍要密码（它签 `set-relays`）；`relay list` 打本机回环时先免密读 `GET /api/mesh/relay/status`，401 再退回登录。

| 命令 | 流程 |
|---|---|
| `vibeterm relay enroll <url> [--password <p>] [--username <n>]` | 探 `GET <url>/api/relay/health` → 无本地用户则先建 → `GET /api/auth/mode` + 登录 → `proof-material` → 本地签 proof → `POST /api/mesh/relay/enroll` → 签 `set-relays` 提交 `?hub=sync` → 轮询 `status` 直到 `mode==='relay'` 且在线（≤30 s） |
| `vibeterm relay reauth <url> [--password <p>]` | 与 enroll 同一条链路（按 url 去重，租户不变、令牌换新），只是提示语不同 |
| `vibeterm relay leave` | `leave/prepare` → 签 `set-relays`（空列表）→ 提交 → 轮询直到 `mode !== 'relay'` |
| `vibeterm relay list [--json]` | `GET /api/mesh/relay/status`，打印 mode / tenant / meta 世代 / peers（并集）/ `multi-attach` + 中继表，列为 `PRI URL ROLE STATE RTT PEERS TURN NOTE`。TURN 列：本机 ok 且有 members → `(ok, N/M)`；本机 fail 且有 members → `(down, N/M nodes ok)`；本机 fail 无 members → `(down)`。`--json` 打 `raw`，`members` / `localHint` 原样出去 |

```bash
vibeterm relay enroll https://relay.example --password '<中继口令>'
vibeterm relay list --json
printf '%s\n' 'r3.<...>' | vibeterm relay join --token-stdin  # 无需 url；令牌不进 argv
VIBETERM_RELAY_JOIN_TOKEN='r3.<...>' vibeterm relay join      # 同上
vibeterm relay join --token r3.<...>                          # 仍可用，会警告 argv 对本机其他用户可见
vibeterm relay join https://relay-b.example --token-stdin     # url 只用于把该中继提到 failover 队首
```

`relay join` 的 r3 分支把角色经 `relayJoinRoleName()` 归一（`relay,node` 保持 `relay,node`，其余落 `node`）。
兑换成功后打印确认码 `enrollSas(certificateBytes)`，须与网页确认加入时显示的号码一致。
签名提交带有界乐观重试（4 次）：并发冲突时重读 head、**重新取一份 payload**、重签重发；
中途根 epoch 变了立即中止并抛 `RELAY_ROOT_ROTATED`。
CA 指纹后缀存在时，先无令牌拉 `GET <relay>/api/tls/ca.crt` 对指纹、pin 住再发任何带令牌的请求；
指纹不符**不 failover**，直接中止（这是安全信号）。

### 初始化

```bash
vibeterm init --role relay --relay-public-url https://relay.example --no-interactive
vibeterm init --role relay,node --relay-public-url https://relay.example
```

`relay` 单跑跳过 tmux 依赖检查；`--relay-public-url` 在落任何配置之前就按
`normalizeRelayUrl` 校验（非 https 且非回环直接拒），交互模式最多重问 3 次。
`init` 结束时打印管理令牌所在的 `app.env` 路径。

### 网页

网页初始化（仅 standalone）：`POST /api/setup/relay`，body `{ role: 'relay' | 'relay,node', relayPublicUrl, relayPassword?, username?, password?, directEnable? }`。
写入 `VIBETERM_ROLES` / `VIBETERM_RELAY_PUBLIC_URL`、保留或生成 `VIBETERM_RELAY_ADMIN_TOKEN`（响应里不回令牌）；`relayPassword` 只 hash 进 `relay_config`，不写 `app.env`。`relay,node` 还会建本机用户。随后 `withSetupTransition` 重启。

`POST /api/local/leave` 增加可选 `targetRole: 'standalone' | 'relay'`（默认 standalone）。`relay,node → relay` 清 mesh 成员，并删掉 `root_public_key` 等于本机用户根公钥的那条 `relay_tenants`（级联清该租户的 nodes / enrollments / key_log），其它租户与中继 env 键保留；leave 随后立刻重启，本机幽灵租户上的在线 uplink 随进程断开。去 standalone 则两边都清，并删掉 `VIBETERM_RELAY_*`。`node` 不能直接 `targetRole: relay`（400 `invalid_target`）。`GET /api/local/status` 在本机含 relay 角色时多一块 `relay: { publicUrl, hasPassword, tenantCount, nodesOnline, currentNodes }`，不含令牌或口令哈希。

**租户侧（设置 → 节点）**：上级链路区块显示每条中继的
url / 在线 / 主中继·副中继 / 该行 RTT / 在线对端数 / TURN 标签 / 优先级 / 最近错误 / 被踢标记，外加「元数据密钥第 N 代」
「经中继可见 N 个节点」「配额」；每行都有「设为主中继」按钮，已是主中继或被踢的行置灰。节点徽标在走中继时标出「中转（经 <host>）」。
TURN chip：本机 ok →「TURN 可达」，有 members 时追加「 · N/M 节点」；本机 fail →「TURN 本机不可达」，有 members 时追加「 · N/M 节点可达」（`N>0` 琥珀，`N===0` 或无 members 为危险色）；未探测 →「TURN 未探测」。`localHint === 'tun'` 时 chip `title` 为「本机代理/TUN 未转发 UDP，探测结果仅代表本机」。
菜单项：接入中继、追加中继、移除某条中继（多于一条时逐条列出）、重新输入口令、轮换元数据密钥、离开中继。
加节点向导生成 `r3.` join 串，admit 成功后自动补签 `meta-key {op:'admit'}`，吊销成功后自动补签 `{op:'rotate'}`；
补签失败会留一条持久化的「欠账」并在挂上中继时自动重试一次，告警条上也有手动重试按钮。

**运营者侧（设置 → 中继管理，`relay.admin.tabLabel`，在 `SETTINGS_TAB_BAR` 中紧随 `nodes`，属 `OPTIONAL_SETTINGS_TABS`）**：仅在探针成功时出现。页头三点菜单：修改接入密码、中继限额；未设密码时页头下一条警告。租户卡三点菜单：默认配额。租户行可选（`aria-selected`），选中后接入节点卡只显示该租户成员；接入节点卡带检索（名称 / nodeId / tenantId）、七列排序（`aria-sort` 只落在当前列）与状态筛选，纯函数在 `relay-metrics-model.ts`；中继是盲中继，成员 `name` 恒为 `null`，排序键实际是 `name ?? nodeId`。改口令对话框（清除开关 + 踢/留单选，默认「保留」），踢出与删除确认框（删除需逐字敲出租户编号）。
页头另有一块 TURN 磁贴（内置 / 外部 / 关闭、监听状态、`turn:<host>:<port>`、公网 IP、当前分配数、错误，内置模式下该放行的端口，以及有 `membersProbe` 时的「成员可达 ok/total」：部分失败警告、全失败危险；计数按本机公网 URL 分桶），
数据来自 `GET /api/relay/status` 的 `turn` 段。指标瓦片见 [限额与指标](./relay-limits-and-metrics.md)；本机另有 `vibeterm relay metrics [--members] [--json]`。

**接入向导**（`apps/fe/src/components/side-panels/connect-devices/`）覆盖「经中继 / SSH 直连」两条路径，见 [接入设备面板](../development/connect-devices-panel.md)。追加中继时中继返回的 `RELAY_*` 401 由 `session-interceptor` 豁免，不当作本机会话失效。

**门禁探针**：前端拿不到角色信息，所以进设置页时打一次 `GET /api/relay/status`——
200 → 标签出现；**404 → 本机没有 relay 角色**，标签不出现且本次会话不再探；401 → 不出现但下次挂载重探。
`?tab=relay` 深链在标签隐藏时仍能进，页面自己渲染「未启用」说明。

## 11. 配额与计量

### 11.1 按租户配额（`RelayQuota`，随 `relay.quota` 下发）

| 项 | 默认 | 上限 | 生效点 |
|---|---|---|---|
| `maxNodes` | 16 | **256**（= `RELAY_CTL_MAX_NODES`，`relay.list` 一帧的容量） | redeem 时按 pending + admitted 计，revoked 不占位 |
| `maxStreams` | 64 | 65536 | OPEN 时按租户全部在线节点的并发流总数计，超额 `RST quota-streams` |
| `bandwidthBytesPerSec` | `null`（不限速） | 10 GiB/s | 每租户令牌桶，只延迟不丢帧 |
| `maxFileBytes` | `null`（不限） | 1 TiB | **中继发布、租户节点执行**：节点侧 `effectiveTransferMaxBytes()` 取它与本机 `transferMaxBytes` 的小值，在上传 init 与下载 prepare 处回 `too_large`（413） |

每租户覆盖为 `null` 表示跟随默认。配额变更立刻推 `relay.quota`。

### 11.2 中继级限额（`RelayLimits`，只在中继本地）

| 项 | 默认 | 上限 | 生效点 |
|---|---|---|---|
| `maxTenants` | `null` = 跟随默认 50（`VIBETERM_RELAY_MAX_TENANTS` 覆盖）；要放开就显式设大值 | 65536 | `POST /api/relay/enroll` 建新租户前，409 `RELAY_QUOTA_TENANTS`；指标 `totals.maxTenants` 给生效值 |
| `totalBandwidthBytesPerSec` | `null`（不限） | 10 GiB/s | `pumpMetered` 里租户桶之后的第二道令牌桶，只延迟不丢帧 |
| `fairShare` | 开 | — | 开：每租户在中继桶里占一个逻辑流，按轮转分配；≤4 KiB 帧在每租户 32 KiB/s（突发 64 KiB）预算内走旁路，超出仍进轮转。旁路道与 bulk 道按 `shouldServeBypass` 1:1 交替，有 bulk 排队时旁路最多占整管 50%，与租户数无关。关：bulk 共用一条 FCFS 流、先到先得；旁路道仍按租户轮转，不是 FCFS（小帧旁路预算同样生效） |

读写口：`GET /api/relay/status` 的 `config.limits`、`PATCH /api/relay/config` 的 `{ limits }`
（非法值 400 `RELAY_BAD_LIMITS`）。`GET /api/relay/health` 无鉴权，**不暴露限额**。
`PATCH` 落库后立刻热更新令牌桶速率与公平分配开关，无需重启。
配了 `totalBandwidthBytesPerSec` 时，中继级桶不会无上限旁路小帧（那会破坏租户间公平），而是每租户 32 KiB/s（突发 64 KiB）的有界预算；见 [中继运营限额与性能指标](./relay-limits-and-metrics.md) §3。

`maxFileBytes` 是策略而非强制：中继看不到流里传什么（§2、§13），改过软件的租户可以无视它；
真正保护运营者的是 `totalBandwidthBytesPerSec` 这道硬闸。端口映射没有可声明的大小，
`maxFileBytes` 对它不生效，只有带宽闸管得住。
每租户密钥日志上限：100000 行、已存 64 MiB（`RELAY_TENANT_LOG_MAX_ROWS` / `RELAY_TENANT_LOG_MAX_BYTES`），超出 uplink 回 `TENANT_LOG_FULL`、HTTP 回 507。
未设接入密码（开放中继）时启动日志打一条警告；开放中继仍可启动，靠租户上限与日志上限兜底。管理面未设 `max_tenants` 而现有租户数已超过默认上限时，启动日志另打一条警告：此时新租户一律 409，需显式设 `max_tenants` 或 `VIBETERM_RELAY_MAX_TENANTS`。
另有两条 enrollment 闸：每租户「未过期未使用」上限 32（`ENROLLMENT_QUOTA`）、
创建频率 16 条 / 60 s（`ENROLLMENT_RATE_LIMITED`）；过期行与用过超过 24 h 的行随 30 s 计量刷盘一起清扫。

计量口径：中继从节点读到的每一帧**同时**计入该租户的 `bytesIn` 与 `bytesOut`（转发前记账），
即一次中转的同一份字节两边各记一次。内存累计、30 s 落库，`stop()` 强制刷。

## 12. 运维

- **改口令**：`vibeterm relay passwd`。`--keep`（默认）只推进 `password_epoch`，已接入的租户不受影响；
  `--kick` 同时把 `min_token_epoch` 抬到 `password_epoch`，所有旧令牌立刻失效并断链，
  租户需用新口令 `vibeterm relay reauth <url>`（或网页上「重新输入口令」）恢复，`tenant_id` 不变。
  kick 模式改密检查全部受影响租户，kick 单租户只检查目标租户。只要在线 admitted 成员少于 admitted 总数，返回 HTTP 409
  `{ error: { code: 'relay_members_offline', message: 'relay_members_offline', online, admitted } }`；`force: true` 可覆盖。
  CLI 对应 `--force`，拒绝时显示人数与恢复链：可达节点先 reauth 并刷新密封包，离线成员再执行
  `vibeterm relay join <url> --tenant <id> --password`。pending、revoked 不计入 admitted。
- **踢租户 / 删租户**：`kick` 只作废令牌与断链，数据留着；`remove` 连注册表、enrollment、密钥日志一起删。
  注意被吊销节点如果在吊销当时中继正好离线，中继侧会留一条陈旧的 `admitted` 行，需要运营者手动 `kick`。
- **健康探针**：`GET /api/relay/health` 无鉴权，反代健康检查与节点拨号前探测都用它。
- **TURN 端口**：内置 TURN 要放行 UDP 控制口（默认 40000）与**整段**中继端口（默认 40001-40049）；中继兼 node 时再放行 ICE `40050-40099`。云安全组、面板防火墙、
  `ufw` 三层都要单独放。角色完整入站清单见 `@vibeterm/shared/net` 的 `portPlanForRole`（`init` / `relay join` / `doctor` / 接入向导「放行端口」步打印同一张）。`vibeterm doctor` 在 relay 角色上有一条 `turn` 检查（模式 + 本机 Binding 探测 + 该放行哪些端口），另打印端口计划、peer TCP 是否在听、以及有会话时 self 行 `ports[].status === 'blocked'`；无会话则静默跳过 mesh 探测。`vibeterm relay status` 的 `turn:` 行给监听状态与分配数，日志前缀 `[relay][turn]`。
- **反代 / Access 豁免**：`/relay/uplink`、`/api/relay/health`、`/api/relay/enroll` 在
  `ACCESS_EXEMPT_EXACT_PATHS` 里；`/api/relay/tenants/` 前缀只做 origin 守卫豁免，**不建 Cloudflare bypass 应用**。
  管理面 `/api/relay/status|password|config|tenants/:id` **不豁免**——它们本就该走浏览器会话或管理令牌。
  同一组路径也进了 `domain-access-policy` 的 `isServicePath()`。
- **限速**：enroll 的按 IP 闸用 `clientIpFromRequest()`（trusted-proxy 感知），反代后面不会让所有人共用一个桶；uplink 未认证名额见 §8。
- **升级**：中继与租户节点必须同版本升级到 ≥ 1.1.23——`relay.auth` 上有硬版本门，
  且 `relay.status` / `relay.list` 不带明文 `direct_capable`，与 1.1.23 之前的实现不兼容。
  中继与节点、CLI 应一起升级到本版本：新中继要求 HTTP 追加可归属（§5b），2.14 CLI 对已有成员的口令加入恢复（需追加 `set-relays`）会被拒绝；
  旧中继不认 `revoked_node_ids`，passkey 吊销在旧中继上不生效。
- **迁到中继前若已轮换过根**：须先签 `readmit-node`，再 enroll，最后提交 `set-relays`。CLI 与网页接入会自动按该顺序执行。中继只认识当前根，历史 `admit-node` 无法作为成员证明。远端 enroll 可能换发令牌，因此 readmit 必须发生在 enroll 之前；服务端以 `readmit_required` 防止跳过该顺序。

## 13. 已知边界

- **中继无法验 passkey 签名**（验签需要 `clientDataJSON`，含 origin）。因此 passkey 签名的 `admit` 只经已准入链路节点的
  `relay.keylog.append` 进注册表（新建行或把同公钥的 pending 行升为 admitted），`relay.auth` 上不建行也不升行，
  永远改不了已有节点的公钥；`revoke` 与根轮换只认根签名。passkey 签名的吊销在中继上不生效，由前端随后的
  `force_rotate` 换发（§15）补上：换发请求带本机全部已吊销节点（`revoked_node_ids`），中继把它们标为 `revoked` 并断链，
  同时换掉令牌、把旧令牌降为 `node_only`。
  中继的注册表只是链路准入缓存，真正的成员判定与 `K_meta` 轮换在节点侧完成。
- **中继上的密钥日志由同租户成员共同写入，中继无法审阅内容**。每次追加都必须可归属到一个已准入、未吊销的节点
  （uplink 链路或节点签名，§5b），中继在行上记下写入者。成员写入的、其它成员解不开的记录
  会被跳过并计数（`keyLog.skipped` / `keyLog.blockedSeq`），本地日志无法越过它继续追平。
  中继不改写日志（§8），因此仍处于准入状态的成员若写入异常记录，可在吊销该节点并重建租户日志之前阻塞日志复制。
  这是「中继不看内容」这条隐私边界的直接代价。
- **吊销不轮换 `K_log`**：吊销落库后中继立刻收回吊销前签发令牌的凭令牌 HTTP 访问
  （历史令牌立刻、当前令牌在下一次 enroll 换发后，§15）。令牌由前端在吊销落账后自动换发：对每条已配置的中继重走既有接入流程
  （根钥签 enroll proof → `POST /api/mesh/relay/enroll` → 签返回的 `set-relays`），沿用吊销时的根钥签名者；通行密钥签不出
  proof，会补一次凭据框要求账户密码。批量移除与远程卸载整批只在全部吊销完成后刷新一次。刷新失败不回滚吊销，页面给一行错误与重试，
  在重试成功之前沿用当前令牌。`K_log` 不轮换。
- **中继的成员表里 `revoked` 是终态**：被吊销的 node id 永远不会因为任何（哪怕根签名完好的）`admit-node`
  记录复活；一台机器要重新加入必须换新的节点身份（新 node id）。
- **根轮换必须由租户主动告知中继**：`rotate-root` / `rotate-root-keep` / `reset-root` 记录上传时附带明文 sidecar，
  中继用旧根验签后换公钥并把 `root_epoch` +1。若该记录没能上传（例如中继长期离线），中继会继续用旧公钥验成员记录，
  新的 admit 全被拒；此时用**新根**重新 enroll 会得到一个**新租户**（tenant_id、注册表、日志全新），需要重新加入各节点。
- **根轮换后再迁中继必须 readmit**：中继 enroll 时记下的是当前根公钥与 epoch；旧世代 `admit-node` 一律 `member-epoch_mismatch`。不补 `readmit-node` 则全网无法接入中继。
- **中继一次只看得见 256 个节点**：`relay.list` 一帧最多 `RELAY_CTL_MAX_NODES` 个条目，
  因此每租户 `maxNodes` 配额同样封顶 256；吊销的节点不占清单也不占配额。
- **单文件上限只能由租户节点执行**：中继流里是整段 peer 会话的 AES-GCM 密文，中继看不到文件大小、
  也分不清一条内层流是文件还是终端。因此 `maxFileBytes` 只是中继发布的策略，由租户节点在传输入口拦；
  运营者的硬保护是中继级带宽闸。
- **中继看得到租户根公钥、节点数、在线时段与流量模式**，以及完整的 `certificate` / `authorization` 明文字段
  （admit sidecar 与 `relay.enroll.create` 都要它来建注册表）。
- **多中继全连，但仍无跨中继转发**：2.3.0 起节点对每条中继都保持 uplink（§9），因此落在不同中继上的节点**互相可见**、
  可按对选路。中继之间仍不互转：一对节点必须在**同一台**中继上都在线才有中继路径；某个对端只挂在旧版本单连模式下时，
  能用的就只有它那一台。enrollment 会扇出到全部已配置中继（见 §5），r3 串只编码接受了创建的那些；加入方某台 404 时换下一台。
  新记录、名册与配额仍只认主中继（单写者）。
- **中继不再仲裁 `seq`**：两台节点同时写会各自落本地、其中一台在中继上被 `SEQ_MISMATCH` 拒，之后 catch-up 里报 fork 并打 warn。
  这是「本地成员表权威、中继注册表可重建」的直接后果。实际风险低（前端所有写都在 `withKeyLogLock` 里）。
- **对端版本已写入 `peer_cache.version`**：`relay.list` 解开状态块后落库，解不开时回落缓存。
  `inspectKeyLogRecordCompat` 读这列。对端在 cache 里但
  version 缺失/无法解析时 fail-closed；空 cache 只豁免 `set-relays` / `meta-key` / `rename-node`（首台 bootstrap）。`readmit-node` 要求已有证书，不走空 cache 豁免；也不跳过未进入 `peer_cache` 的未吊销证书（未知版本一律阻塞）。
  `rotate-root-keep` 须全体未吊销对端 ≥ 1.1.16。
  例外：`metaKeyLagging` 名单里的节点（还没拿到当前 `K_meta`，版本无从上报）不参与
  `meta-key` / `set-relays` / `rename-node` 的阻塞判定，见 §4 的「补发落不下去时」。

## 14. 测试与实测

### 进程内集成测试

`apps/gateway/src/relay/integration/`：`relay.integration.test.ts`（5 例）与
`relay-membership.integration.test.ts`（6 例），harness 在 `relay-mesh-harness.ts` / `relay-mesh-types.ts` /
`relay-tenant-ops.ts`。节点栈是真的（`createMigratedAuthDb` + `ensureNodeIdentity` + `createMeshRuntime`，
真实 `UplinkPool` / `RelayUplinkClient` / `RelayKeyLogSync` / `RelaySecrets` / `/api/mesh/relay/*`），
链路走内存 socket 接进 `RelayRuntime.uplink.accept()`，`globalThis.fetch` 被临时改写把
`https://relay.example` 的请求接进进程内 `RelayRuntime.handleRequest`。签记录一律走真实 HTTP
（`GET /api/auth/keylog/head` → 根钥签 → `POST /api/auth/keylog?hub=sync`）。

覆盖场景：接入与扇出、enroll proof 端到端、两租户互不可见、密钥日志双向同步与积压下载、
CLI 用的两条中继路由、改密 kick / keep、吊销 + `meta-key` 轮换、节点数与并发流配额、根轮换。

单元测试在 `apps/gateway/src/relay/relay-{units,routes,uplink,admin,hardening}.test.ts`
与 `apps/gateway/src/mesh/relay-*.test.ts`。
`relay-uplink-client.test.ts` 验证在线应用新令牌时先排空流再重认证，`relay-routes.test.ts` 固定被踢离线的状态字段组合。
CLI 的 `packages/app/src/lib/relay-pack-recovery.test.ts` 使用内存中继验证 kick 后 reauth、显式上传的日志补发、并发发布确认及失败恢复命令；运行时须在 `packages/app` 下执行 `bun test`，以加载 HOME 沙箱。

### 临时实例

从源码起一台纯中继（test 模式不写 env 文件，自动生成的管理令牌不落盘、也不打印，因此显式传 `VIBETERM_RELAY_ADMIN_TOKEN`）：

```bash
VIBETERM_ROLES=relay \
VIBETERM_RELAY_PUBLIC_URL=http://127.0.0.1:19993 \
VIBETERM_RELAY_ADMIN_TOKEN=<scratch-admin-token> \
GATEWAY_PORT=19993 VIBETERM_BIND_HOST=127.0.0.1 \
VIBETERM_TMUX_SOCKET=vibeterm-relay-dev \
NODE_ENV=test DATABASE_URL=<scratch>/relay.db VIBETERM_DIRECT_ENABLED=false \
bun packages/app/src/runtime/server.ts
```

验证要点：`GET /api/relay/health` 200；`GET /api/relay/status` 无鉴权 401、带 bearer 200；`GET /` 404（单跑无前端）；`ws://127.0.0.1:19993/relay/uplink` 首帧是 ctl 上的 `auth.challenge`。tmux 一律用独立 socket，收尾只 `tmux -L vibeterm-relay-dev kill-server`。三进程（中继 + 两台租户节点）的自动化主管见 [中继实测主管](../development/relay-live-harness.md)。

## 15. 令牌换发与宽限（1.1.41 起）

租户令牌只能经密钥日志（`set-relays`）分发给成员节点，而成员必须先通过 `relay.auth` 才拉得到日志。
1.1.40 之前「同一根公钥再 enroll 一律换发令牌并立刻踢掉持旧令牌的链路」，于是
**改完接入口令后（哪怕选了「保留现有租户」）主节点再走一次接入，全体成员节点就会被踢下线且再也拉不到新令牌**——
它们手里只有作废的旧令牌，而新令牌在它们进不去的日志里。这就是「改密后很多节点连不上」的真因。

### 换发判定

`POST /api/relay/enroll` 新增可选字段 `known_token_hash`（调用方手上那份令牌的 sha256 十六进制）。
节点侧 `POST /api/mesh/relay/enroll` 会自动带上 `mesh_relays` 里已存的那一份。中继按 `shouldReissueToken()` 三选一：

| 判定 | 触发条件 | 行为 |
|---|---|---|
| `reuse` | 租户未被踢、`token_epoch ≥ min_token_epoch`，且 `known_token_hash` **等于当前令牌**（常数时间比较，上一代不算） | **不换发**。响应 `token: null`、`token_unchanged: true`，节点沿用本机已存的令牌 |
| `recover` | `kicked` 或 `token_epoch < min_token_epoch` | 换发，清空全部历史令牌，并 `enforceTokenReissue` 断掉持旧令牌的链路 |
| `rotate` | 租户健康但调用方拿不出当前令牌（离开后重新接入、令牌丢失）；当前令牌签发于吊销之前；或请求带 `force_rotate: true` | 换发，旧哈希推入历史环，**不断链** |

`force_rotate`（可选布尔，仅 `true` 生效）：吊销节点后的换发。中继一律 `rotate`，并在换发前把当前令牌与全部历史令牌标为 `node_only`（同下面的吊销收紧），换发后旧令牌只剩 uplink 宽限。中继可能没见过那条吊销（passkey 签名，或吊销只发生在别的中继上），这个字段让换发不依赖中继的推断。

`revoked_node_ids`（可选，32 位小写十六进制 node_id 数组，至多 256 个；格式不对回 400）：只在 enroll 证明由该租户**当前根**签名（命中已有租户）且带 `force_rotate: true` 时生效。中继把每个 node_id 标为 `revoked`（中继没见过的也插一条 `revoked` 行），断开其在线链路，令牌收紧同上；被列出的节点此后用新旧令牌都过不了 `relay.auth`，旧令牌也不能走 HTTP。不带 `force_rotate` 时该字段被忽略。

节点侧 `POST /api/mesh/relay/enroll` 透传请求体里的 `force_rotate`，并在其为 `true` 时从本机密钥日志投影取全部已吊销节点（最近吊销的在前，至多 256 个）填入 `revoked_node_ids`。旧中继忽略这两个字段，等同 `known_token_hash` 判定，被 passkey 吊销的节点在旧中继上仍保持准入。

### 三代历史令牌的宽限

迁移 `0055_relay_token_ring.sql` 给 `relay_tenants` 加了 `previous_tokens_json`，按新到旧保存最多三条 `{ hash, issued_at }`。
迁移会将 0054 的单槽内容及原始时间转入历史环；新列为空时读侧仍兼容旧单槽。新写入同步保留最新单槽。读取有效历史环时，首项哈希和签发时间必须与旧单槽一致；不一致表示旧版修改过令牌状态，以旧单槽重建或清空历史环，防止降级期间 kick／recover 撤销的令牌在再次升级后复活。损坏的历史环不放行历史令牌。
**30 天内最多三次换发仍可恢复最初那一代；第四次换发会淘汰最老的一代。** 每条记录独立计算 30 天期限，后续换发不会延长它。
`rotate` 换发时旧哈希在 `RELAY_PREV_TOKEN_GRACE_MS`（30 天）内仍可认证——`relay.auth`、租户令牌 REST 鉴权、
`relay.keylog.append` 的写鉴权都走 `relayTokenHashAccepted()`。密封包写入只接受当前令牌，历史令牌上传返回 HTTP 409 `RELAY_TOKEN_NOT_CURRENT`，防止旧节点覆盖有效恢复包。链路存续期的复查
（`liveAuthStillValid`）记的是**实际出示的那一代哈希**，因此宽限期内的老链路不会被当成「哈希不符」踢掉。

复查点有三个（`revalidateRelayLive`）：每条 ctl、**心跳那一拍**、每次开流。只跑数据流的链路不产生 ctl，
心跳是它唯一的复查点——少了这一拍，持上一代令牌的链路能活过整个宽限期。

手持**任一历史代**令牌来 enroll 一律走 `rotate` 拿一份新令牌，绝不回 `token_unchanged`：
否则调用方会把那份即将过期的旧令牌再写进 `set-relays` / 密封包，等宽限期一到全网又一起断。

清空历史环与旧单槽的两条路：`POST /api/relay/tenants/:id/kick`（踢租户）与
`POST /api/relay/password` `mode: 'kick'`（`enforceMinTokenEpoch`，作废全部租户的旧令牌）。租户凭令牌调用的
`POST /api/relay/password/rotate` `mode: 'kick'` 只作废**调用租户自己**：置 `kicked`、清空其历史令牌环并以 `password_rotated` 断开其链路，
不抬全局 `min_token_epoch`，其它租户不受影响；该租户须用新口令重新 enroll（`recover`）。
租户改接入密码走 `POST /api/mesh/relay/password` → `POST /api/relay/password/rotate`，默认 `keep`；须出示当前口令（本机已记录则可省略 `current`）。中继尚未设口令时租户 rotate 为 409 `relay_password_unset`，首个口令只由运营者设置；租户侧不能清除口令，网页对话框的新口令必填。其它节点对轮换是惰性感知：本地副本在第一次 `relay_password_invalid` 时被清掉。

### 吊销后的令牌收紧

根签名的 `revoke-node` 在中继落库时（`restrictTokensAfterRevoke`，不论中继上有没有该节点的行），以及带 `force_rotate` 的 enroll 换发前，吊销前签发的全部令牌（含当前令牌）在历史环里标 `node_only`：

- 历史令牌对凭令牌的 HTTP 接口（`GET/POST …/keylog`、`/pack`、enrollment、redeem）**立刻失效**，不再有 30 天宽限；
  在 uplink 认证里仍按原宽限有效，因为 uplink 另要已准入节点的 Ed25519 签名，被吊销节点的行是 `revoked`，用不了。
  这样存活成员不会因为吊销被踢下线、错过新令牌。
- 当前令牌照旧是当前令牌，但下一次 enroll 一律走 `rotate`（不再 `reuse`），换发后它进入历史环同样只剩 uplink 宽限。

混合版本：标记写在 `previous_tokens_json` 的可选字段里，旧版中继读到会忽略它，退回原有 30 天宽限；节点侧协议不变。

### 成员侧

哈希分类区分当前令牌、仍在宽限内的历史令牌（`password_rotated`）与未知、过期令牌（`kicked`）。
`auth.ok`、`ping`、`pong` 均支持可选字段 `token_rotated?: boolean`。中继在有效历史令牌认证及存续连接心跳时发送 `true`，当前令牌为 `false`；旧消息缺失该字段仍兼容。已在线成员无需重连就能得知令牌换代。
`auth.ok` 另有可选 `observedIpv4`：中继在认证成功后回告这条 uplink 的真实源 IPv4（走既有 `clientIp(req)`，信任代理时吃 XFF / CF / X-Real-IP）。节点只采用已认证观测、丢掉回环/私网，并优先于 STUN 广告公网 endpoint；编解码丢弃未知字段，老节点忽略该键。
成员据此设置 `awaitingToken`。`GET /api/mesh/relay/status` 区分以下状态；表中行级字段指受影响的中继，顶层 `reauthRequired` 在任一中继行被踢出时为真。

| 状态 | `online` / `attached` | `awaitingToken` | `reauthRequired` | 行级 `kicked` / `kickedReason` | 含义 |
|---|---|---|---|---|---|
| 宽限内在线（grace-online） | `true` / `true` | `true` | `false` | `false` / `null` | 旧令牌仍可用，可以同步日志取得新令牌 |
| 收到改密踢出后离线（kicked-offline） | `false` / `false` | `true` | `true` | `true` / `password_rotated` | 旧令牌已撤销；等待令牌与需要重新接入同时成立 |
| 第四次换发淘汰后重新连接（evicted-after-4th-rotation） | `false` / `false` | `false` | `false` | `false` / `null` | 未收到踢出帧的新连接以 `bad-token` / `auth-rejected` 失败 |

最后一行描述无既存踢出状态的节点；离线节点在 kick 后首次认证被 `token-epoch` 拒绝时也不会凭认证失败推断已收到 `relay.kicked`。
宽限内成员应用带新令牌的 `set-relays` 后，仍按连接重配置流程排空在途流并重新认证（主中继行的 URL / tenantId / token 变了才走这条，判定已从「整张目标表变了」收紧）；当前令牌的 `auth.ok` 会清除等待状态，即使其中没有 `token_rotated` 字段。旧节点按原有解码规则忽略可选字段。
宽限期内链路保持可用以追平日志，不能为了发送换代提示而主动断链；心跳与开流仍执行相同准入复查。

`mesh_relays` 加了 `kicked_reason`。`relay.kicked` 的 `password_rotated` 表示改密使旧令牌失效并断链，与在线心跳的宽限提示不同。成员没有中继接入口令、也签不出 enroll proof，需要持账户密码的一方完成恢复。
`GET /api/mesh/relay/status` 的 `awaitingToken` 是补充提示，不会清除持久化的踢出状态，也不会替代 `reauthRequired` 对应的重新接入入口。
链路错误分类里 `revoked` 也从 `kicked` 桶拆了出来：被吊销是本节点身份的终态，换新 node id 才能再加入。

### 恢复手段

| 场景 | 做法 |
|---|---|
| 令牌换发时成员正好离线，错过了那条 `set-relays` | 主节点执行 `vibeterm relay resend-token`（或 `POST /api/mesh/relay/resend-token/prepare` + 签名提交）：按**当前**中继表与令牌重签一条 `set-relays`，任何还能读到密钥日志的成员都会拿到 |
| 成员完全够不着密钥日志（令牌已作废，kick 之后尤其如此） | 在该机器上用**账户密码**跑 `vibeterm relay join <url> --tenant <id> --password`，见下 |

#### rekey（只换令牌）分支

本机当前 nodeId 在已验签的远端日志中有成员证书且未被吊销时，`performRelayPasswordJoin` 才走 rekey，不重建用户、不改 env、不重启。仅存在本地账户不算有效成员；`mesh reset-identity` 后的新 nodeId 在验证账户与本地日志前缀一致后，走完整自我承认、密钥封装及身份绑定流程，并保留原用户名。rekey 做以下操作：

1. **同账户判定走密钥日志**，不比根公钥：链的 genesis uid 必须等于本机用户 id，且本地 head 必须是这条链的前缀。
   漏掉一次 `rotate-root-keep` 的成员本地根公钥会与密封包对不上，但它仍是同一个账户，照样能自救；
   genesis uid 不同或链对不上仍报 `local_user_exists`。
2. **追平并应用缺的记录**（含那条 `rotate-root-keep` 与带新令牌的 `set-relays`）。只改 `mesh_relays`
   是不够的：网关下次启动会按**投影**整表重写这张表，把刚装上的令牌又盖回去。
3. **投影是否够新，按密封包钉住的日志头判**，不看「令牌变没变」：只有 seq **严格大于**
   `pack.head_seq` 的 `set-relays` 才算比密封包新。否则会踩进「本机 T0、日志里只有更早那次换发的
   T1、密封包里是从未上链的 T2」——令牌确实变了，采用的却仍是过期的 T1。
4. 投影不够新时用密封包里的令牌补签一条 `set-relays`：**先追加到中继，成功了才本机落账**。
   HTTP 追加带本机已准入节点的 `node_id` + `node_sig`（`relay_host` 为所连中继公开 URL 的 host）。
   反过来的话中继一 `SEQ_MISMATCH` 本地就永久分叉（本地 head 领先中继，此后每次 rekey 都过不了
   前缀校验）。冲突时重新下载、校验、重新派生并重签，最多 3 轮，仍不成显式报错。
5. 补签的前置条件（当前 `K_meta`、可封装的节点）**只读检查**，不成立就在动任何库之前报错
   （`relay_key_missing`，HTTP 409）：半成功会在下一次 reconcile 时静默退回旧令牌。
   这台机器要恢复，得由一台在线节点跑 `vibeterm relay resend-token`。

UI 上「令牌已换代」不再顶掉「重新输入接入密码」那条提醒：被踢的租户（尤其是单节点租户）只能靠重新接入恢复，
动作必须一直摆在那里；换代提醒作为补充说明另一条出路。

kick 模式改密之后主节点必须先用**新接入口令**重新接入（令牌换发，不留宽限），各成员再按上表第二行自救。


### 密封包与 30 天恢复期限

CLI `enroll` / `reauth` 必须成功刷新密封包才报告完成。上传前逐台核对中继日志，复用日志发布路径补齐本地待发布记录（HTTP 追加带本机 `node_id` + `node_sig`，`relay_host` 为该中继公开 URL 的 host），并确认密封包绑定的日志头已到达中继；连接显示在线不代表日志已经追平。并发发布遇到 `SEQ_MISMATCH` 时，只有查回的记录 `bytes`、`sig` 均与本地相同才视为已发布。上传仍遇到 `RELAY_PACK_HEAD_AHEAD` 时再次同步并重试一次。
同步或上传最终失败时退出码为 1，并给出原因与带原 `--install-dir`／`--service-name` 的
`vibeterm relay pack upload` 重试命令；该命令使用与 enroll 相同的本机账户鉴权，从当前令牌和日志头重新生成密封包，并执行相同的上传前同步。
多中继配置必须确认全部目标上传成功，不能用一台成功掩盖另一台失败。若上传被 `RELAY_TOKEN_NOT_CURRENT` 拒绝，先由持当前令牌的节点执行 `vibeterm relay resend-token` 使本机追平；无法读取日志时在本机执行密码加入，然后再上传。

**成员离线超过 30 天、旧令牌宽限已过后，只能通过密码加入恢复，而且前提是密封包已刷新。**
若密封包仍旧或因根轮换被清空，先在可达节点执行 `vibeterm relay reauth <url>` 并完成密封包上传，
再在离线成员执行 `vibeterm relay join <url> --tenant <id> --password`。第四次换发淘汰或显式 kick 会提前触发同样的恢复要求。
`resend-token` 只在 `relayAck: true` 时报告成功；未确认则退出 1，本地已追加的记录保留。超时或 `SEQ_MISMATCH` 时，节点按 seq 查询中继、解密记录，并逐字节核对 `bytes` 和 `sig`；完全一致才确认成功，远端 head 本身不能证明已收到该记录。这使 ACK 丢失后的重试可恢复。它无法救回已经不能认证读取日志的成员。

`vibeterm mesh keylog status` 在中继模式使用中继公布的日志头 seq，读取并解密该条记录后计算真实链哈希，经现有诊断接口比较公共日志位置。同步时输出 `IN_SYNC`；密文不可解、记录缺失或连接不可用仍返回 `UNKNOWN`，不会用零哈希代替远端记录。查询与日志同步串行，避免抢占同一条无请求 ID 的分页响应。
