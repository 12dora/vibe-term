# VibeTerm 多节点架构

本文是多节点互联（mesh）的架构与安全模型规范：拓扑、身份与鉴权（用户自持根钥、密钥日志、节点证书）、链路多路复用与直连、前端多运行时、角色装配与失陷边界；面向改动 `apps/gateway/src/mesh/`、`apps/gateway/src/relay/`、`packages/shared/src/auth/` 的开发者与需要理解威胁模型的运维。安装与日常运维见 [mesh 运维](../operations/mesh-operations.md)，盲中继协议见 [公共中继角色](./relay.md)。

设计原则是「**任意点失陷（含中继）只影响该点**」：中继是盲转发器，不是信任根，也没有可信上级；用户身份为用户自持密钥（密码派生 Ed25519 + passkey），不用 OIDC / JWT；节点成员资格由用户签发的证书链证明；浏览器持临时钥；直连绑定 DTLS 指纹；中继流上跑 SecureChannel 会话密钥；根轮换有 epoch；转发响应加 sandbox 头；会话 18 小时滑动、7 天封顶。

## 背景

mesh 之前的「多设备」是 gateway 通过 SSH 主动连接远程主机（`DeviceType = local | ssh`），要求 gateway 能直达目标地址；用 Cloudflare Tunnel 暴露单机时一个域名只能对应一台机器，内网多台设备无法在单一入口管理，且 gateway 没有应用层鉴权（依赖网络边界）。加入 mesh 后每台 node 内部仍是原来的 `local` / `ssh` 设备。

## 目标

1. 节点挂 0..N 台盲中继，设备侧只需出站连接；零中继的 node 是合法的未挂载成员（peer 直连仍可用）。
2. **任意一台已加入的机器都是完整入口**：打开任意 node 的本地 UI 即可看到并操作其余所有机器；加入后自动发现，无需手动逐台添加。
3. **任意一点失陷（普通 node、中继机）只影响该点**：攻击者拿不到任何可用于操作其他机器的凭证，也读不到经过该点中转的内容。唯一例外是用户**正在使用**的 entry：它提供页面代码并代理流量，在会话窗口内能以用户身份行事（见 §5 安全边界），这是 web 架构固有的信任点。
4. 服务单一用户，为多用户预留（资源表带 `user_id`），不做权限目录、不做用户管理 API/UI。
5. 中继在境外、用户与设备在境内的场景下，**尽量直连**以降低延迟；复杂 NAT 下多级穿透，最终兜底中继流。
6. 中继可同时作为一台设备使用（`relay,node` 同进程双角色）。
7. 中继不可达时，设备本地仍可登录使用，且同内网的 node 之间仍可互相操作。
8. vibeterm-cli 包体积基本不变；中继与 node 同一个包、同一套升级流程。
9. 未加入 mesh 的 standalone 安装行为不变。

## 已确认的取舍

| 议题 | 决策 |
|---|---|
| 拓扑 | **mesh**：节点互连；中继是盲转发器（只搬密文与密封密钥日志）；node 之间经 WebRTC 互相直连 |
| 入口 | 每个 node 的本地 UI 都是完整入口 |
| 发现 | 中继下发密封名册（解开后只含元数据）；节点公钥只来自用户签发的证书链；无 mDNS |
| 中继不可达 | 用缓存的对端地址在内网直连（v1 只用缓存地址，IP 变化后需中继或仍活着的 peer 恢复）；登录流程与在线时完全相同（不经中继） |
| 信任根 | **用户自持密钥**：密码派生 Ed25519（根钥）+ passkey；所有机器只存公钥；node 成员资格由用户签发的证书证明；中继不签发任何凭证、不解密钥日志 |
| 第二因素 | TOTP 保留，密钥用密码派生钥加密存放、登录时现场解密；只防远程猜密码/旁观，不防「失陷 node + 弱口令」离线爆破；独立第二因素用 passkey |
| 会话 | 浏览器临时钥 18 小时（只能登录）；`node-session` 18 小时滑动续期，绝对上限 7 天 |
| OIDC | 移除 |
| 中继兼设备 | `relay,node` 同进程；纯 `relay` 无前端 |
| 部署 | `vibeterm init --role standalone \| node \| relay \| relay,node`，systemd 用户服务 / launchd / OpenRC + SQLite |
| WebRTC 依赖 | `node-datachannel` 的 JS 层内联进 runtime，`.node` 二进制按平台在安装期按需下载到 `<installDir>/native/` |
| 文件传输 | 直连 `bulk` 流，失败回落中转（v1 失败即整体重传） |
| UI 壳 | 不引入 EasyUI，沿用 VibeTerm 现有 UI 体系 |
| 直连承载范围 | 直连是同一逻辑 WS 会话的第二条载体（§3），不迁移会话 |
| node 离线展示 | 每个 node 缓存清单，离线时灰显其设备 |
| 直连支持平台（v1） | macOS arm64 / x64，Linux glibc 与 musl 的 x64 / arm64（`linux-x64-musl` / `linux-arm64-musl` 预构建）；Windows 不在 v1。Linux 上 libc 探测失败则视为不支持，不再猜测 glibc |

## §1 总体拓扑

**核心决策：每台机器仍运行完整的 VibeTerm gateway，并且都是完整入口。中继不接管业务、不参与登录，只按节点编号转发密文，并代存租户密封的密钥日志块。**

术语：mesh 中的一台机器称 **node**（一个 gateway 实例）；node 内部仍是现有 `local` / `ssh` device。用户当前打开的那个 node 称 **entry**。UI 把所有 node 的 device 拍平显示（带 node 徽标），路由 `/n/:nodeId/devices/:deviceId`；`nodeId = self` 表示 entry 自身。

```
浏览器 ──HTTPS/WSS──▶ entry(node A)                      本地流量：进程内
                         │ peer link(A↔B, DTLS)           A 操作 B：REST / WS 中转
                         ▼
                      node B ◀──WebRTC DataChannel（sess + bulk:*）── 浏览器   终端/文件直连
                         │
                      uplink(WSS 出站)
                         ▼
                     relay(s)  ◀── uplink ── A / C / D …    盲转发、密封密钥日志
```

数据路径：

1. **本地**：浏览器访问 entry 自己的 device，与 standalone 相同（加一层登录）。
2. **entry → 目标 node（控制面）**：`/n/:id/api/*` 与 `/n/:id/ws` 由 entry 经 **peer link** 转发到目标 node；peer link 是 node↔node 的多路复用通道（§3），承载 `http` / `ws` / `ctl` 流，与 uplink 同一编解码。
3. **浏览器 → 目标 node（数据面直连）**：浏览器与目标 node 之间建 WebRTC，`sess` 通道作为该 WS 会话的第二条载体，`bulk:*` 承载文件。信令经 entry 的 `/mesh/ws` 转发（entry 再经 peer link 或中继送达目标）。
4. **中继兜底**：peer link 建不起来时（跨 NAT 且穿透失败、对端无 native addon），entry 经 uplink 请求中继打开 `relay` 流到目标 node；其上跑的是 node↔node 端到端加密的 `SecureChannel`（§3），中继只能搬字节。
5. **`relay,node` 同机**：本机 node 拨本机中继时走回环（`resolveRelayDialUrl`），避开 hairpin NAT；认证签名仍绑公网 host。

出站：mesh / 中继 / 对端的 HTTP 与 WebSocket 默认直连（`meshProxy=direct`，不读 `HTTP_PROXY`）；可在设置里改成走系统代理（仅公网目标；私网字面量与 `NO_PROXY` 仍直连；拨号 DoH 同策略，STUN 主机名解析不受影响）。上网类功能（LLM、搜索、升级、cloudflared、ACME）不受此项影响。见 [mesh 运维「出站代理」](../operations/mesh-operations.md)。

peer link 传输选择（自动，按序）：

1. **内网 / v6 / 公网直达**：目标 node 的 **peer 监听端口**（`VIBETERM_PEER_PORT`，默认 39001，绑定 `0.0.0.0` / `::`）只承载 **签名信令**（明文 WS）；数据面走 node↔node WebRTC DataChannel（DTLS 加密、ICE host 候选零跳）。中继不可达时这是唯一路径，地址来自 `peer_cache`。
2. **中继信令 + ICE**：peer 端口不可达时，信令经中继 `relay.rtc` 转发（K_meta 封装），ICE 走 STUN / v6 / TURN。
3. **中继流转发**：ICE 失败或任一端 `direct_capable=false`，经公共中继的 `relay` 流中转（`SecureChannel` 加密）。
   节点同时挂在全部已配置中继上，**这一跳按对端逐对选路**（选双方都在线、`rtt(本机,R)+rtt(对端,R)` 最小的一台），
   不一定是主中继；见 [公共中继角色 §9](./relay.md)。零中继的 node 跳过本步，只走 `peer_cache`。

网络路径诊断（设备页徽标）对浏览器↔目标 node 与 entry↔目标 node 各显示一个：`lan / v6 / v4-p2p / turn / relay`。
走中继的那条会标出**具体是哪台中继**：`/api/mesh/nodes` 与 `NODE_EVENT` 上的 `viaRelay`（当前链路所经中继的公开地址，
仅 `transport === 'relay'` 时有值）与 `relayPresence`（该对端当前在线的中继地址列表）。
`NODE_EVENT` 的 borsh schema 升到 v5：v4 加了 `viaRelay` / `relayPresence`，v5 再在尾部加可选 `paused`；旧壳按较短 schema 解码并忽略尾部字节。

### NAT 穿透策略（ICE 并行尝试，自动选优）

同内网 host 候选 → IPv6 → IPv4 STUN 打洞 → 境内 TURN → 中继流。UPnP/NAT-PMP 端口映射不进 v1。网络变化（`online`/`change` 事件或连续心跳失败）重跑 ICE，期间回到中转。

## §2 身份、鉴权与 node 注册

### 信任模型（一句话）

**用户身份 = 用户自持的密钥对；每台机器只存公钥；node 的身份由用户签发的证书证明；node 私钥只是链路身份；中继什么凭证都签不出来，也解不开密钥日志。** 因此任何一台机器上的数据都不足以冒充用户操作另一台机器，中继也不能决定「谁是 mesh 的成员」。

### 规范编码（所有签名对象共用）

> **线上标识在 2.0.0 已改名，混合版本期双发双读。** `x-vibeterm-*` 头与 `vibeterm_s_*` / `vibeterm_sh_*` cookie 是 2.0 起的正式名；发送方同时写出 tmex 时期的 `x-tmex-*` / `tmex_s_*` / `tmex_sh_*`，读取方新名优先、回退旧名，转发规则与帧白名单两种前缀都认。全网升到 ≥ 2.0 后删旧的一侧。定义处见 `packages/shared/src/http/mesh-headers.ts`，迁移全貌见 [改名迁移](../operations/rename-migration.md)。

> **`tmex/…` 域串是永久冻结的协议常量。** 产品在 2.0.0 由 tmex 改名 VibeTerm，但所有签名 / HKDF 域串（`tmex/delegation/v1`、`tmex/login/v1`、`tmex/enroll/v1`、`tmex/nodecert/v1`、`tmex/keylog/v1`、`tmex/peer/v1`、`tmex/uplink-auth/v1`、`tmex/relay-enroll/v1`、`tmex/redeem-pop/v1`、`tmex-sc/v1/`、`tmex-relay-wrap/v1`、`tmex-relay/`、`tmex-relay-pack/v1`、`tmex-totp`、`tmex-release-sig`）保持原值不变：它们已经进了持久化的 `user_key_log`、节点证书与已发布的签名文件，改一个字节就等于让全网历史记录验不过。`tmex/uplink-auth/v1` 的 Borsh 字段名 `hub_host` 同样冻结。线上标识（`x-vibeterm-*` 头、`vibeterm_s_*` / `vibeterm_sh_*` cookie、tmux 选项名）另有迁移方案，见 [改名迁移](../operations/rename-migration.md)。

- 签名对象一律用 **Borsh** 固定 schema 编码（复用 `packages/shared/src/ws-borsh` 的编解码器），字段顺序固定、字符串带长度前缀，不存在拼接歧义。每个对象第一个字段为 `domain: string`（如 `tmex/login/v1`），防跨用途重放。
- 密码：UTF-8，NFKC 归一化后再送 KDF。
- KDF：`hash-wasm` argon2id，`memorySize=65536`（KiB）、`iterations=3`、`parallelism=1`、`hashLength=32`、Argon2 v0x13，salt 随机 16 字节。输出即 `seed`。
- 密钥：Ed25519 私钥 = `seed`（32 字节）；X25519 密钥用 `@noble/curves` 独立生成；公钥一律 raw 32 字节；passkey 公钥存 COSE 原始字节。
- HKDF：HKDF-SHA-256，`salt` 与 `info` 在各处显式给出，输出 32 字节。
- 浏览器与 Bun 共用 `packages/shared/src/auth/` 实现，并以固定测试向量锁定（密码 → seed → 公钥 → 签名字节）。

### 用户密钥

- **根钥（password key）**：`sk_root = Ed25519(seed)`。私钥只在内存，不落盘，不发送。所有机器存 `users.root_public_key` 与 `root_epoch`。存公钥与存密码哈希一样可被离线爆破弱口令，argon2id 参数取高；与常规密码哈希方案等价，不更差。
- **passkey**：WebAuthn 凭证。RP ID 必须是域名（`localhost` 或 DNS 名），IP 地址 origin 不可用；每个 credential 绑定注册时的**精确 origin**（scheme+host+port）。注册仪式：entry 生成 registration options（challenge 随机 32 字节、`rpId` = 当前 host、`userHandle` = uid、要求 UV）→ `@simplewebauthn/browser` `startRegistration()` → entry 用 `@simplewebauthn/server` `verifyRegistrationResponse()`（`expectedOrigin` = 当前请求 origin，`expectedRPID` = host）→ 提取 `credentialId / publicKey(COSE) / counter / transports / backupEligible / backupState / deviceType` → 前端签 `add-passkey` 记录（payload = 上述提取结果 + `rp_id` + `origin`，由根钥签，或由**另一把已有 passkey** 对该条记录做专用 assertion）→ 广播。registration challenge 由 entry 落库、60 秒有效、原子消费。删除 passkey 同理签 `remove-passkey`。passkey 登录不需 TOTP。assertion 验证按 WebAuthn 完整流程（challenge、RP ID hash、origin、UP/UV、签名、credential 状态）；counter：记录值非零且新值不大于记录值时拒绝，记录值为零的 authenticator 不做 counter 判断。
- **浏览器临时钥（session key）**：登录时浏览器生成一把内存 Ed25519 `sk_sess`，由根钥或 passkey 签发**授权**：`delegation = {domain:'tmex/delegation/v1', uid, sess_pk, issued_at, exp = issued_at + 18h, method:'root'|'passkey', credential_id?}`；根钥直接签；passkey 路径：entry 先给出 authentication options（`challenge = sha256(borsh(delegation))`、`rpId`、`allowCredentials`、`userVerification:'required'`），浏览器 `startAuthentication({optionsJSON})`，得到的 assertion（`clientDataJSON / authenticatorData / signature`）整体作为 `delegation_sig`。之后对每台 node 的登录挑战都由 `sk_sess` 签，只需**一次**密码输入或一次 passkey 交互。**`sk_sess` 只用于登录与会话持有证明（每个 HTTP / WS 请求的 PoP 签名，见「会话持有证明（PoP）」），不能签任何 `user_key_log` 记录**；持久变更（加/删 passkey、TOTP、admit/revoke node、改密）一律要求根钥或 passkey 对该条记录做一次专用 assertion（UI 在这些操作时再要一次密码或 passkey）。`sk_sess` 的**私钥字节**在任何形态下都不出浏览器密钥库：环境支持 WebCrypto Ed25519 时它是一把不可导出的 `CryptoKey`，连同 `delegation` 存进 IndexedDB，在 18 小时 TTL 内跨 document 有效（见「会话钥的跨文档持久化（PWA 冷启动）」）；不支持时退回 `@noble` 原始私钥并只留内存、页面关闭即失。cookie 中的 `node-session` 让刷新页面不必重新登录。
- **密钥变更日志 `user_key_log`**：记录 = Borsh 编码的 `{domain:'tmex/keylog/v1', uid, seq: u64, prev_hash: [u8;32], root_epoch: u32, type, payload, signer:'root'|'passkey', credential_id?}`，`sig` 覆盖整条编码字节；`hash = sha256(记录字节 ‖ sig)`；数据库保存**原始 Borsh 字节与 sig**（`record_bytes`、`sig`），JSON 仅作只读投影。type 含 `add-passkey | remove-passkey | rotate-root | set-totp | clear-totp | admit-node | revoke-node | set-relays | meta-key | rename-node | readmit-node` 等。验签规则：记录外层 `root_epoch` = 应用它时的当前 epoch；`signer = root` 用当前 `root_public_key` 验，`signer = passkey` 用 `user_keys` 中该 credential 的公钥验 assertion（challenge = sha256(记录字节)）；`rotate-root` 由当前（即将成为旧）根钥签，payload 含新 `root_public_key`、新 `kdf_params`，应用后 `root_epoch += 1` 并切换验签钥，之后到达的记录必须带新 epoch。node 只接受 `seq = 本地 head + 1 && prev_hash = 本地 head hash` 的记录；遇到同一 `seq/prev_hash` 的两个不同后继即**硬失败**并在 UI 报「密钥日志分叉」，不由中继选胜者。中继只存 **K_log 密封后的日志块**（见 [公共中继角色](./relay.md)），不解、不验链；node 落后时向中继拉密封块或向任一 peer 拉取明文记录。
- **根轮换 = 新安全 epoch**：`rotate-root` 应用后，各 node 撤销该 uid 全部 `node_sessions`，删除全部 `user_keys`（passkey 需重新注册），清空 TOTP（需重新设置）。密码改密流程在 UI 中明确提示「将注销所有设备上的 passkey 与 TOTP」。
- **不依赖旧根钥的恢复（密码在失陷 entry 上泄露、攻击者抢先 `rotate-root` 时）**：在每台机器**本地**执行 `vibeterm mesh reset-root`（输入新密码 → 新根公钥、`root_epoch += 1`、清空 `user_keys` / TOTP / `node_sessions`、`user_key_log` 从一条本地生成的 `reset-root` 记录重新开始，并把本机证书重新自签 `admit-node`）；该命令只信任本机 root 权限（拥有机器 = 拥有该点，与威胁模型一致），不接受任何远程触发。恢复后各机器需重新 `relay join` 建立成员关系。这是灾难恢复路径，不是日常流程。
- **TOTP**：`k_totp = HKDF(seed, salt = "tmex-totp" ‖ root_epoch(u32 LE), info = uid)`；记录 `set-totp` 的 payload = `{alg:'A256GCM', nonce(12B 随机), ciphertext, tag(16B)}`，AAD = `borsh({uid, root_epoch, seq})`。密码登录时浏览器把 `k_totp` 与 6 位码随 `delegation` 一起送到**每台**目标 node，node 现场解密校验后丢弃 `k_totp`。**边界**：TOTP 防「密码被远程猜测 / 被旁观」这类不掌握任何 node 数据的攻击；对「已取得某台 node 数据 + 离线爆破出弱口令」的攻击者，同一 seed 同时给出根钥与 `k_totp`，TOTP 不构成独立第二因素——该场景的防线是口令强度与 argon2id 成本。需要独立第二因素时用 passkey。

### 表结构（node 与 standalone 同库同迁移链，standalone 下 mesh 表空无害）

```
users               id, username(unique), root_public_key, root_epoch, kdf_params_json, totp_record_seq(nullable),
                    key_log_head_seq, key_log_head_hash, created_at, updated_at
user_keys           id, user_id, credential_id(unique), public_key(COSE), rp_id, origin, counter, transports, name, log_seq, created_at
user_key_log        seq, user_id, prev_hash, hash, root_epoch, type, record_bytes, sig, payload_json(投影), created_at
node_sessions       sid(随机 32B), user_id, via_node_id, sess_public_key, delegation_method, credential_id(nullable),
                    issued_at, expires_at, hard_expires_at, renewed_at, revoked_at                              -- 本 node 签发的票
node_certs          node_id, user_id, admit_record_seq, certificate_bytes, cert_sig, authorization_bytes, authorization_sig,
                    revoked_log_seq(nullable)                                                                  -- 所有机器都存
nodes               id, user_id, name, status(enrolled|revoked), last_seen_at, version, direct_capable,
                    inventory_json, inventory_version, endpoints_json, created_at                          -- 明文清单（不含密钥）
enrollment_tokens   id, user_id, enroll_public_key, authorization_json, authorization_sig, expires_at, used_at, node_id(nullable)
node_identity       (单行) node_id, private_key(加密), x25519_private_key(加密), certificate_json, cert_sig,
                    uplink_kind('relay'|'none'，默认 'none'), name
peer_cache          node_id, name, endpoints_json, inventory_json, direct_capable, last_seen_at, list_version
mesh_relays         url PK, tenant_id, token_enc, priority, kicked, updated_at
mesh_secrets        PK(kind, epoch), kind CHECK in ('log','meta'), key_enc, created_at
```

节点公钥**只**来自 `node_certs`（用户签发链），`nodes` / `peer_cache` / `relay.list` 解开后的名册只承载名称、地址、状态等元数据。`nodes.name` 由 `rename-node` 投影。`uplink_kind` 非 `'relay'` 一律视为未挂载（`'none'`）。

### 令牌与信任矩阵

| 凭证 | 签发者 | 接受方 | 说明 |
|---|---|---|---|
| `delegation` | 根钥 / passkey | 任意 node（用 `users` / `user_keys` 验） | 授权一把浏览器临时钥，18 小时 |
| 登录签名 | 浏览器临时钥 | 目标 node（先验 `delegation` 再验签名） | 一次性，每台 node 一次 |
| `node-session` | node T | **仅 T，且仅在来自 `via` 所指 entry 的链路上** | 随机 32 字节 opaque `sid`，全部状态在 T 的 `node_sessions` 行（无签名，查库即验） |
| 节点证书 | enrollment 钥（由根钥授权） | 所有 node、中继（sidecar 建注册表） | 证明「这台机器及其公钥是用户承认的成员」 |
| node 链路身份 | node 私钥 | 中继、其他 node | 只证明「我是 node X」，不能换取任何用户级访问 |
| 中继租户令牌 | 中继在 enroll 时签发 | 该中继 | 链路准入缓存，丢了能凭根钥重新换发 |

`node-session` 绑定 `via`：从别的地方拿着票来，T 不认；entry 被吊销，票随之失效。entry 访问自身时 `via = self`，只在本地 Bun socket 上接受。

有效期 **18 小时滑动**：签发时 `expires_at = now + 18h`；T 每次验票通过后若距 `renewed_at` 超过 5 分钟，则把 `expires_at` 重置为 `now + 18h`（写库节流），并在响应头 `x-vibeterm-session-renewed: <expires_at>` 通知 entry 刷新 cookie `Max-Age`（WS 会话在每次 Borsh 入站消息上按同一节流规则续期，cookie 由下一次 REST 响应刷新）。18 小时内未使用即过期，需重新登录。另设**绝对上限** `hard_expires_at = issued_at + 7 天`，续期不能越过它——否则失陷 entry 只要每 18 小时用一次被留存的 `sid` 就能永久保持访问；7 天后必须重新登录（需要浏览器持有的根钥 / passkey，entry 没有）。

### 登录（对每台目标 node 独立进行，中继在线与否流程相同）

浏览器在 entry E 上，要访问目标 T（含 T = E）：

1. `POST /n/:T/api/auth/challenge {uid}` → T 生成 `challenge_id`、`nonce(32B)`，登记 `{challenge_id, nonce, uid, entry: 链路对端 node_id, exp: 60s}`，返回 `{challenge_id, nonce, nodePk: pk_T}`。浏览器校验 `pk_T` 与本地 `node_certs` 投影（来自 `/api/mesh/nodes`，entry 从自己的 `node_certs` 读）中 T 的公钥一致。
2. 浏览器构造 `login = {domain:'tmex/login/v1', challenge_id, nonce, target: T, target_pk: pk_T, uid, entry: E}`，`sig = Ed25519.sign(sk_sess, borsh(login))`；`POST /n/:T/api/auth/login {login, sig, delegation, delegation_sig, totp?:{code, k_totp}}`。
3. T 按顺序：按 `challenge_id` 取出登记并**原子消费**，登记已过期（60 s）即拒绝；核对 `login.entry` 与登记的链路对端一致、`target = self`、`target_pk = 自己的公钥`、`login.uid = delegation.uid`；验 `delegation`（`now < exp`；`method = root` 用当前 `root_public_key` 验签，`method = passkey` 用 `user_keys` 中该 credential 按 WebAuthn 完整流程验 assertion，`expectedOrigin` / `expectedRPID` 取该记录）；验 `sig`（`delegation.sess_pk`）；**是否校验 TOTP 由已验证的 `delegation.method` 决定**（`root` 且用户设了 TOTP → 解密校验；`passkey` → 不需要）→ 写入 `node_sessions{sid, via: E, sess_pk, delegation_method, credential_id}` → entry 以 `vibeterm_s_<T>` `Set-Cookie`（`Path=/; HttpOnly; SameSite=Lax; Max-Age=64800`；https 加 `Secure`）。
4. 签名把 `target_pk` 绑进消息：若任何人（含失陷中继）把 T 的公钥掉包做中间人，用户签的内容对真 T 无效。

登录页体验：输入一次密码（或一次 passkey）→ 生成 `delegation` → 前端对 `/api/mesh/nodes` 中当前可达的每个 node 并行执行 1–3；`sk_sess` 留在内存供后续新出现的 node 登录；页面刷新后靠 cookie 继续，cookie 过期或新 node 出现且 `sk_sess` 已失时提示「登录此节点」。失败限速：每个 node 对同一 `uid` 或 ip 每分钟 10 次，超出 429。

登出：`POST /n/:T/api/auth/logout` 撤销 T 上该 uid 的全部 `node_sessions`；「全部登出」= 前端对所有 node fan-out。

### 会话钥的跨文档持久化（PWA 冷启动）

**问题**：`sk_sess` 原本纯内存。iOS 上以 PWA 打开时每次冷启动都是一个新 document——entry 的 HttpOnly cookie 还在，会话钥却没了，于是每台远端 node 都退回「登录该节点」，逼用户逐台重输密码。

**做法**：浏览器支持 WebCrypto 的 Ed25519（`crypto.subtle.generateKey({name:'Ed25519'}, false, ['sign','verify'])` 能成功，Safari 17+ / Chrome 137+ / Firefox 130+）时，`sk_sess` 直接生成为**不可导出**（`extractable:false`）的 `CryptoKey`，登录签名走 `crypto.subtle.sign('Ed25519', …)`；输出仍是标准 64 字节 Ed25519 签名，**node 侧验签一个字都不用改**。会话记录 `{info, privateKey(CryptoKey), sess_pk, delegation, delegation_sig}` 存进 IndexedDB（库 `vibeterm-auth`，单表单记录）——structured clone 保留 non-extractable，私钥字节从头到尾没进过 JS。不支持 Ed25519 的环境回退到 `@noble` 的原始私钥并**不持久化**，行为与改造前完全一致。

**不写盘的东西**：`k_totp` 与一次性 TOTP 码永远只在内存，因此开了 TOTP 的密码会话整条记录都不落盘——冷启动后仍旧回登录页重新登录并输码。

**清理**：记录的有效期就是 `delegation.exp`（18 小时），恢复时校验一次，过期即删；登出、改密（`rotate-root` 会撤销所有会话）、entry 公钥核对失败等任何调用 `clearSessionKey()` 的路径都同步删掉这条记录。IndexedDB 不可用（隐私模式、配额、被其它 tab 阻塞）时所有操作静默降级成纯内存，不向 UI 抛错。

**前端时序**：恢复是异步的，所有「要不要退回登录页」的判定都必须先等它落定——`ensureNodeLogin()` 内部先 `await` 一次恢复再决定 `NO_SESSION_KEY`，门闸在此期间停在 `pending`。设备页的「在线未登录」分组因此也走静默门闸：期间只显示一行「登录中…」，确实登不上才退回「登录此节点」按钮（凭证类失败再补一行原因，网络类失败不补）。

**安全边界**：持久化的是一把不可导出私钥，能力上限就是「在本 origin 上签 login」，且受 18 小时 delegation TTL 约束。

- 本 origin 的 XSS：能在页面存活期间用它签 login——这与现有 HttpOnly `vibeterm_s_*` cookie 属于同一暴露等级（XSS 本来就能带着 cookie 直接调 API），没有新增攻击面；它依然签不了任何 `user_key_log` 记录（那要根钥或 passkey 的专用 assertion）。
- 设备失窃：攻击者拿到的是同一把 18 小时后自动失效的钥，与已签发的 `node-session` 上限一致。
- node 侧验证完全不变：登录签名仍绑定 `target_pk` 与一次性 challenge，`node-session` 仍绑定 `via`，被偷的会话在别处依旧无法重放。

### 会话持有证明（PoP）

**目标**：只偷到 sid（浏览器 cookie `vibeterm_s_<nodeId>`、CLI `session.json` 里的 sid）而没有会话私钥时，会话不可用。复用登录时的 `sk_sess`，公钥就是 `node_sessions.sess_public_key`，不引入新密钥。访问令牌（`vtk_…`）与分享 cookie 不在范围内。

**开启**：登录体带 `pop: true`（客户端能在会话全程持有私钥时才发）→ 该行 `pop_required = 1`（迁移 `0064_session_pop`）。经入口登录时，只有入口在流 OPEN 上带了能力标记 `popForwarding: true`（新版入口的每条 HTTP / ws / exec 流都带）才这样签；旧入口转不了导航票据、ws 证明与代发担保，经它登录的会话按普通会话签发，避免被锁在外面。未声明的会话行为与以前完全一致，旧客户端不受影响。

**证明格式**：`x-vibeterm-pop: v1.<tsMs>.<nonce16>.<sig>`，签名覆盖 `vibeterm/pop/v1`、方法、目标路径、去掉 `pop` 参数的原始查询串、时间戳、nonce（`packages/shared/src/auth/session-pop.ts`）。目标路径是目标节点实际分发的路径：浏览器侧的 `/n/<nodeId>` / `/n/self` 前缀不参与签名。时间窗 ±60 s。

**服务端判定**（`apps/gateway/src/auth/session-pop.ts`，本机 HTTP 中间件、令牌守卫的会话分支、`/ws`、`/mesh/ws`、exec WS 与 mesh 入站流共用一个判定）：

| 请求 | 要求 |
| --- | --- |
| 非 GET / HEAD / OPTIONS | PoP 头有效；nonce 按 sid 在 120 s 内只认一次（进程内 LRU，上限 50 000 条） |
| GET / HEAD | PoP 头有效（nonce 不记，入口的幂等重试能通过）或导航票据有效 |
| WebSocket 升级 | `?pop=`（浏览器）或 PoP 头（CLI），目标为 `GET` + 升级路径 + 去掉 `pop` 的查询串；只在升级时证明，之后的周期复验只查 sid |

失败统一 401 JSON：缺证明 `{ code: 'POP_REQUIRED' }`，证明无效 / 过期 / 重放 `{ code: 'POP_INVALID' }`；WS 以 4401 关闭，reason 为同名码。两者都不是登出：会话仍有效，客户端应重新签名。本页面没有该会话绑定的私钥时（如 iOS 主屏应用继承了 Safari 的 cookie，或 IndexedDB 被系统清理而 cookie 仍在），浏览器端 `ApiClient` 把转发到 `/n/<id>/` 的 POP 拒绝归一为 `NODE_LOGIN_REQUIRED`，由节点会话自愈静默重登一次；入口自身则按全局 401 回登录页。登录 / challenge 等公开面、分享公开面、`/api/mesh-internal/*`、令牌请求与 standalone 开放模式不要求证明；公开面上证明失败按匿名处理。

**导航票据**：`<img>`、`<video>`、下载链接、`window.open` 带不了请求头，改用票据。`POST /api/auth/nav`（需会话 + PoP 头）签发绑定 sid、10 分钟有效的票据：`b64url(exp_ms 8 字节大端 || HMAC-SHA256(navKey, sid || exp_ms))`；`navKey` 是每节点 32 字节随机数，首次使用时生成，存 `gateway_kv.session_nav_key`。本机响应 `Set-Cookie: vibeterm_n_self=…; HttpOnly; Path=/; SameSite=Lax; Max-Age=600`（https 加 `Secure`）；登出连同会话 cookie 一起清除。

**经入口 A 访问节点 B**：

- B 不读 cookie：B 的响应带内部头 `x-vibeterm-set-nav: <ticket>;<maxAgeSec>`，A 像 `x-vibeterm-set-session` 一样换成 `Set-Cookie: vibeterm_n_<B>` 并去掉该头；之后 A 把 `vibeterm_n_<B>` cookie 填进流请求头 `x-vibeterm-nav`。浏览器自带的 `x-vibeterm-nav` / `x-vibeterm-set-nav` 一律丢弃。
- `x-vibeterm-pop` 原样转发，A 不验（没有 B 会话的公钥），B 在流入口 `authorizeHttpStream` / `verifyStreamAuth` 处、分发之前按 `rest` 路径验证。B 的 POP 401 原样透传给浏览器，不改写成 `NODE_LOGIN_REQUIRED`，也不清 cookie。
- WS：A 把 `?pop=`（或 CLI 的头）与去掉 `pop` 的查询串放进 ws 流 OPEN（`pop` / `popQuery`），B 验签。入口切链路重开流时沿用这份证明：B 只对同一 sid + 证明 + 升级查询串（含 `cid`）认它，且只在原流仍挂着时多容一条替身流、或原流断开后 10 分钟内（`WsPopResume`）；换 `cid` 或再开并发连接都要新证明。exec 流同样带 `pop` / `popQuery`。
- 服务端代发（升级、卸载、窗格授权等 `forwardAuthorizedHttp`）签不了浏览器的证明：A 只在本次请求的本机会话凭 **PoP 签名头**（导航票据不算）验过时，在流 OPEN 上标 `popEntry` 并带上那条会话的公钥 `popEntryPk`；B 只在自己的会话同样 `pop_required` 且 `sess_public_key` 与之相同（同一次登录、同一把 `sk_sess`）时放行，否则照常要求证明。这些字段只由入口写入，浏览器碰不到；B 的会话又绑定了入口 `via`，其它节点无法冒用。远程升级的后台任务沿用发起请求那次验过的公钥（任务内的每一跳都带担保，任务结束即失效）；任务中目标回 401 立即终止，错误串为 `auth: <code>`。
- 担保要求入口与目标绑同一把钥，因此客户端尽量让两者一致：CLI 的部分登录（`login --node`、非全量登录命令）在入口会话仍有效时沿用入口那把钥，全量 `vibeterm login` 才轮换；浏览器在代发操作收到 POP 401 时，把入口与目标中绑着旧钥的一方用当前会话钥重新登录后重试一次。

**浏览器**：私钥是不可导出的 WebCrypto `CryptoKey`，存 IndexedDB 库 `vibeterm-auth-pop`（私钥 + 每节点 7 天硬过期），与 18 小时的 delegation 记录分开——delegation 过期只影响登录新节点，已签发的会话在硬过期前都能继续签名。只有私钥能持久化时才发 `pop: true`（`@noble` 内存回退不发）。每个 API 请求签一次（重试重签），WS 在打开前把证明写进 `pop` 查询参数；每 4 分钟（及登录、启动、标签页隐藏超过 4 分钟后回到前台）为每个 PoP 节点刷新导航票据，404 视为节点不支持并停止。登出或已无任何节点会话时删除私钥。

**CLI**：`session.json`（0600）同时保存 `sessSk` / `sessPk`，HTTP 请求带 PoP 头，WS / exec 升级带 PoP 头；会话文件因此等同于完整凭证。

### node 注册（enrollment）与节点证书

1. 在任意 entry 的 Nodes 页：此操作要求根钥或 passkey（UI 当场要密码 / passkey）。浏览器生成一次性 **enrollment 密钥对** `(enroll_sk, enroll_pk)`，签 `authorization = {domain:'tmex/enroll/v1', uid, enroll_pk, exp: +10min, root_epoch}`（根钥签，或 passkey 专用 assertion），经 `POST /api/mesh/relay/enrollments` 扇出到已配置的每台中继（中继侧 `relay_enrollments`，单次）；页面把 `{enroll_pk, authorization}` 记为 **pending**（内存 + `sessionStorage`）。展示给用户的 join 串是 `r3.` 格式（含 enroll_sk、根公钥、日志头、K_log 与各中继凭据），见 [公共中继角色 §5](./relay.md)。**`enroll_sk` 不经过中继。**
2. 设备执行 `vibeterm relay join --token <r3. 串> [--name]`（或 `vibeterm relay join <url> --tenant <id> --password`）：join 只接受系统信任链验证通过的 HTTPS（非回环）。生成 Ed25519 与 X25519 密钥对，构造 `certificate = {domain:'tmex/nodecert/v1', uid, node_id(随机 16B), ed_pk, x25519_pk, enroll_pk, issued_at}`，`cert_sig = sign(enroll_sk, borsh(certificate))`；向中继 redeem enrollment → 中继核对 `enroll_pk` 与 `authorization` 一致、验 `cert_sig`、`authorization` 未过期未使用。node **以 join 材料里的 `root_public_key` 为准**，下载密封密钥日志、解开并验证整条链（历史 `rotate-root` 由上一根钥签，链从首条记录起顺序验证到头；首条记录的签名钥必须能通过链到达钉住的根公钥），校验通过才落库；然后立即用自身链路身份连 uplink。
3. **admit**：中继 redeem 后把 `{certificate, cert_sig}` 推给发起 enrollment 的 entry；页面**只在** `certificate.enroll_pk` 等于本地 pending 的 `enroll_pk`、`cert_sig` 用该 `enroll_pk` 验证通过、且 `authorization` 未过期时，才签一条 `admit-node {authorization, authorization_sig, certificate, cert_sig}` 记录（根钥或 passkey 专用 assertion，同 enroll 时那次交互后的 5 分钟内免二次输入）写入 `user_key_log`，并清除 pending。不匹配的推送一律忽略并告警「收到未知节点证书」。页面已关时 Nodes 页显示「待确认」，需再次密码 / passkey。其他 node **只接受有 `admit-node` 记录且未被 `revoke-node` 的节点证书**，验证时用根钥验记录签名、用 `authorization.enroll_pk` 验 `cert_sig`；中继名册里任何未经承认的节点一律忽略。
4. 证书链（全部内嵌在 `admit-node` 记录里，其他 node 可独立验证）：`root_public_key`（join 材料 / 已钉住）→ `authorization`（根签 `enroll_pk`）→ `certificate`（`enroll_sk` 签节点公钥）→ `admit-node`（根钥 / passkey 签，覆盖前两者）。中继全程只搬运 sidecar 建注册表，无法伪造任何一环；中继失陷时能做的只是拒绝服务。
5. 重装换钥 = 重新 enroll + `revoke-node` 旧证书。

### 密码加入

新节点可以用 **中继地址 + 租户编号 + mesh 账户密码** 加入，不必再输入 `r3.` 加入码。中继只存公开的 KDF 参数与一块自己解不开的 `sealed_pack`；流程见 [公共中继角色 §5b](./relay.md)。

CLI：`vibeterm relay join <https-url> --tenant <id> --password [<p>]`（与 `--token` 互斥；无值时隐藏输入；尊重 `VIBETERM_PASSWORD`）。本机 setup：接入向导的 join-relay 路径。

### 链路身份与握手

- uplink 认证：node 连 `wss://<relay>/relay/uplink`，中继在 `ctl` 流发 32 字节 nonce，node 回 `tmex/uplink-auth/v1` 签名（Borsh 字段 `hub_host` 绑中继公开地址的 host），中继用 `relay_nodes` 中的 `ed_pk` 验签；`revoked` / 被踢直接断开。
- peer link 握手（双向，DataChannel 与 relay 共用）：
  1. 双方交换 `hello = {node_id, nonce(32B), eph_x25519_pk?, dtls_fingerprint?}`。DataChannel 路径：本端指纹在 `setLocalDescription()` 之后从 `localDescription().sdp` 的 `a=fingerprint` 行解析（`{algorithm, value}`，规范化为小写算法名 + 大写十六进制），对端指纹取 `remoteFingerprint()`（返回 `{value, algorithm}`）；relay 路径不带指纹但带 `eph_x25519_pk`。
  2. 收到 hello 后、**产生本端签名之前**：拒绝对端 `node_id` 等于本机；拨号方再核对该 id 与预期 peer 一致（不符即 `protocol` 失败）。transcript 字节格式不变。`transcript = borsh({domain:'tmex/peer/v1', path:'dc'|'relay', hello_lo, hello_hi})`，其中 `hello_lo / hello_hi` 按 `node_id` 字典序排列——两端得到**完全相同的字节**；各自对 transcript 签名，对方用 `node_certs` 中的 `ed_pk` 验签；DataChannel 路径再核对对方 hello 里的指纹与实际 `remoteFingerprint()` 一致，不一致则握手失败。`PeerLiveRegistry` 也不会把 peer=self 的链路装成 live。
  3. 密钥（仅 relay 路径）：`ss = X25519(eph_sk_self, eph_pk_peer)`，`k = HKDF-SHA-256(ss, salt = sha256(transcript), info = "tmex-sc/v1/" ‖ sender_node_id ‖ "->" ‖ receiver_node_id)`，两个方向各派生一把；AES-256-GCM，tag 16 字节，nonce = 32 位方向常量 ‖ 64 位计数器（LE），计数器接近上限即重新握手；每次握手全新密钥，重连不复用。DataChannel 路径在 DTLS 之上不再重复加密，也不做 ECDH，只做上述身份与指纹绑定。
- 证书不在 `node_certs` 或已 `revoke-node` 的一律拒绝。

### 首个用户与节点管理

- 任意 node（含未挂中继的成员）执行 `vibeterm user add <username>`：本机提示输入密码 → 派生根钥 → 写 `users`、生成本机 enrollment 授权与节点证书并自签 `admit-node`（第一台机器无需 join）。`user passwd` 生成 `rotate-root` 记录（旧钥签）；`user totp` 生成 `set-totp` 记录。
- 节点管理（列表、改名、enrollment）以本机 node 为入口，鉴权即普通 `node-session`。撤销不走独立管理 API：前端签出 `revoke-node` 记录后走 `POST /api/auth/keylog?hub=sync`（查询名 `hub` 是冻结别名；成功响应仍带 `hubAck: true` = 本地已应用，中继扇出看 `relayAck`）。未挂中继时管理动作仍可改本机日志，peer 在直连存活期间会追赶。

### 撤销

`revoke-node` 记录到达后各 node 删除 `peer_cache`、断开其 peer link、撤销 `via` 为该 node 的 `node_sessions`；中继同步成员 `status=revoked` 并断开该 uplink。`remove-passkey` 到达后撤销 `node_sessions.credential_id` 等于该 credential 的全部会话；`rotate-root` 见「根轮换 = 新安全 epoch」。

## §3 链路多路复用、载体抽象与转发边界

### 帧格式（uplink、peer link、relay 共用）

`[streamId u32][op u8][flags u8][len u32][payload]`，op ∈ `OPEN=1 / DATA=2 / END=3 / RST=4 / WINDOW=5`。stream 0 固定 `ctl`；链路发起方奇数 id，接收方偶数 id。每流初始窗口 1 MiB，接收方消费后回 `WINDOW{delta}`；单帧上限 1 MiB；单条链路未确认缓冲上限 32 MiB，超出即断开重连。发送侧按整片发（要么整条消息，要么满 256 KiB），不会因为窗口只剩零头就把一条消息切碎——接收方按 DATA 边界还原消息。peer 监听口的 WebSocket 层把单帧硬顶设在 mux 上限之上（约 2 MiB），握手完成前另按源 IP / 全局限制并发未认证套接字。编解码器位于 `packages/shared/src/link/`；`LinkSession` 接口 `openStream / onStream / close`，实现：`WebSocketLink`（uplink、peer 信令）、`DataChannelLink`（peer 数据面）、`SecureChannelLink`（中继流：以 §2 握手派生的每连接方向密钥 AES-256-GCM 逐帧加密，AAD = 帧头，nonce = 32 位方向常量 ‖ 64 位计数器，计数器溢出前重新握手）、`InMemoryLink`（测试与同进程双端）。

流的关闭语义：`END` 只关闭**发送方向**（half-close），每个方向各自 `END`；`http` 流请求体 `END` 后仍等待响应，响应 `END` 后流结束；`RST` 立即终止双向并传播为对端 `Request.signal` abort / 响应流 cancel；目标提前响应（未读完请求体）时目标发响应后对请求方向发 `RST`，entry 停止转发请求体。

### 流类型

- `http`：OPEN 载荷 `{method, path, query, headers, origin, auth}`。entry 侧：剥掉 `/n/:nodeId` 前缀，保留编码后的 path 与 query；**过滤 `cookie / authorization / host / connection / upgrade / proxy-* / x-forwarded-*`**；`auth` 为从 cookie `vibeterm_s_<T>` 取出的 `node-session`。目标侧：验 `auth`（签名、过期、`via` 与链路对端一致）→ 构造 `Request`（body `ReadableStream`，`signal` 绑定 RST）→ `GatewayRuntime.dispatchHttp(Request, {uid, sid})`（与 Bun `Server` 无关的入口，`handleRequest` 保留处理 upgrade；`sid` 即验过的 `auth`，`/api/mesh/connection`、`/api/rtc/authorize` 靠它在会话注册表里定位这条浏览器连接，丢了这两个端点只会回 401）。响应首个 DATA 帧带 `flags.head`，内容 `{status, headers}`。`/api/auth/challenge|login` 无需 `auth`。
- `ws`：OPEN 载荷 `{auth}`；DATA 为原样 Borsh 帧。目标侧验 `auth` 后把流包装为 **carrier** 挂到新建的 `GatewaySession`。
  - 关闭码契约：只有**会话复验真的失败**（`expired / via_mismatch / revoked / unknown`，以及分享结束）才用终止性关闭码 RST——reason 编码为 `vibeterm-close:<code>:<reason>`（`4401 NODE_LOGIN_REQUIRED:<真实原因>` / `4410 SHARE_ENDED`），entry 解出终止码后直接把它透给浏览器，不再 failover。链路侧拆流（对端收流 `end`、`peer-rst`、`ws-read-failed`、`invalid-ws-frame`、`duplicate-connection`）一律用非终止码（1006）+ 真实 reason，entry 据此续流 / 换链路。把链路抖动报成 4401 会让浏览器判定该节点需要重新登录，登录后再断，表现为节点长期停在「连接中」。
  - 关闭码契约的兼容性：这是**目标节点侧**的修复。新版入口对着 2.0.7 的目标，收到的仍是旧行为下那种「什么原因都报 4401」的终止码，只有目标升级后才恢复正常续流；反向（旧入口 + 新目标）是兼容的——旧入口照样只解 `vibeterm-close:<code>` 的前半段，非终止码走它原本的 failover 路径。所以这条修复要按「目标节点必须升级」来发布。
  - 复验节奏：常规会话挂上后第一帧必校验，之后按 `WS_SESSION_VERIFY_MS`（5 分钟，与本地浏览器 socket 的 `touchSocket` 同节奏）复验，但窗口**不越过会话自身的过期时刻**（`sessionVerifyDeadline` 取 `min(窗口, expiresAt, hardExpiresAt)`），TTL / 硬过期不会被节流拖软；时钟往回跳立刻复验。分享凭证按 `SHARE_WS_VERIFY_MS`（1 分钟）。直连（DataChannel）入站帧的 `verifyBoundSession` 用同一个窗口，`session.closed` 的判定不节流。
  - 撤销的即时性不依赖复验窗口：登出（`AuthRoutes.onLogout`）与 key log 的会话效果（改密、删通行密钥、按入口撤销）都汇到 `MeshHttpRuntime.applyKeyLogEffects` → `onSessionsRevoked`。key log 的效果由 `bindKeyLogProjection` 的 `onKeyLogEffects` 从 `UserKeyService.onApplied` 这个**唯一收敛点**升上去——本地追加、中继同步、peer 追赶全走这里，否则别的节点上做的改密同步过来不会断连接。收到通知后**强制复验一次**再决定拆不拆：一次 `remove-passkey` 只吊销该凭证签发的会话，无关会话不能被连坐。
- `relay`（仅 uplink）：OPEN 载荷 `{to: nodeId}`；中继校验发起 node 与目标 node 同租户且均 admitted 后向目标 uplink 开对应流并双向拷贝。其上运行 `SecureChannelLink`，内层再复用 `http / ws / ctl`。中继看不到内层任何字段。
- `ctl`（stream 0）JSON `{t, ...}`：
  - 中继 uplink（`relay/v1`）：`auth.* | ping | pong | relay.list | relay.keylog.* | relay.rtc | relay.quota | relay.status`。心跳 15 s，3 次无 pong 判离线。名册与状态块用 K_meta 封装；密钥日志块用 K_log 封装。节点解开后写 `peer_cache`（仅元数据），落后时拉密封日志逐条验签应用（含 `admit-node` → `node_certs`）。
  - peer link：`ping | pong | node.status | key.log | rtc.signal`（对端直接交换地址、清单与密钥日志，中继不可达时保持新鲜；peer link 存活期间地址变化即刻互相更新）。
  - `rtc.signal` 载荷 `{rtcSession, from:'browser'|'node', to: nodeId, sdp?|candidate?}`；entry 转发时校验 `rtcSession` 登记的 `(浏览器会话, 目标 nodeId)`，`from:'node'` 的信令只接受来自登记目标 node 的链路。经中继时同一内容走 `relay.rtc`（K_meta 封装，中继看不见 SDP）。

### 自适应预算（转发与拨号）

跨区链路上 300–800 ms 的 RTT 会把「按局域网拍脑袋定的固定超时」全部打穿：socket 还没握完手，外层的竞速已经判失败并回落中继。2.2.0 起三级预算改为按观测 RTT 放大，公式集中在 `packages/shared/src/net/adaptive-deadline.ts`：`adaptiveDeadlineMs({rttMs, factor, minMs, maxMs}) = clamp(rtt × factor, min, max)`。

`nestedDialBudgetsMs(rtt)` 保证**嵌套不变式 connect < direct < forward**（socket 拨号 ⊂ 直连竞速 ⊂ 转发取链）：

| 观测 RTT | connect（单个 socket） | DC 独跑 `foregroundDcMs` | direct（前台竞速） | forward（取链路总期限） |
|---|---|---|---|---|
| 50 ms（LAN 样本） | 3000 ms | 1000 ms | 4000 ms | 5000 ms |
| 无样本 / 800 ms | 4800 ms | 2400 ms | 5300 ms | 6900 ms |
| 2000 ms | 11 500 ms | 4000 ms | 12 000 ms | 16 000 ms |

因子分别是 6× / 3× / 5× / （direct + 2×RTT 中继握手），DC 独跑还须比 direct 早 ≥ 500 ms；各档独立 clamp 后再抬外层或压内层，使任意 RTT 都满足不变式。有 LAN 样本时与改动前的 3/4/5 s 常量一致；**无有效样本一律按 800 ms 代理，不要退回 LAN 下限**。`FOREGROUND_DC_BUDGET_MS = nestedDialBudgetsMs(undefined).foregroundDcMs`（无样本即 2400 ms）。

RTT 取值顺序（网关侧 `lookupPeerRttMs`）：指定 peer 时用该 live 链路的 RTT → 否则取**全部 live 链路样本的中位数**（不取最大值，
避免一条慢链路把所有预算顶到上限）→ uplink pong / 连接池最近候选 → 缺省 800 ms（`DEFAULT_DIAL_RTT_MS`，偏保守的跨区代理值，不是 LAN）。
单条链路的 `rttMs` 是 ctl ping/pong 的 EWMA（α = 0.3，超过当前值 3 倍的尖峰忽略一次）：ping 带发送时刻、对端原样回显、由发送端计算，
因此**不含本端发送队列的排队时间**。它只用来放大拨号/转发预算与显示，不参与链路选择。

同一套自适应还接到：

- `readHttpHead` 的响应头等待 = 当前 forward 预算；超时 `stream.reset('head-timeout')`。
- `forwardAuthorizedHttp` 的总期限 `clamp(8×RTT, 10 s, 30 s)`：每次尝试用 `armAttemptDeadline` 单独武装一个 `AbortController`（`min(剩余总期限, 单次预算)`），到点就 abort 掉取链路与开流，不会出现「单次尝试无限等，总期限形同虚设」。
- failover 重开流后等 HELLO：首次 `clamp(4×RTT, 2 s, 8 s)`（无样本 3.2 s），后续 `clamp(2×RTT, 500 ms, 4 s)`（无样本 1.6 s）。TTL `clamp(4×forwardMs, 10 s, 45 s)`（无样本约 27.6 s）。
- STUN 探针：DNS ≤ 1.5 s、Binding 至少 1 s、合计 ≤ 3.5 s。
- 浏览器侧 `ApiClient`：调用方没给 `signal` 时挂 `AbortSignal.timeout`，期限 `clamp(8×EWMA, 8 s, 45 s)`，转发路径（`/n/<id>/`）再 ×1.5；EWMA 按每次请求的实测耗时更新（α = 0.2）。该 signal 会连响应体一起中止，所以 NDJSON 事件流、文件上传 / 下载这类长流必须显式传 `timeout: false` 或自己的 `signal`。会话探测 `clamp(8×EWMA, 8 s, 30 s)`，WS 待发有序输入 TTL `clamp(4×重连预算, 10 s, 45 s)`（缺省预算 30 s ⇒ 45 s）——重连窗口内不丢用户按键。

端点退避也按失败性质分软 / 硬两档（软失败封顶 5 min），见 [节点直连](./peer-direct-connect.md)。

### 响应头策略（entry 转发 `/n/:id/*` 响应）

目标 node 的响应体在 **entry origin** 下呈现，失陷 node 可返回 HTML/SVG 造成同源 XSS。entry 对所有 `/n/:id/*` 响应采用**响应头 allowlist**（只透传 `content-type / content-length / content-range / accept-ranges / cache-control / etag / last-modified / content-disposition / x-vibeterm-*`，其余一律丢弃），类型、处置与 CSP 交给与本机文件响应共用的 `applySafeFileHeaders`（`apps/gateway/src/files/safe-file-headers.ts`，规则见 [浏览器文件传输 · 文件字节响应头](./file-transfer.md#文件字节响应头)）。内联与否按 entry 收到的浏览器请求判定，与目标版本无关。

### 直连授权（浏览器 ↔ 目标 node 的 `sess` 通道）

浏览器创建 `RTCPeerConnection`、`createOffer()` + `setLocalDescription()` 后从 `localDescription.sdp` 解析自己的 DTLS 指纹 `fp_browser`，`POST /n/:T/api/rtc/authorize {rtcSession, fp_browser}`（带 `node-session`，经 entry 的认证链路送达 T）。T 是 answerer：`node-datachannel@0.33.1` 在没有 DataChannel 的 PC 上拿不到本地描述，所以先在同一条 PC 上开探测通道 `vt-fp-probe` 读出证书指纹，再 rollback 回 `stable`，然后生成 32 字节随机 `nonce`。还没收到 offer 的登记 30 s 过期；开始 accept 后才是 2 分钟。返回 `{nonce, fp_node}`。浏览器核对远端 SDP 的 `a=fingerprint` 等于 `fp_node`，否则放弃直连。`sess` 首帧发 `{nonce}`，T 核对 `remoteFingerprint()` 等于登记的 `fp_browser` 后挂载载体；`bulk:*` 复用同一 PeerConnection，不再鉴权。暂时失败回 503 `DIRECT_BUSY`（带 `retryAfterMs`），只有直连关掉或原生栈缺失才回 `DIRECT_UNAVAILABLE`。名额、停放和错误码见 [节点直连](./peer-direct-connect.md)。该绑定挡住**失陷中继**改写信令做 DTLS 中间人；它**不**挡失陷 entry（authorize 请求、响应与信令都经 entry），这属于「正在使用的 entry」这一已接受的信任点（§5 安全边界）。

### 载体抽象（node 侧唯一的结构性改动）

拆 `GatewaySession`（会话身份与状态，替代所有以 socket 为键的 Map）与 `Carrier` 接口（`send(bytes): 'sent'|'backpressure'|'closed'`、可选 `sendPriority(bytes)`、`bufferedAmount()`、`onDrain(cb)`、`close(code, reason)`、`terminate()`）；实现 `BunSocketCarrier`（现状）、`LinkStreamCarrier`（`ws` 流）、`DataChannelCarrier`。一个会话持有 `primary` 与可选 `direct` 载体，任一时刻只有一条活跃；`websocket-send-guard` 改为面向 `Carrier`。

`LinkStreamCarrier` 的在途上限（`LINK_STREAM_BACKPRESSURE_BYTES`）算的是「载体队列 + mux 未回信用字节」，默认 256 KiB，由 `VIBETERM_LINK_STREAM_INFLIGHT_BYTES` 调整（最低 32 KiB），跌回一半才 `onDrain`；PONG / `DEVICE_LATENCY` 走 `sendPriority()` 的有界优先队列 + mux 优先写链与每流 16 KiB 预留信用。口径与理由见 [延迟徽标](./ws-latency-badge.md#转发会话的优先通道与在途上限)。

### 载体切换屏障

1. 直连 `sess` 通道鉴权通过后，node 向浏览器在**当前活跃载体**发送 Borsh 新 kind `CARRIER_SWITCH{epoch, to:'direct'}`，之后 node 的所有出站帧改走直连。
2. 浏览器收到前把直连上到达的帧缓冲；收到后先排空缓冲，再把直连设为活跃接收源，并向 node 在**旧载体**发送 `CARRIER_SWITCH_ACK{epoch}`，之后浏览器出站帧改走直连；node 收到 ACK 前把直连上到达的入站帧缓冲。
3. 直连断开：node 立即切回 primary 并发送 `CARRIER_SWITCH{epoch+1, to:'primary'}`；node→浏览器方向未送达帧由 canonical 订阅的游标续传补齐（1.1.23 前是 `LIVE_RESUME` / `TERM_HISTORY`，两个 kind 已删）——浏览器收到切回通知时对已订阅 pane 触发一次 resume。浏览器→node 方向在断开瞬间已写入直连但未送达的帧**可能丢失**（与现状 WS 断线重连语义相同），不引入会话级 ACK；浏览器在切回时提示「直连已断开，最近输入可能未送达」。
4. primary 断开则会话整体结束，直连随之关闭。

### entry 侧路由

- `/api/auth/*`、`/api/mesh/*`、`/mesh/ws` **先于** gateway 路由；本机含 relay 角色再加 `/api/relay/*`、`/relay/uplink`。
- `/n/self/*` 或旧路由 → 本地 gateway（`auth` 为 `vibeterm_s_self`，`via = self`）；`/n/:id/api/*`、`/n/:id/ws` → `PeerManager.getLink(id, opts?)`（已有 peer link → 复用；否则按 §1 顺序建链，失败回中继流；全部失败 503 `NODE_UNREACHABLE`）→ 开流。`opts.purpose` 默认 `'user'`；升级 / 卸载 / `/n/:id/api/system/*` 走 `'management'`。目标返回 401 时 entry 原样透传并附 `{code:'NODE_LOGIN_REQUIRED', nodeId}`。浏览器 `/n/:id/ws` 鉴权失败在 Upgrade 101 **之前**关 4401；101 之后 `getLink` 失败关 **1011**（`node-unreachable` / `forward-link-timeout`），前端不得当成登录失效（见 [已知问题](../known-issues.md) KI-12）。
- `/api/mesh/nodes`：合并 `node_certs`（公钥）、`peer_cache`（元数据）与实时链路状态：`id, name, publicKey, online, reach, version, direct_capable, inventory, loggedIn`；未 admit 的节点不出现。每行（含 self）另带可选 `ports?: MeshPortReach[]`（入站口可达性，见 [节点直连](./peer-direct-connect.md)）；paused 行每次都带 `paused: true`（self 缺省 / false）。`POST /api/mesh/nodes/:id/pause|resume`（`requireSession`，幂等；self → 400 `CANNOT_PAUSE_SELF`；未知/已吊销 → 404 `NODE_NOT_FOUND`）只改 **entry 本机** SQLite `node_local_prefs`，不进 `peer_cache` / 密钥日志。`POST /api/mesh/nodes/:id/ports/probe` 立刻重探并回 `{ ports }`。
- **paused 是 entry 本机可见性例外**：成员仍出现在 `GET /api/mesh/nodes` 与节点管理表，侧栏设备 / 文件分节、设备页分组、传输下拉等聚合面过滤；后台拨号、通知汇聚、公网登录列表 `publicNodes()` 跳过。入站链路仍接受（服务对端自己的请求）；uplink 不碰。`getLink(..., { purpose: 'user' })` 即使 inbound live 也抛 `NodeUnreachableError`；`'management'` 不闸。resume **不主动拨号**。
- `/api/mesh/rtc-config`：把本机 env、`peer_cache` 里最近一次 `relay.list` 下发的配置与发行版内置列表合成**有效 ICE 配置**（`resolveEffectiveStun`），离线可用；回包带 `source`（`node-custom` / `node-disabled` / `relay-custom` / `builtin`）与最近一次 STUN 探针结果 `probes`。浏览器直连协商打 **entry** 这一份，不转发到目标 node。
- `/mesh/ws`（需 `vibeterm_s_self`）：Borsh `NODE_EVENT`、`RTC_SIGNAL`，以及应用层 `PING`/`PONG`（浏览器不能发 WebSocket ping；客户端前台每 2.5 s 发 `KIND_PING`，对端回过 PONG 后 4 s 无活动换线。2.3.0 网关忽略非 RTC_SIGNAL 入站 → `sawPong` 一直为假 → 仍走 30 s 静默门槛）。`HELLO_S2C.capabilities` 可含 `connection-id:<id>`（登记后的会话 id，不是独立 Borsh 字段；旧壳忽略未知串）。

### node 侧

- `RelayUplinkClient`（`uplink_kind = 'relay'`）：指数退避 1 s → 60 s 带抖动；连接后先 `relay.auth`，再上报密封状态块；收到 `relay.list` 解开后落 `peer_cache`（仅元数据）、密钥日志落后时拉密封块逐条验签应用（含 `admit-node` → `node_certs`）。`uplink_kind = 'none'` 时不构造 client、不拨号。
- `PeerManager`：维护到每个 peer 的 `LinkSession`（懒建、空闲 5 分钟关闭）；peer 监听端口只接受签名信令与 `ctl`，证书不在 `node_certs` 或验签失败即关，按源 IP 限速（每 IP 每分钟 30 次升级）；WebSocket `maxPayloadLength` 为合法 mux 帧（头 + 1 MiB payload + GCM tag）再加 1 MiB 余量，背压沿用 Bun 缺省（不因背压主动断开）；只有未完成 peer 握手的连接计入未认证名额：按 `limiterIpKey` 归桶（IPv6 按 /64），每桶最多 16 条、全局 256 条，超出在升级前 429；握手成功即释放名额，失败或握手超时随 socket 关闭释放。握手限速同样按 `limiterIpKey` 计。数据面 `DataChannelLink`（握手绑定 DTLS 指纹）；建不起来时经中继流起 `SecureChannelLink`。中继不可达时依次尝试 `peer_cache.endpoints_json` 中的全部缓存地址。旧节点发出的帧尺寸相同，无需抬协议。
- `RtcPeerManager`：浏览器↔node 与 node↔node 共用 `node-datachannel` 装载与 ICE 配置（来自中继下发与本机 env，开启 IPv6）；浏览器为 offerer；node↔node 由 nodeId 字典序小者 offer。Bun 侧适配器使用 `bufferedAmount() / setBufferedAmountLowThreshold() / onBufferedAmountLow() / maxMessageSize() / remoteFingerprint()`，浏览器侧用对应属性与事件，两套实现同一 `Carrier` 语义。装载方式：`build-runtime` 内联 node-datachannel 的 JS 层（含 `detect-libc` 逻辑）并把原生绑定改为按绝对路径 `require('<installDir>/native/node_datachannel.node')`，manifest 记录 tarball 内 addon 路径与 N-API 版本，启动时探测失败即 `direct_capable=false`。
- 默认 `VIBETERM_BIND_HOST=127.0.0.1`（本地 UI），peer 端口独立绑定。
- `relay,node` 同机拨本机中继走回环，见 §1。

### DataChannel 消息尺寸与背压 / bulk 协议

`sess`：Borsh 帧 ≤ 1 MiB；DataChannel 层按 **64 KiB** 分片（`[frameId u32][idx u16][total u16]` 头），接收端重组。发送队列高水位 4 MiB 暂停（返回 `backpressure`），`bufferedAmountLowThreshold` = 1 MiB 恢复。

bulk（与现有 REST 分块协议独立）：上传 REST `init`（经 entry 转发）→ 开 `bulk:<transferId>` → `{op:'put', transferId, size}` → 64 KiB 数据帧 → `{op:'done'}` → node 校验字节数回 `{ok}` → REST `commit`；node 侧写入与现有 PUT 分块相同的临时文件路径，`commit` 复用。下载 REST `prepare` → `{op:'get'}` → 64 KiB 帧 → `{op:'eof'}`。`{op:'abort'}` 或通道关闭即清理；失败后整体改走 REST 重传。

## §4 前端改造

### 身份与入口

- 登录页（用户名 + 密码，开了 TOTP 时提交后在对话框里要验证码；passkey 按钮；「注册本入口的 passkey」入口）所有 node 共用，由 `GET /api/auth/mode → {mode:'none'|'mesh', nodeId, username, kdfParams, passkeysForThisOrigin: bool, passkeyAvailable: bool}` 驱动；standalone 不渲染。密码派生、`delegation`、登录签名在 `packages/shared/src/auth/`（浏览器与 Bun 共用，`hash-wasm` + `@noble/curves`）。`passkeyAvailable` = `isSecureContext && host 为域名或 localhost`。
- 401 统一拦截：`api-client` 收到 401 → 跳 `/login?next=`；WS 关闭码 4401 同理；`NODE_LOGIN_REQUIRED` 不跳全局登录页，在该 node 行显示「登录此节点」（`sk_sess` 仍在内存时自动完成）。
- **Nodes 管理页** `/nodes`（任意 entry 可用）：列表（状态：「在线 · 已登录 / 未登录」或「离线 · N 小时前」，REACH 为本地化组合如「局域网 · 直连」/「中继」，无独立登录列，地址列替换公钥指纹，版本、直连能力）、生成 enrollment（生成 enroll 密钥对、签授权、展示 `r3.` join 串与可复制的 `VIBETERM_RELAY_JOIN_TOKEN='r3.…' vibeterm relay join …` 命令；join 完成后确认卡亮出确认码，用户与新机器上显示的确认码比对一致后点击才签 `admit-node`，从不自动签；页面已关则显示「待确认」）、重命名（`rename-node`）、吊销（签 `revoke-node`）；行内升级显示阶段（下载中 / 推送中带字节 / 执行中），稳定错误码翻中文、通道聚合串原文；目标 `upgradeCapabilities` 含 `release-speed-probe`（速度门控自拉）与 `staged-package-ranged`（乱序推包），见 [远程升级](../operations/remote-upgrade.md)；**账号安全**区：修改密码（提示其他设备将退出登录；勾选全量重置另会清除 passkey 与 TOTP；改密撤销全部节点的会话，当前页面用内存里的新密码静默重登 entry，其余节点由既有的 401 静默重登补上，接不回就清本地会话并回登录页）、设置 TOTP、注册/移除 passkey（均生成签名记录）。未挂中继的成员显示接入中继的号召，不渲染已删除角色的文案。`GET /api/mesh/nodes` 行 DTO 为 `@vibeterm/shared` 的 `MeshNode`（`lastSeenAt` 来自 `peer_cache.last_seen_at`，毫秒；self 恒 `null`，旧入口不下发）。指纹与最近在线只在详情。列语义与「延迟优化」见 [mesh 运维「Nodes 页」](../operations/mesh-operations.md)；选路见 [路径优选](./path-selection.md)。

### 每 node 一套运行时

- `NodeConnectionManager`：`get(nodeId)` 懒建 `{ connection, apiClient, appRuntime }`——`createGatewayConnection`（WS 地址 `/n/:id/ws`，`self` 为 `/ws`）、带 `/n/:id` 前缀的 `ApiClient`、`createAppRuntime`（storage 前缀带 nodeId）。引用计数归零 30 s 后释放。standalone 下只有 `self`。
- 路由 `/n/:nodeId/devices/:deviceId[/windows/:windowId/panes/:paneId]`；旧路由等价于 `self`。
- `resolveNodeUrl(nodeId, path)`：`file-urls.ts`、`FilePage` 的媒体 `src` / 下载 `href`、所有直接 `fetch('/api/...')` 调用点统一迁到该解析器。
- 侧边栏聚合视图：`/api/mesh/nodes` + `NODE_EVENT` 投影出拍平列表；设备行带 node 徽标（名称来自 `nodes.name`），离线灰显，未登录显示按钮。

### 连接层

- `ws-client` 新增 `DirectCarrierController`：`RTCPeerConnection` 生命周期（信令走 `/mesh/ws` 的 `RTC_SIGNAL`）、DTLS 指纹交换与核对、`sess` 首帧 nonce、64 KiB 分片重组、`CARRIER_SWITCH` 屏障、断开回退与退避重试。`GatewayConnection` 只暴露 `activeCarrier` 与路径诊断。
- 文件传输：`bulk` 可用时走 bulk，否则走 REST（经 entry 转发）。

### 可见性

- 设备页头部两枚徽标：浏览器↔node 路径与 RTT；entry↔node 路径（`self` 时不显示）。点击展开 ICE 诊断。

## §5 打包、CLI 与兼容

### 角色与启动矩阵

`VIBETERM_ROLES`：`standalone`（默认）| `node` | `relay` | `relay,node`。遗留值 `hub,node` 被 `normalizeLegacyRoleName()` 映射为 `node`，并打一条 `console.warn`（`[roles] VIBETERM_ROLES=hub,node is no longer supported; running as node`）。其它未知值启动失败：`VIBETERM_ROLES must be one of standalone | node | relay | relay,node`。`vibeterm upgrade` 会把 `app.env` 里残留的 `hub,node` 改写成 `node`。

| 角色 | 构造 | 前端 | 迁移 | tmux 检查 | supervisors |
|---|---|---|---|---|---|
| standalone | `GatewayRuntime` | 是 | gateway | 是 | 是 |
| node | `GatewayRuntime` + `MeshRuntime`（`RelayUplinkClient` 0..N + `PeerManager` + `RtcPeerManager`） | 是 | gateway | 是 | 是 |
| relay | `RelayRuntime` + `GatewayRuntime`（无 mesh、无用户） | 否（一律 404） | gateway | 否 | 是 |
| relay,node | `RelayRuntime` + `GatewayRuntime` + `MeshRuntime` | 是 | gateway | 是 | 是 |

零中继的 `node` 是合法未挂载成员：uplink 空闲，peer 经 `peer_cache` 仍可直连；UI 显示接入中继的号召。relay 角色的协议、接口与运维见 [公共中继（relay）角色](./relay.md)。

`packages/app/src/runtime/assemble-routes.ts` 按角色组装：请求先经 TLS/local → setup → `RelayRuntime.handleRequest`（`/api/relay/*`、`/relay/uplink`）→ `MeshRuntime.handleRequest`（`/api/auth/*`、`/api/mesh/*`、`/mesh/ws`、`/n/*`），未命中再交 `GatewayRuntime.handleRequest`，最后静态资源 / SPA。关停顺序：relay → peer links → uplink → gateway。

### 配置

- 中继：`VIBETERM_RELAY_PUBLIC_URL`（relay 角色必填）、`VIBETERM_RELAY_ADMIN_TOKEN`（缺失则首启生成）、`VIBETERM_STUN_SERVERS`（逗号分隔；未设置 = 发行版内置列表，`none` 禁用）、`VIBETERM_TURN_*`（中继角色自带 TURN，也可改用外部三元组）。节点链路签名私钥首次启动生成，用 `VIBETERM_MASTER_KEY` 加密落库。
- 入站端口默认值单一来源：`@vibeterm/shared/net`（`packages/shared/src/net/port-plan.ts`）。生产 HTTP 9883、peer 信令 39001/tcp、ICE UDP 非中继 `40000-40099` / 中继主机 `40050-40099`、TURN 控制 40000/udp、TURN 分配 `40001-40049`、内置 HTTPS 9443、公网 HTTPS 443。全部 UDP 落在 40000-40099。`portPlanForRole(role, live)` 按角色给出应放行清单（`node`：peer+rtc；`relay`：HTTPS+TURN；`relay,node` 并集且 ICE 与 TURN 分段；`standalone` 列 peer/rtc 且 `required:false`）。运行时未设 `VIBETERM_RTC_PORT_RANGE` 时 ICE 仍走系统临时口；`init` / `upgrade` 按角色写入（空值或旧默认才改，见 [升级事务](../operations/upgrade-transaction.md)）。跨境选路见 [路径优选](./path-selection.md)。
- node：`VIBETERM_PEER_PORT`（默认 39001）；中继列表来自已应用的 `set-relays`（`mesh_relays`）。`node_identity` 私钥加密落库。passkey 的 RP ID / origin 取自注册时的实际请求（同一 node 可从多个域名 origin 各注册一个 credential），不需要额外配置。
- STUN/TURN：中继配置 → `relay.list` 下发 → 节点求有效列表 → 浏览器 `GET /api/mesh/rtc-config`。
  - **STUN**：内置列表随发行版分发（`packages/shared/src/net/stun-defaults.ts`），中继**只在自己设了自定义列表时**才下发，否则下发空数组。节点按「节点自定义 > 节点禁用 > 中继下发的自定义列表 > 内置列表」求有效列表，再按 STUN 探针 RTT 排序。空下发**不会**清掉节点自己的列表。下发非空时 `source` 为 `relay-custom`。
  - **TURN**：一旦收到过下发就以下发为准，此后不再回落本机 `VIBETERM_TURN_*`；从未收到过下发才用本机配置。
    中继角色**自带 TURN**（见 [公共中继角色](./relay.md)），撤回语义按中继**逐台**计：某台下发 `turn: null` 或掉线，只撤回它那一条，
    其余中继的条目仍在。节点侧把各台的条目合成数组，逐条做 Binding 可达探测，只把探测成功的按 RTT 取前两条交给 ICE（见 [已知问题](../known-issues.md) KI-4）。
  - 运维语义、env 取值与升级迁移见 [mesh 运维](../operations/mesh-operations.md)。

### CLI（`packages/app/src/commands/`）

- `user add|passwd|totp <username>`（本机交互输入密码，派生根钥；产生签名记录；`passwd` 提示将注销所有 passkey 与 TOTP）
- `mesh reset-root`（任意机器本地，灾难恢复，见 §2）/ `mesh reset-identity` / `mesh keylog status` / `mesh passkey remove-all`
- `relay enroll|join|leave|list|…`（唯一加入动词是 `relay join`；`r3.` 与密码加入都走这一组）
- `direct enable|disable`：按 `platform / arch / libc` 查 pinned manifest（`packages/app/src/lib/native-manifest.ts`：包名、addon 文件名、`integrity`、N-API 版本），从 npm registry 下载单平台 tarball，校验后解出 `.node` 到 `<installDir>/native/`（`install-layout` 新增 `nativeDir`）。缺失则 `direct_capable=false`。`init` 对所有角色（含 `standalone`、`relay`）默认安装并启用，最多等待 60 秒，失败不阻断初始化。CLI `relay join` 在重启前补装缺失插件；Web setup 省略 `directEnable` 时默认启用，失败通过 `direct`／`directError` 返回且不阻断接入。
- `init --role standalone|node|relay|relay,node`；`upgrade` manifest 变化时重下。
- `relay join` 成功后打印本机角色的完整端口计划（`formatPortList`，含 peer / ICE UDP / 公网 HTTPS / TURN，视角色而定），不再只提示 peer 口。

### 兼容与迁移

- 存量单机用户升级后不变（`standalone`，无鉴权，旧路由可用）。
- 迁到 mesh：任意机器 `init --role node`（或保持 standalone 后 `user add`）→ `relay enroll` / `relay join`。加入后各机自动出现在所有入口的侧边栏。
- Cloudflare Tunnel / Access 可继续放在中继或任一 node 前。

### 安全边界（各点失陷的实际影响）

| 失陷点 | 攻击者得到 | 能否波及其他机器 |
|---|---|---|
| 普通 node（用户未在其上登录） | 该机 tmux；用户公钥、passkey 公钥、TOTP 密文；节点证书与内网地址；该 node 自己签的 `node-session` | **否**：没有任何其他 node 接受的凭证；node 私钥只能证明「我是这台机」。弱口令可被离线爆破（此时 TOTP 一并失效），防线是口令强度与 argon2id 成本 |
| 中继机 | 租户编号、根公钥、节点编号与链路公钥、流量字节、密封日志块 | **否**：解不开 K_log / K_meta；签不出任何用户凭证或节点证书；未 admit 的节点被所有 node 忽略；篡改信令做 DTLS 中间人被指纹绑定识破；掉包公钥骗不过绑定 `target_pk` 的签名 |
| 用户**正在使用**的 entry | 在其 `node-session` 有效窗口内（最后一次使用起 18 小时滑动，绝对上限 7 天）以用户身份操作各已登录 node，并可读取/篡改经它的流量（含直连信令）——它是流量代理并持有 cookie，任何 web 架构都挡不住；密码登录时键入的密码 | 窗口内是。窗口由两件事截断：吊销该 entry（`revoke-node`）作废经它进来的会话，以及经它签发的访问令牌、终端分享、窗格授权、端口映射与放行；改密（默认 `passwd` 即 `rotate-root-keep`，或 `--full-reset`）作废全部会话、令牌、窗格授权与分享。窗口内经 shell 留下的持久化（如 `authorized_keys`）不在级联范围内；sid 尚未与客户端密钥绑定，见 [KI-21](../known-issues.md#ki-21会话-sid-尚未与客户端密钥绑定) |
| 中继离线 / 未挂中继 | 无变化：登录不经中继；内网 peer 用缓存直连 | — |

另：目标 node 响应经 entry 的响应头策略隔离，失陷 node 不能在 entry origin 执行脚本；所有 `/n/:id/*`、中继流校验租户与凭证 `uid` 一致（单用户 v1 下即常量校验，多用户时不改结构）。

## 测试策略

- 单测：link 编解码、流控与 half-close、`SecureChannelLink`（每连接密钥、nonce 不重用）（`packages/shared`）；根钥派生向量（浏览器与 Bun 结果一致）、`delegation` 与登录签名的 Borsh 编码/验签、challenge 一次性消费、`node-session` 的 `via` 绑定与 18 小时滑动续期、`user_key_log` 链（seq/prev_hash/epoch、分叉硬失败、`rotate-root` 清空 passkey/TOTP/会话）、TOTP 加解密（nonce/AAD）；enrollment 与证书链（join 材料根钥不一致、`enroll_pk` 不匹配、未 admit 均失败）；peer link 双向握手与 DTLS 指纹绑定；`Carrier` 三实现与 send-guard；`CARRIER_SWITCH` 屏障；bulk 状态机；响应头 allowlist 与 MIME 覆盖。
- 集成：`apps/gateway/src/relay/integration/relay-mesh-harness.ts` 起一台中继 + 两台 node（真实 `UplinkPool` / `RelayUplinkClient` / `RelayKeyLogSync`，HTTP 接到进程内 `RelayRuntime.handleRequest`），验证登录 fan-out、`/n/:id/api/*`、`/n/:id/ws` 透传、中继流、`relay.list` 名册、吊销后 peer link 断开与会话失效、**失陷模拟**（只持 node A 私钥与数据库的客户端对 B 的所有请求被拒；持中继全部数据的客户端签不出 B 接受的任何凭证，也无法让 A 接受一个未 admit 的节点；中继掉包 B 公钥/篡改信令后登录与直连均被拒绝）。peer 直连用例另用 `InMemoryLink` 或独立 socket，不经中继。
- WebRTC：node-datachannel 回环（浏览器↔node、node↔node）+ `DataChannelCarrier` 分片/背压，`*.integration.ts`，CI 默认不跑。
- e2e：登录（密码 + TOTP；passkey 用 Playwright virtual authenticator）→ Nodes 页生成 token → 模拟 `relay join` → 侧边栏自动出现新 node → 打开其终端；standalone 基线不退化。前端 mesh 项目走 `relay-boot.ts`。

## 已知取舍

- argon2id 64 MiB 在低端手机浏览器约 1–3 s，登录只算一次可接受；`hash-wasm` 在 Bun 与主流浏览器的结果一致性由测试向量锁定。
- WebAuthn 要求 RP ID 为域名：`http://<内网 IP>` 与 `https://<IP>` 均不可用，passkey 只在域名 https 或 localhost 的 entry 上提供。
- 中继不可达期间若 node 的 IP 变化，缓存地址失效，不做本地发现（mDNS / 签名 UDP 信标）；peer link 存活期间地址变化会即时互相更新。
- 载体切回时浏览器→node 方向可能丢失最近输入（与 WS 断线一致），UI 提示而不做会话级 ACK。
- IPv6 ICE 候选未做现场实测。

## 相关

- [mesh 运维](../operations/mesh-operations.md)
- [节点直连：退避、熔断、信令与失败码](./peer-direct-connect.md)
- [公共中继角色](./relay.md)
- [登录面安全](../security/login-security.md)
- [部署指南](../operations/production-install.md)
