# vibeterm 命令行使用手册

用 `vibeterm` 在终端里做网页端能做的事：登录、接进任意节点上的某个终端窗格（像 ssh 一样）、让 AI coding agent 非交互地在别的机器上跑命令、看画面，以及让 rsync / git / scp 经 vibeterm 走（`rsh`）。面向使用者；想加命令组的看[客户端 CLI 架构](../development/cli-architecture.md)。

## 它是什么，不是什么

`vibeterm login|whoami|auth|api|nodes|devices|tmux|sessions|term|exec|rsh|system|files|cp|port|forward|token|share|watch|agent|settings` 这些**客户端命令**只经 HTTP / WebSocket 访问网关，凭登录会话时权限与一个浏览器会话完全等价（凭访问令牌时收窄到令牌的 scope），因此可以指向任意 entry，也可以装在没有 VibeTerm 服务的机器上。

`vibeterm init|doctor|upgrade|uninstall|autostart|user|relay|mesh|tls|direct` 是**本机运维**命令，直接读本机安装目录、库与主密钥，只能在装了服务的机器上跑。两类命令共用一个二进制，但边界完全不同。`init` 不加参数时不提问，默认角色 `standalone`，各项均可用旗标覆盖；`relay join` 把 `standalone` 自动切为 `node` 并重启服务。`init` / `relay join` 打印角色入站端口计划；`doctor` 核对该计划、peer TCP 是否在听，有会话时再报 self 行 blocked 口。中继机本地另有 `vibeterm relay metrics [--members] [--json]`（`GET /api/relay/metrics`）。macOS 上 `vibeterm autostart boot|login|status` 切换服务随开机或随登录启动（见 [部署指南](./production-install.md#macos-开机启动无需登录)）。本机用户用 `vibeterm user add|passwd|totp`。`user add`、`user passwd`、`mesh reset-root` 与 `relay join` 建本机用户时，新密码须满足账号密码强度规则（至少 12 位，不能是连续、重复字符、常见密码或包含用户名，见 [登录面安全 §1.1](../security/login-security.md)），不满足即报错退出、不改任何状态。

`vibeterm relay join` 的结果始终落在最后一行：密码加入与已批准的 `r3.` 加入以「加入成功。」结束。r3 令牌优先从 `--token-stdin`（标准输入一行）或环境变量 `VIBETERM_RELAY_JOIN_TOKEN` 读取；`--token` 仍可用，但会出现在本机其他用户可见的进程参数里，命令会打印一行警告。兑换成功后打印确认码（`确认码：1234-5678`），请与网页「确认加入」核对。`--token` 加入默认等待现有设备批准（最长 10 分钟，非 TTY 同样等待），批准后打印「加入成功。」；`--no-wait` 提交申请后立即以 0 退出。任何失败输出「加入失败：<原因>」并以 1 退出，超时未批准同样以 1 退出（申请仍然有效）；Ctrl+C 只停止等待并以 130 退出（申请同样仍然有效）。使用 `--no-restart` 或平台没有服务管理器时服务不会重启，批准后不会自动完成加入，最后一行改为提示「请重启 VibeTerm」。脚本加 `--no-wait`，不要依赖阻塞等待。

布尔旗标（`--no-wait`、`--no-restart`、`--yes`、`--json`、`--force` 等只表示开关的旗标）不会吞掉后面的参数，可以放在命令行任意位置（`--no-wait https://relay.example` 里的地址仍是位置参数）；也可写成 `--flag=true` / `--flag=false`，其它取值按用法错误处理。`--password [<p>]`、`--autostart [true|false]` 这类可带可不带值的旗标保持原样：后面跟的非 `--` 参数就是它的值。

## 登录

```bash
vibeterm login --entry https://vt.example.com --user admin
```

- 密码交互输入；非交互场景用 `VIBETERM_PASSWORD`。开了两步验证就再给 `--totp <6 位码>` 或 `VIBETERM_TOTP`。
- 默认把 entry 后面**每个节点**都登一遍（`--all-nodes`），之后访问任意节点都不用再登；只想登一台就 `--node <id|名字>`。entry 先串行登录，其余节点有界并发（`--concurrency`，缺省 4），每台有墙上时钟（`--node-timeout`，缺省 25000 ms）；超时行是 `TIMEOUT`，与 `NODE_UNREACHABLE` 同属网络类跳过。stderr 会打逐节点进度。某台离线（HTTP 503 `NODE_UNREACHABLE`、网络错误或 `TIMEOUT`）会打 `skipped <node>: unreachable|timeout` 并继续，entry 登录成功且其余失败都是不可达/超时时退出码 0，并汇总 `logged in to N nodes, skipped M unreachable, N timeout`；可达节点鉴权拒绝退出码 3，非鉴权 HTTP 错误（5xx / 404）退出码 1（与鉴权码混合时也是 1）。`--node` 指名的那台不可达或超时退出码 5。解析 `login --json` 的脚本除 `NODE_UNREACHABLE` 外还会看到 `TIMEOUT`、`HTTP_5xx`。登录的 challenge/login 请求**不受**全局 `--timeout` 约束，只看 `--node-timeout`。
- 登录流程与网页端逐步一致（argon2id 派生根种子 → 会话密钥对 → 签名委托）。密码与根种子仍不落盘；**每个节点会话**各自写入产生该 sid 的会话私钥（`sessSk` / `sessPk`）到默认文件 `~/.config/vibeterm/session.json`（格式 v2，目录 0700、文件 0600），之后每个请求用对应节点的密钥签持有证明。`$VIBETERM_SESSION_FILE` 可改走指定路径（同样 0600；group/world 可读会拒绝）。**该文件含会话私钥，须按密钥保护**，不要提交、不要世界可读。旧版 v1 文件没有私钥，读入后请求不带持有证明，与升级前行为一致。`--node` 重登只替换被登节点的密钥，不影响其余节点。
- 只在本 origin 注册了通行密钥、又没开 TOTP 的账号，CLI 登不上（不实现 WebAuthn），会退出码 3 并说明补救办法：在网页端开 TOTP。
- challenge / login 带 `x-vibeterm-client: cli`。密码派生开始前 stderr 打 `Deriving key…`（`--quiet` / `--json` 也打），避免 argon2 看起来像卡住。IP 锁定是 `RATE_LIMITED`，账号暂停密码登录是 `PASSWORD_LOGIN_PAUSED`；通行密钥直接登录不受暂停影响。策略与历史见下一节。

### 一次性登录命令

```bash
vibeterm login --code vtl1_…      # 网页「设置 → 节点 → 登录命令」生成，复制到 agent 终端执行
```

- 免密码与验证码：网页端生成时已用验证码或通行密钥确认身份；兑换结果与 `vibeterm login` 相同（每节点一条 PoP 会话，私钥本机生成）。
- 命令 10 分钟内有效，每台节点只能兑换一次；`-` 表示从 stdin 读命令码（避免出现在进程参数里）。与 `--password-stdin` / `--totp` / `--user` / `--all-nodes` / `--node` 互斥。
- 输出与退出码同 `login`：`LOGIN_CODE_USED` / `EXPIRED` / `REVOKED` / `INVALID` 退出码 3，需在网页端重新生成。设计见 [一次性登录命令](../security/login-codes.md)。

```bash
vibeterm whoami           # 当前 entry、账号与各节点会话状态
vibeterm logout           # 对每个已登录节点各撤销一次会话，并删掉本地记录
```

`whoami` 表增加 **READY** 列（`SESSION=yes` 且 `ONLINE=yes`；`--json` 为每行 `ready`）。`SESSION=no ONLINE=yes` 表示节点在线但本 CLI 没有该节点 cookie，stderr 提示 `vibeterm login --node <name>`。READY 才是「现在能不能打这个 node」。需要登录却没有 self 会话、或本地 cookie 已过期（`GET /api/mesh/nodes` → 401）时：stdout 为空，stderr 一行 `not logged in to <entry>` 加提示 `run: vibeterm login`，退出码 3。`--json` 则 stdout 为 `{ "loggedIn": false, "entry": "<entry>", "hint": "vibeterm login" }`（不含 `sessionFile`、不含 user），同样退出 3。已登录的 `--json` 才带 `sessionFile`。

`logout` 撤销的是**服务端**签发的会话，和在网页端退出登录等价：本机 session.json 被删的同时，别处用同一账号拿到的会话也一并失效。丢了笔记本就在任意一台机器上 `vibeterm logout`。

默认 entry 的优先级：`--entry` > `$VIBETERM_ENTRY` > 上次用过的 entry > 本机安装的 `VIBETERM_BASE_URL` > `http://127.0.0.1:9883`。

## 登录历史与登录限制

`vibeterm auth` 读、清各节点上的登录记录，并签全网的 `login-policy`。节点须 ≥ 2.10.0。离线和更旧的节点跳过并在 stderr 说明；这种跳过退出码 0。显式 `--node` 点到不可达节点时退出码 5。路由 405 表示该节点还没有这些接口。语义见 [登录面安全](../security/login-security.md) §7、§8。

```bash
vibeterm auth history [--failed] [--all] [--node <id|名字>] [--limit N] [--json]
vibeterm auth history clear [--node <id|名字>] [--yes]
vibeterm auth history retention [7|30|90|180|forever] [--node <id|名字>]
vibeterm auth policy [--node <id|名字>]
vibeterm auth policy set --preset relaxed|standard|strict
vibeterm auth policy set --custom --ip-threshold N --ip-lock 15m --ip-lock-max 24h \
  --account-per-hour N --account-lock 15m [--no-exempt-local]
```

- `history` 缺省列出成功的交互登录（`kind=interactive`）。`--failed` 列出失败并带错误码，失败行不分 kind。`--all` 在成功列表里加上后台 fan-out。`--limit` 缺省 200，范围 1–500。
- `history clear` 打 `DELETE /api/auth/login-records`。非 TTY 必须 `--yes`。
- `history retention` 不带参数则显示；`forever` 即 `retentionDays: 0`。缺省保留 90 天。设置作用到选出的每台可达节点。
- `policy` 打 `GET /api/auth/login-policy`，打印生效策略、`source`、是否可写、低于 2.10.0 的阻挡节点。`source` 为 `keylog` 时，stderr 提醒先升级那些节点再接纳：它们放不回这条记录。405 时警告并退出 0。
- `policy set` 用根密码签 `login-policy` 并 `POST /api/auth/keylog`。密码来自 TTY、`--password-stdin` 或 `VIBETERM_PASSWORD`。不在这里要 TOTP：先 `vibeterm login`。预设：relaxed 为 20 次 / 5 min / 上限 1 h / 账号 100 次 / 暂停 5 min；standard 为 10 / 15 min / 24 h / 50 / 15 min；strict 为 5 / 30 min / 7 d / 20 / 1 h。`exemptLocal` 缺省 true，`--no-exempt-local` 关掉。签名打在 entry 上；`--node` 只选择 `policy` 的查询目标以及 history / retention 的节点，不改签名落点。
- 24 h 印成 `24h`，不印成 `1d`（天从 2d 起），以便和 `--ip-lock-max 24h` 对得上。

## 目标语法

几乎所有和终端相关的命令都收同一种目标：

```
[<node>/]<device>[:<window>[.<pane>]]
```

- `<node>`：节点 id 或名字；不写就是 entry 自己（也可以用全局 `--node`）。`self` / `local` / `entry` / `.` 作为 **node** 名表示 entry 自己；它们若出现在设备 token 里（例如 `exec --node oracle-jp local`），**不是** self 别名。
- `<device>`：设备 id 或名字（`vibeterm devices ls` 里的那些）。`--node <n>` 已经选定节点后，该节点上没有这台设备就报 `device "<d>" not found on node <n>`（退出码 4，提示里最多列出 5 个设备名），**不会**回退到 self。无 `--node`、无 slash 的裸节点名（`exec office`）仍回退到该节点 sortOrder 最低的 local 设备。
- `<window>`：tmux 窗口 id（`@1`）、序号（`1`）或名字；不写取活动窗口。
- `<pane>`：窗格 id（`%7`）、窗口内序号或名字；不写取该窗口的活动窗格。

```bash
vibeterm tmux ls office/dev-box              # 那台机器上的会话树
vibeterm term attach office/dev-box:build.1  # build 窗口的 1 号窗格
vibeterm term attach dev-box:%7              # 直接按 tmux 窗格 id
```

名字撞车时会列出候选并要求改用 id。

## 看 tmux 结构

```bash
vibeterm tmux ls <target>                    # session → window → pane 三层
vibeterm tmux windows <target>
vibeterm tmux panes <target> [--all]
```

改结构（每条都会等改动真的落到会话树上才返回，超时看 `--timeout`）：

```bash
vibeterm tmux new-window <target> --name build
vibeterm tmux rename-window <target> deploy
vibeterm tmux kill-window <target>
vibeterm tmux split <target> --horizontal    # 不给方向就是上下分屏
vibeterm tmux kill-pane <target>
vibeterm tmux select <target>                # 切 tmux 的活动窗口
vibeterm tmux focus <target>                 # 切活动窗格
vibeterm tmux resize <target> 120x40
vibeterm tmux rename-pane <target> worker
vibeterm tmux move <src-pane> <dst-pane> [--position left|right|top|bottom]
vibeterm tmux break <pane>
vibeterm tmux order-windows <device> --ids @1,@0
vibeterm tmux order-panes <window> --ids %2,%1
vibeterm tmux style <device> <style>
vibeterm tmux stack <window> <cols>x<rows>
```

`resize` 请求的尺寸会被 tmux 按窗口布局夹取，拿不到原值是正常的，命令会打印实际尺寸。`move` 的第二参数可以是完整目标，或同一设备上的 location 简写（`%2`、`build.1`）；`--position` 缺省 `right`（与 GUI 拖到窗口标题栏同款）。`break` 把窗格拆成新窗口。`order-*` 的 id 列表按 GUI `reorderById` 语义当前缀匹配（列出的 id 排到前面）。`style` 发 WS `set-window-style`（窗口样式，与 GUI 同源）。`stack` 发 WS `apply-stacked-layout`，等到该窗口每个 pane 都变成 `<cols>x<rows>`（两边都至少 2）；这是 GUI 移动端叠 pane 的同一条命令。

## 窗口列表与内存

```bash
vibeterm sessions [--node <node>] [--memory] [--json]
```

`GET /api/sessions/memory`。`connected: true` 的设备直接用 HTTP 行；`connected: false` 的会再开一条设备 WS 补窗口列表。带 `--memory` 时这条会话等到每个窗口都有 `window-memory` 样本，或 `2 × sampleIntervalSec + 3 s` 耗尽（间隔取 `GET /api/settings/window-memory`）；HELLO 没有 `window-memory-v1` 或等不到样本则内存列为 `-`。同时最多 4 台设备开 WS。人读表列为 `DEVICE`、`WINDOW`（`@id name`）、`PANES`。`--memory` 再加 `SCOPE`（该窗口第一个 systemd scope，多个时 `+N`，没有为 `-`）、`SOURCE`（`cgroup` / `RSS`）、`MEM`（当前用量）、`HIGH` / `MAX`（`0` 为 `∞`）、`OOM`（内核 oom_kill 次数；窗口有粘性 OOM 标记时后缀 `!`）。未采样窗口（`sampledAt === 0`）的 `SOURCE` / `MEM` / `HIGH` / `MAX` / `OOM` 一律为 `-`，不要把 `0 B` 当读数。读数过期的窗口同样打 `-`：`stale === true`，或 `sampledAgeMs` 超过 `max(6 × 采样间隔, 60 s)`，或目标较老、没有 `sampledAgeMs` 时按本机时钟算 `sampledAt` 已超过该阈值再加 60 s 时钟偏差余量（`stale` 与 `sampledAgeMs` 不加余量）。`limitsSupported: false` 的设备在 `--memory` 模式下于其行后打印 `(limits unavailable)`；能限额但采不到读数（`supported: false`）则打印 `(cannot sample memory)`，两条不会叠印。非 TTY 默认 JSON；`--json` 打填过 WS 之后的 payload（未采样窗口不带 `source`，以免被当成 cgroup）。口径与排障见 [窗口内存限额](./window-memory-limits.md)。

## 接进一个终端（交互）

```bash
vibeterm term attach office/dev-box
vibeterm term attach office/dev-box:build.1 --history 65536
```

接上之后就是一个普通终端：键盘直接进远端窗格，窗口大小变化会同步过去，断线会自动重连一次（重连后重新拉一整屏，不是断点续传）。`--history <字节>` 会在首屏之前先补一页回滚，方便直接往上翻。

**行首**的 `~` 是转义键（和 ssh 一样）：

| 键 | 作用 |
| --- | --- |
| `~.` | 断开（远端进程继续跑） |
| `~w` | 列出本会话的窗口 |
| `~<n>~` | 把显示切到 n 号窗口（只影响本次 attach，不动 tmux 的活动窗口）。序号可以多位（`~12~`），结尾的 `~` 或回车都算终止符 |
| `~?` | 帮助 |
| `~~` | 输入一个字面 `~` |

`--detach-key '^q'` 可以换成别的两个字符，`--detach-key none` 关掉整套转义。Ctrl-C 会原样发给远端程序，不会退出 attach。

退出码：`0` 正常断开，`2` 没有 TTY（在脚本里请改用下面几条命令），`3` 需要重新登录，`5` 网络断了。

## 给 AI agent 用（非交互）

跑在一台机器上的 coding agent 可以用下面的命令去调试别的节点。要可靠的退出码、分 stdout/stderr、喂 stdin、跑长任务：**优先 `vibeterm exec`**（或需要 ssh 兼容时用 `vibeterm rsh`），不要往共享 pane 打键。

### 独立进程（`exec`）

```bash
vibeterm exec office/dev-box uname -a
vibeterm exec office 'apt-get update && apt-get install -y jq'
vibeterm exec office 'pg_dump -Fc db' > db.dump
cat big.tar | vibeterm exec office 'tar -C /srv -xf -'
vibeterm exec office 'bash -s' <<'EOS'
set -e; hostname
EOS
vibeterm exec -t office sudo systemctl status app
vibeterm exec office -- ls -la /tmp          # 精确 argv，不经 shell
vibeterm exec --script setup.sh office
vibeterm exec --json office 'df -h'
```

- 目标 `<node>`（该节点第一台 `local` 设备）、`<node>/<device>`，或入口上的 `<device>`。目标之前的选项属于 `exec`，**命令之后的内容（含 `-la` 之类）原样属于命令**。
- 命令：多个词以空格拼接，交给目标用户的登录 shell 执行（`$SHELL -c`，`PATH` 来自登录 shell，`~/.local/bin` 里的工具可直接用；与 `ssh host cmd` 相同）。省略命令是登录 shell：终端里是交互会话，stdin 是管道时按脚本执行。`--` 之后是精确 argv，不经 shell。`--sh` 改用 `/bin/sh -c`；`--shell` 是旧写法，等价 `--sh`。
- **stdio 原样透传**：stdout / stderr 写回本机对应 fd，二进制安全、无大小上限、带背压，可以直接 `> file` 或接管道。stdin 自动流式转发（与 ssh 一致）：管道 / 重定向 / heredoc 直接转发，是终端且未分配 PTY 时按行读取（Ctrl-D 结束，不进 raw 模式），所以 `cat > f`、`sudo -S`、`rm -i` 这类会读 stdin 的命令可用；命令不读 stdin 时用 `-n` 不读取，`--stdin-file <path>`（目标后紧跟 `@<path>` 等价）从文件读。`--script <path>` 把本地脚本作为 stdin 交给解释器：shebang 为 `sh|bash|zsh|dash|ksh` 时用该解释器 `-s`，其它回退 `/bin/sh -s` 并警告，`--interpreter <bin>` 覆盖；与命令、`--sh`、`-n`、`--stdin-file` 互斥。
- **PTY**：`-t` 在 stdin 是终端时分配伪终端（否则提示并忽略），`-tt` 强制分配，`-T` 不分配，`-t` 与 `-T` 同时出现以最后一个为准；不带命令且 stdin 是终端时自动分配（只看 stdin，stdout 被重定向不影响）。PTY 下终端进入 raw 模式，窗口大小变化同步到远端，Ctrl-C 只是一个字节；stderr 并入 stdout。
- **长任务**：不因空闲断开（双向心跳），链路中断后自动重连并按偏移续传输出与 stdin，命令不受影响；自首次断线起最长重连 5 分钟（会话在节点上保留的时长），超过则以 5 退出。`--timeout <ms>` 限制命令墙上时钟，到点以 124 退出；缺省或 `--timeout 0` 不限时（`exec` 与 `rsh` 均接受 0，其它命令的 `--timeout` 仍须为正整数）。本机收到 SIGINT 时首次转发给远端进程组，再来一次终止会话并以 130 退出；SIGTERM / SIGHUP 转发后若远端 2 秒内未结束则终止会话，以 143 / 129 退出。
- 提示：缺省不打印任何提示；`-v` 打印 `using device X on node Y` 与重连提示，`-q` 屏蔽 vibeterm 自己的警告。`--cwd <dir>`、`--env K=V`（可重复）设置工作目录与环境变量。`--stdout-file` / `--stderr-file <path>` 把输出写入文件（0600）而不写 fd。
- **JSON 模式**（`--json`）：等命令结束后输出一个对象 `{exitCode, signal, stdout, stderr, durationMs, truncated, reason}`，`reason` 为 `exit|timeout|killed`；`--max-bytes N`（1 KiB..8 MiB，缺省 8 MiB）限制每路内联字节，`--tail N` 只留每路最后 N 字节，`--stdout-file` / `--stderr-file` 时改用 `stdoutPath` / `stdoutBytes`；`--json --stream` 逐块输出 NDJSON：`{type:"start", pid, device}`（首次 READY，重连不重复）、`{type:"stdout"|"stderr", base64}`、`{type:"exit", code, signal, durationMs, truncated, reason}`，失败时 `{type:"error", code, message}`。事件里的 `exit.reason` 沿用网关 NDJSON 的取值：`exit`、`exec_timeout`（超时，随后另有一条 `error` 事件，`code` 为 `exec_timeout`）以及新增的 `killed`（被本地或远端终止）；`error.code` 在能对上时沿用 `invalid_body` / `device_not_found`。写 stdout 带背压，管道关闭（`| head`）时安静地以 141 退出。非 TTY 默认是原样输出，不再是 JSON。
- 退出码：远端退出码透传；被信号终止为 `128+n`；超时 124；输出端关闭（`| head`）141。vibeterm 一侧的失败：用法 2、未登录 3、未知 node / 设备 4、网络 / 重连预算用尽 5。
- 旧节点（没有 exec 通道）：会话建立前自动回退到 `POST /api/exec`，打一次兼容告警；此时 stdin 整体缓冲、上限约 740 KiB（终端 stdin 不读取；管道一直读到 EOF，2 秒内没有数据时提示一次：命令不读 stdin 请加 `-n`），每路输出上限 8 MiB，不支持 `-t` 与无命令的登录 shell。升级节点后恢复完整行为。协议见 [远程执行](../architecture/remote-exec.md)。

### ssh 兼容入口（`rsh`）

```bash
vibeterm rsh [选项] [用户@]<目标> [命令 [参数…]]
vibeterm-rsh [选项] [用户@]<目标> [命令 [参数…]]     # 同一个程序，给只能填「程序路径」的工具用
```

把 rsync、git、scp、docker 等依赖 ssh 的工具里的 `ssh` 换成它即可经 vibeterm 在节点上执行命令。参数语法同 OpenSSH（旗标可成簇，选项可出现在目标之后，`--` 结束选项）；目标可写 `<node>`、`<node>/<device>`、入口上的设备名或 `ssh://[用户@]节点[:端口][/设备]`。语义与 `exec` 一致，差别：

- vibeterm 一侧的失败（用法、认证、网络、找不到目标）一律以 **255** 退出，并在 stderr 打 `vibeterm rsh: 原因`，与远端退出码区分（ssh 约定）。
- 用户名（`user@`、`-l`）被忽略，命令以节点服务用户运行。`-p -i -F -c -m -b -E -e -S -B -I -P` 与其余 `-o` 选项、`-4 -6 -A -a -C -g -K -k -M -X -x -Y -y` 接受并忽略。
- `-t` / `-tt` / `-T`（或 `-o RequestTTY=…`）、`-n`、`-q`、`-v`（可重复）、`-V`、`-s`（子系统，目前只有 `sftp`，供 scp / sftp 使用）、`-G`（打印最小配置，供 git 识别 OpenSSH 变体）、`-o SetEnv=K=V`、`-o SendEnv=PATTERN`、`-o RemoteCommand=C` 有效。
- `-L -R -D -W -J -O -f -N -Q -w` 不支持并给出提示，端口转发请用 `vibeterm forward`。
- 不接受 `--entry`、`--node`、`--json` 等 vibeterm 全局旗标（会与 ssh 参数冲突）。配置走环境变量：`VIBETERM_ENTRY`（网关入口）、`VIBETERM_SESSION_FILE`（会话文件）、`VIBETERM_TOKENS_FILE`（访问令牌文件，见下文 `token`）。

```bash
rsync -a -e 'vibeterm rsh' --rsync-path='sudo rsync' office:/data/dir/ ./dir/
GIT_SSH_COMMAND='vibeterm rsh' git clone office:/srv/repo.git
scp -S vibeterm-rsh office:/etc/hosts ./hosts
```

### ssh 用法 → vibeterm 等价写法

| 场景 | ssh | vibeterm |
| --- | --- | --- |
| 一次性命令 | `ssh host uname -a` | `vibeterm exec host uname -a` |
| 二进制 / 大流量导出 | `ssh host 'pg_dump -Fc db' > db.dump` | `vibeterm exec host 'pg_dump -Fc db' > db.dump` |
| tar 管道 | `ssh host 'tar -C /data -cf - dir' \| tar -xf -` | `vibeterm exec host 'tar -C /data -cf - dir' \| tar -xf -`；反向 `cat a.tar \| vibeterm exec host 'tar -C /srv -xf -'` |
| heredoc 脚本 | `ssh host 'bash -s' <<'EOF' … EOF` | `vibeterm exec host 'bash -s' <<'EOF' … EOF`，或 `vibeterm exec --script x.sh host` |
| rsync | `rsync -a -e ssh host:/d/ ./d/` | `rsync -a -e 'vibeterm rsh' --rsync-path='sudo rsync' host:/d/ ./d/` |
| scp | `scp host:/etc/hosts .` | `scp -S vibeterm-rsh host:/etc/hosts .`（任意路径）；或 `vibeterm cp host:/etc/hosts .`（限文件根内） |
| git | `GIT_SSH_COMMAND=ssh git clone host:/r.git` | `GIT_SSH_COMMAND='vibeterm rsh' git clone host:/r.git` |
| sudo / 交互程序 | `ssh -t host sudo systemctl status app` | `vibeterm exec -t host sudo systemctl status app` |
| 交互 shell | `ssh host` | `vibeterm exec host`（终端里自动分配 PTY）；接 tmux 窗格用 `vibeterm term attach` |
| 长任务 | `ssh host 'sleep 1800; echo done'` | 同写法，断线自动续传；限时加 `--timeout <ms>` |
| 端口转发 | `ssh -L 15432:127.0.0.1:5432 host`、`ssh -R 8080:127.0.0.1:3000 host` | `vibeterm forward -L 15432:127.0.0.1:5432 host`、`vibeterm forward -R 8080:127.0.0.1:3000 host` |
| 退出码 | `ssh host false; echo $?` → 1 | `vibeterm exec host false; echo $?` → 1（`rsh` 的本地失败为 255） |
| 机器凭据 | 专用密钥（`restrict`、`permitlisten=`） | 访问令牌：`vibeterm token create host --name ci --scope exec`，见下文 `token` |

### 机器访问令牌（`token`）

给 agent / CI 这类无人值守的调用方：免登录执行 `exec` / `rsh` / 文件拷贝 / 端口转发，不必持有完整浏览器会话。令牌按节点签发、按 scope 授权（`exec` 远程命令、`files` 文件读写与传输、`forward` 端口转发）、可吊销、可审计，模型见 [访问令牌](../security/access-tokens.md)。

```bash
vibeterm token create office --name agent --scope exec,files --expires 90d
vibeterm token ls office
vibeterm token rm office agent
vibeterm token create office --name ci --no-save --expires 30d        # 只打印 secret，交给别的机器
echo "$SECRET" | vibeterm token add --id <32位节点id> office -        # 在无会话的机器上保存
```

- `create [<node>] --name <名称> [--scope exec,files,forward] [--expires 30d|90d|1y|never|<N>d]`：缺省 scope 为 `exec`、有效期 90 天（上限 3650 天）。默认保存到本机（`<配置目录>/tokens.json`，0600，`$VIBETERM_TOKENS_FILE` 改路径）；`--print` 保存后把 secret 打印到 stdout，`--no-save` 不保存、只打印 secret。**secret 只在创建时返回一次。**
- `ls [<node>]`：`ID NAME SCOPES CREATED LAST USED EXPIRES SAVED`；`rm [<node>] <id|名称>` 吊销并清掉本机副本，已建立的 exec 会话随即终止；`rm --local [<node>]` 只清本机副本、不联系服务端。
- `add [<node>] <secret|-> [--id <32位节点id>]`：保存一个已有的 secret（网页端「账号安全 → 访问令牌」创建的，或 `--no-save` 输出的）。先向节点验证再落盘，`-` 读 stdin。CI 机器没有会话、无法按名字解析节点，所以给 32 位节点 id 或用 `--id`（此时位置参数只是别名）；`add` 导入的令牌拿不到服务端 id，`ls` 的 SAVED 为 `no`，吊销要在有会话的机器上 `rm`，再用 `rm --local` 清本机副本。
- 创建、查看、吊销必须用真实登录会话；令牌调用这些接口得到 `TOKEN_SCOPE`，CLI 提示先 `vibeterm login`。
- 同一节点同时有有效会话和令牌时，用会话；令牌只在没有会话时生效。`vibeterm nodes ls` 的 LOGIN 列显示 `session` / `token`。
- CI 流程：在已登录的机器上 `token create <node> --name ci --no-save --expires 30d`，把 secret 经密文渠道（CI secret）交给流水线；流水线里 `echo "$VT_TOKEN" | vibeterm token add --id <节点id> <别名> -` 后即可 `vibeterm --entry https://vt.example.com exec <别名> …`（或设 `VIBETERM_ENTRY`）；`VIBETERM_TOKENS_FILE` 指到工作目录内的临时路径，用完删除。

### 往已有窗格打命令（`term run`）

```bash
vibeterm term run office/dev-box "bun test" --marker --timeout 120000
vibeterm term run office --ephemeral --stdin --marker
vibeterm term run office/dev-box @script.sh --idle 1500
```

- 把命令打进窗格并回车，收集输出直到静默 `--idle`（默认 800）或 `--timeout`。argv 必须是**一行**；多行用 `--stdin` 或 `@file`，正文先把 CRLF/CR 归一成 LF 并剥尾换行，再作为**一次** bracketed-paste（`ESC[200~` … `ESC[201~`）打进去再 `\r`。JSON/`output` 会丢掉这段 paste 回显：真实 CSI 块、caret 记法（`^[[200~` … `^[[201~`），以及「提示符行尾粘着脚本 / 整行就是脚本行」的 ZLE 回显；短输出（`a` ⊂ `echo a`）不会被剥掉。
- 目标 pane 的 `currentCommand` 不是 shell（`sh|bash|zsh|fish|dash|ksh|tcsh|login|tmux`；空命令算空闲）时拒绝，退出码 2：「目标 pane 正在运行 \<cmd\>；用 --ephemeral 开新窗口，或用 vibeterm exec」。`ssh` / `sudo` / `su` / `doas` / `docker` / `kubectl` 都算忙。`--force` 跳过。`--ephemeral`：发 `TMUX_CREATE_WINDOW_DETACHED`（`new-window -d`），等新 pane 吐出第一帧并静默 `--idle`（上限 `--timeout`）后再打命令，然后无论成功、marker 超时、socket 断开还是 Ctrl-C 都会尝试 `close-window`；关闭失败在 stderr 警告窗口名。旧节点不认识该 kind 时退出码 5：「该节点版本过旧，不支持 --ephemeral」。
- `--json` 或 stdout 非 TTY（agent 默认 JSON）时，`[borsh-client] State: …` 等连接诊断不出现在 stderr；人读 TTY 模式仍打印。
- 只写节点名（没有 `/device`）：当前 node 上没有这台设备、但名字是 mesh 节点时，用该节点第一台 local 设备，人读模式 stderr 打印选了哪台。
- stdout 不是 TTY 且未给 `--json` 时按 `--json` 输出（agent 默认）；`--no-json` 退出。
- `--marker`、8 MiB 上限、退出码语义与原来相同。窗格仍是共享 TTY，debconf/needrestart 会吞哨兵——那种场景用 `exec`。

**`term run` 是尽力而为的**：输出里可能混进提示符。长跑流式命令不要用 `run`。要 `ssh host cmd` 那种语义，用 `exec`。

### 看当前画面

```bash
vibeterm term capture office/dev-box --strip-ansi
vibeterm term capture office/dev-box --wait-idle 500 --history 32768 --json
```

- 默认把画面的原始字节写 stdout（颜色保留）；`--strip-ansi` 洗成纯文本；`--raw` 是原始字节且不补结尾换行。
- `--wait-idle <ms>`：先等窗格安静下来再取，适合「刚发了个按键，等界面画完」。
- `--history <字节>`：额外取一页回滚。
- `--json` 形状：`{"pane","paneEpoch","seq","screen":"<base64>","text":"…"}`，给了 `--history` 再多一个 `"history":{"screen","text"}`。
- 洗白只是个简化实现（会执行 CR / 退格 / 制表位 / 清行 / 绝对列，不执行绝对**行**定位），全屏 TUI（vim、top）的纯文本结果会有出入；这种情况直接看 `screen` 的原始字节更可靠。

### 发按键

```bash
vibeterm term send office/dev-box "npm run dev" Enter
vibeterm term send office/dev-box C-c
vibeterm term send office/dev-box --hex 1b5b41            # Up
echo -n "$PATCH" | vibeterm term send office/dev-box --stdin
```

按键名与 `tmux send-keys` 一致：`Enter` `Escape` `Tab` `Space` `BSpace` `Up`/`Down`/`Left`/`Right` `Home` `End` `PageUp`/`PageDown` `F1`–`F12`，加 `C-` / `M-` / `S-` 前缀。认不出的词按字面文本发；`--literal` 则每个词都按字面发。

发进去的内容必须是合法 UTF-8（wire 上就是 UTF-8 文本），`--hex` 的字节也一样。

### 一个典型排障回合

```bash
vibeterm tmux ls prod-1/app                                  # 看有哪些窗口
vibeterm term run prod-1/app:logs "journalctl -u vibeterm -n 50" --marker --json
vibeterm term send prod-1/app:logs "tail -f /var/log/app.log" Enter
sleep 5
vibeterm term capture prod-1/app:logs --strip-ansi
vibeterm term send prod-1/app:logs C-c
```

第 2 行用了 `--marker`：它会在输出安静之后单独补一行哨兵，因此既能确认命令真的跑完，也能拿到退出码；第 3 行是长跑的流式命令，只能 `send` + `capture`，不能 `run`。

## Agent 会话

`vibeterm agent` 对齐 GUI Agent 面板与 `/api/agent/**`。`--node` 选会话所在网关（默认 entry），不要写进 create body 的 `nodeId`（那会被当成远端 pane 去签 grant）。

```bash
vibeterm agent ls
vibeterm agent show <id>
vibeterm agent new --device <id> --pane <id> [--provider --model --write-mode confirm|auto] [--title] [--origin-title "<pane title>"]
vibeterm agent rm <id> [--yes]
vibeterm agent rename <id> <title>
vibeterm agent send <id> [--stdin] "<text>"
vibeterm agent steer <id> "<text>"
vibeterm agent queue ls <session>
vibeterm agent queue edit <session> <item> [--stdin] "<text>"
vibeterm agent queue rm <session> <item>
vibeterm agent stop <id>
vibeterm agent confirm <id> approve|deny [--reason]
vibeterm agent confirmations ls <session>
vibeterm agent model <id> --provider <p> --model <m>
vibeterm agent set <id> --write-mode confirm|auto
vibeterm agent set <id> --allow-control-chars on|off
vibeterm agent set <id> --pane %N
```

`new` 未给 `--write-mode` 时默认 `confirm`。`--title` 在创建后再 `PATCH {title}`（创建体没有 title，网关固定 `New Session`）；`--origin-title` 进 POST body 的 `originPaneTitle`。`set --pane` 可与 write-mode / allow-control-chars 同发。`confirmations ls` 打 `GET /api/agent/sessions/:id/confirmations`。`queue edit|rm` 语法收 `<session> <item>`，请求只按 item id。`send --stdin` 与 `term send` 相同：读完 stdin，去掉尾换行。`confirm` 遇 409 打 `{result:"conflict"}`。`--json` 打网关信封（`show` 为 `{session, messages}`）。

## 主机信息

```bash
vibeterm system info
vibeterm system info --node office --json
```

合并 `GET /api/system/info` 与 `GET /api/system/facts`（可经 `/n/<id>/` 转发）。人读为 `key  value` 行：os/arch/kernel、cpu、mem、disk /、disk `$HOME`、tmux、docker、deployment、memory profile、version。`nodes show` 仍只展示 mesh/reach，不带 RAM/磁盘。

## 节点管理

```bash
vibeterm nodes ls
vibeterm nodes show <node>
vibeterm nodes pause <node>
vibeterm nodes resume <node>
vibeterm nodes relay ls
vibeterm nodes relay password [<url>] [--json]
vibeterm nodes relay password set <url> (--password <v> | --password-stdin | --password-file <p>) [--current <v>|--current-stdin] [--kick|--keep] [--yes]
vibeterm nodes relay switch <url>
vibeterm nodes relay unpin [--node <n>]
vibeterm nodes relay rm <url> --yes
vibeterm nodes relay readmit --yes
vibeterm nodes ports <node> [--probe]
vibeterm nodes upgrade cancel <node> --yes
vibeterm nodes upgrade --ids a,b,c [--version]
vibeterm nodes op clear <node>
vibeterm nodes enroll --name studio
vibeterm nodes enroll --password
vibeterm nodes allow <node>
vibeterm nodes meta-key admit <node-id>
vibeterm nodes meta-key rotate [--exclude <node>...]
vibeterm nodes revoke <node> --yes
```

`pause` / `resume` 打当前 entry 的 `POST /api/mesh/nodes/:id/pause|resume`（本机偏好，幂等）。本机 → `cannot pause this machine (CANNOT_PAUSE_SELF)`。`ls` 列为 NAME ID STATE LAST SEEN LOGIN REACH VERSION ADDRESS PAUSED RTT：

| 列 | 含义 |
| --- | --- |
| STATE | `online` 在线、`offline` 离线、`pending` 待准入（尚未加入 mesh） |
| LAST SEEN | 在线为 `now`；离线为距最近一次在线的时间（`5m ago` / `3h ago` / `2d ago`），未知为 `-` |
| LOGIN | 本 CLI 是否持有该节点的凭据：`session` 有效登录会话；`token` 无会话但存有有效访问令牌；`-` 都没有。只表示本地凭据，不代表节点可用——未登录的在线节点同样可达，离线节点即使有会话也不可达 |

ADDRESS 与管理页地址列同一套推导（live `peerAddress` → 广告 endpoint → 中继 host）。REACH 仍是机器 token：`lan/dc`、`wan/ws-secure` 或 `relay`（self / 离线 / pending 为 `-`）。`--json` 每行带 `state`、`login`、`status`（`admitted` / `pending`）、`paused`、`lastSeenAt`、`address`；`nodes show` 逐行打印 `state`、`last seen`、`login`、`address` 等字段（离线时 `last seen` 附绝对时间）。`upgrade --all` 跳过 paused 行（行内单台升级仍可）。`--ids` 与 `--all` 互斥，过滤规则同 `--all`（online、已登录、版本低于 latest、非 paused），隐含 `--wait`。`--version <ver>` 写入 POST body，网关必须是已发布且带 CLI tarball 的 tag，否则 400 `RELEASE_NOT_FOUND`；缺省仍走 latest。失败行 ERROR 列原文展示聚合投递串（如 `github(node): slow 12KB/3s; push: timeout; github(node, forced): fetch failed`）。`upgrade cancel` 打 `DELETE /api/mesh/nodes/:id/upgrade`，非 TTY 必须 `--yes`。`op clear` 打 `DELETE /api/mesh/nodes/:id/operation` 清失败长事务。`ports` 打印 `MeshNode.ports[]`；`--probe` 先 `POST …/ports/probe`。

`nodes relay ls` 是客户端租户侧 `GET /api/mesh/relay/status`（表头对齐本机 `relay list`，多一列 ATTACHED）；人读在表后再打配额行 `quota <url>: nodes u/N  streams u/N  bandwidth u/N KB/s  max-file N MB`（未设限为 `∞`，缺用量为 `-`）；`--json` 仍是网关原样（配额在 payload 里）。本机运维 `vibeterm relay list` 仍打本机回环。写配额走本机 `vibeterm relay quota`，不要和租户侧 `ls` 搞混。`relay password` 读 / 改**加入密码**（`GET/POST /api/mesh/relay/password`，默认 URL 为当前已挂上的中继；未挂退出码 4）。`set` 必须给 `--password` / `--password-stdin` / `--password-file` / `VIBETERM_RELAY_JOIN_PASSWORD` 之一（租户路径不能 `--clear` 清口令，清除只走中继机 `vibeterm relay passwd --clear`）；默认 `--keep`，`--kick` 会踢掉已用旧密码加入的成员。`--kick` 非 TTY 必须 `--yes`。最短 8 位。`set` 遇 429 `RELAY_RATE_LIMITED` 时人读 `rate limited (RELAY_RATE_LIMITED); retry after Ns`（`retryAfterMs` 向上取整到秒，不足 1 s 按 1 s）。这与本机运维 `vibeterm relay passwd`（管理员改中继机密码）不是同一条命令。`relay switch` 不签 keylog（本机换上行，并写入 `preferredUrl` 固定主中继）。`relay unpin` 清掉固定（`POST /api/mesh/relay/unpin`，honours 全局 `--node`），人读打印 `unpinned` 或 `nothing pinned`。`relay rm` / `readmit` 要签名。最后一条中继回 `RELAY_LAST`，提示走本机 `relay leave`。`vibeterm relay enroll <url>` 是追加，不是替换；最多 `16` 条中继（`RELAY_RECORD_MAX_RELAYS`）。主中继由自动优选选出，除非用户 `switch` 固定。

签名操作（`enroll` 默认路径、`allow` 的接纳、`revoke`、`meta-key`、`relay rm` / `readmit`、`rename`）用账户密码派生根钥，与网页端同一条 key-log：TTY 下隐藏输入，非交互用 `VIBETERM_PASSWORD`。成功以 `ok === true` 为准；响应里的 `hubAck` 是遗留字段（成功时恒为 `true`），客户端不得再把它当中继 fan-out 的依据，fan-out 看 `relayAck`。查询串 `POST /api/auth/keylog?hub=sync` 的名字同样冻结。

CLI 用 `GET /api/mesh/relay/status` 的 `mode` 区分是否已接中继（`RelayUplinkMode`：`'relay' | 'none'`）：

- **`mode: 'none'`**（未接入中继）：`enroll` / 需要中继材料的命令报 `NODE_NOT_ON_RELAY`，提示 `vibeterm relay join <url> --token <r3> or vibeterm relay join <url> --tenant <id> --password`。
- **`mode: 'relay'`**：`enroll` 打 `/api/mesh/relay/join-material` 与 `POST /api/mesh/relay/enrollments`，打印 `r3.` 加入码。网页与 CLI `nodes enroll` 打印的命令都走 `VIBETERM_RELAY_JOIN_TOKEN='r3.…' vibeterm relay join <url> [--name <name>]`（令牌不进 argv；`vibeterm relay join` 接受位置参数 URL 加该环境变量）。`enroll --password` 仍是开关（不取值）：只打印 `vibeterm relay join <url> --tenant <id> --password`，不会把后面的 `--name` 当口令吃掉；`<url>` 与 `<id>` 取自 status 里同一台中继（当前主中继），租户编号每台中继各不相同。`r3.` 加入码把这台主中继排在最前，其余按原顺序。`rename` 走 keylog `rename-node`。`meta-key admit <node>` 把当前世代的 `K_meta` 封装给该节点（网页端 admit 之后那条常漏掉的补发）；`meta-key rotate` 换新世代，`--exclude` 可重复或逗号分隔。`--json` 形状 `{ op, epoch, seq }`。
- `allow <node>`：若节点已在 `pendingMemberIds`（已接纳但解不开状态块），补 `meta-key`；否则打开该节点的公网域名访问。网页在别的标签页生成的加入码，证书材料只在那次浏览器会话里，CLI 签不出 `admit-node`——那种情况请用 `meta-key admit`。

`vibeterm relay list [--json]` 打印本机的上级链路：`mode` / 元数据密钥世代 / 经中继可见的对端数（所有中继的并集），
接着是中继表，列为 `PRI URL TENANT ROLE STATE RTT PEERS TURN NOTE`——`TENANT` 是该中继自己的租户编号（每台中继各不相同；旧网关的行不带它，此时改为表前一行 `tenant: <id>`），`ROLE` 是 `primary`（写记录、出名册的那台）/ `secondary` / `-`（未连接），
`RTT` 是该条 uplink 自己的心跳时延，`PEERS` 是该中继上在线的对端数，`TURN` 是它下发的 TURN 地址并带归因：本机 ok 且有 members → `(ok, N/M)`；本机 fail 且有 members → `(down, N/M nodes ok)`；本机 fail 无 members → `(down)`。
该行有 `pathBestMs` 时在 `RTT` 后多一列 `BEST`（已知最佳路径 RTT，毫秒）。payload 带 `autoSelect` 时再加 `AUTO`（`auto` / `pinned` / `-`）与 `SCORE`（自动优选打分，越小越好，毫秒；样本不足为 `-`）。`GET /api/mesh/relay/status` 行可选 `pathBestMs` / `reraces`（缺省兼容 2.3.1；`reraces` 为 0 时不下发）、`pinned` / `autoSelected` / `score`，payload 可选 `preferredUrl` / `autoSelect`。`--json` 打 `raw`，新字段原样出去。
`vibeterm relay unpin [--json]` 清掉手动固定的主中继，人读为 `unpinned` 或 `nothing pinned`。
中继自签 CA 轮换后，成员用 `vibeterm relay trust refresh <url> --fingerprint <sha256-spki-hex>` 重新钉扎（先无校验下载 `/api/tls/ca.crt`，核对 SHA-256 SPKI 指纹，再写入 `relay_ca_pins`）。已加入的节点也可 `vibeterm relay join <url> --tenant <id> --password --ca-fingerprint <hex>`（rekey 路径会保存指纹）。
配了多条中继时另有一行 `multi-attach: yes`。打本机回环时先免密读，401 才要登录。路径采样语义见 [路径优选](../architecture/path-selection.md)。中继机本地看用量用 `vibeterm relay metrics [--members] [--json]`。

## 文件拷贝

```bash
vibeterm cp ./patch.diff office:tmp/patch.diff
vibeterm cp office:/srv/app/dist ./dist -r
```

语法与 scp 一致：冒号前不含 `/` 的是远端 `<node>:<path>`，其余一律是本机路径（`dir`、`a/b`、`./x`、`~/x`、绝对路径、`C:\x` 均为本机）；两端都在本机时请用系统 `cp`。`-r` / `-R` 递归（`-rp` 这类组合里的 `p` 被忽略，其余短旗标不支持）。**同名冲突默认覆盖**，`--on-conflict skip|rename` 改策略（`rename` 仅限本机 ↔ 节点，node ↔ node 只支持 `overwrite|skip`），`--fail-on-skip` 让有条目被跳过时退出码为 1。

远端路径 `<node>:<path>`，`<node>` 是节点名、id，或 `self` / `local` / `.`（入口节点）：

| 写法 | 含义 |
| --- | --- |
| `<node>:` | 节点的 home 目录 |
| `<node>:/abs/path` | 设备上的绝对路径，须位于某个已启用的文件根内（取最长前缀的根）；节点没有用户启用的根且未指定 `--device` 时，落到整个文件系统（`fs-root`） |
| `<node>:rel/path` | 相对 home；首段恰为文件根 id 或名称时按该根解析（旧写法 `<node>:<root>/<rel>`、`office:home/tmp/x` 仍可用） |
| `<rootId>:<rel>`、`fs-root:<rel>`、`home-root:<rel>` | 入口节点上的旧式根写法 |

不在任何文件根内的绝对路径会被拒绝：在设置里添加文件根，或改用 `rsync -e 'vibeterm rsh'` / `scp -S vibeterm-rsh` 访问任意路径。`home` 是节点上的虚拟根（id `home-root`，路径为该节点 `$HOME`），由 `GET /api/files/roots` 下发且带 `virtual: true`，无需先 `files roots add`；用户自建了展示名为 `home` 的启用根时，用户根优先。默认复制到节点的首个 `local` 设备，多设备用 `--device <id|name>`（node ↔ node 不支持）。

`--json` 时 stdout 为 NDJSON。`type=progress` 带 `ratePerSec`（number 或 null）、`etaSec`（number 或 null）、`file`（当前 relPath 或 basename，未知为 null）。进度默认只在 TTY 的 stderr 显示（`--progress` / `--no-progress`）。出现错误或目录列表被截断退出码为 1；SIGINT / SIGTERM 退出码 130，并先清理进行中的上传 / 下载会话；会话丢失 3。`vibeterm cp jobs ls|cancel <id>` 管理 node ↔ node 的传输任务。

目标节点返回 `rsync_missing_local`（HTTP 502，或 upload commit / download prepare 的 NDJSON `error`）时退出 5，提示「目标节点未安装 rsync（本地设备已无需 rsync；SSH 设备请在该节点安装 rsync）」。本地设备的浏览与拷贝已不再依赖 rsync；SSH 设备仍需在该节点安装 rsync。

浏览与建目录走 `vibeterm files`：

```bash
vibeterm files mkdir office:home/tmp/new [--recursive]
vibeterm files roots set <id|name> --path /abs [--enabled on|off]
vibeterm files roots enable <id|name>
vibeterm files roots disable <id|name>
vibeterm files browse --device <id> --path <p> [--hidden]
```

`roots set` 的 `--path` 必须是绝对路径；可选 `--enabled on|off`。`roots add --enabled` 现在必须带 `on|off`（不再是布尔开关）；`--disabled` 仍可用。`--device` / `--path` 对 `browse` 都必填。`--json`：`mkdir` 为 `{ node, rootId, path, created }`；`roots set` / enable 为 `{ root }`；`browse` 为 `{ node, deviceId, path, parent, entries, truncated }`。

## 设备

```bash
vibeterm devices connect <device> [--once]
vibeterm devices disconnect <device>
vibeterm devices folders rename <id> --name <n>
vibeterm devices folders reset [--yes]
```

`devices connect` 向本条 CLI WebSocket 发 `connect-device`，等到 `device-connected` 或第一份 `metadata-snapshot` 后默认**一直持有**这条连接（像 GUI 页签），直到 Ctrl-C / SIGTERM 或 socket 断开；`--once` 只确认一次就退出。网关在最后一个客户端离开约 5 s 后释放设备运行时，所以给后续 `tmux` / `term` 预热时不要加 `--once`。`devices disconnect` 只向**本条** CLI WebSocket 发 `disconnect-device` 并等 `device-disconnected`，**不先** `connect-device`。两者都不会拆掉 GUI 或其他客户端已经连上的设备。`folders reset` 非 TTY 必须 `--yes`。

## 端口映射与转发

```bash
vibeterm port map 8080 office:127.0.0.1:8080     # 把 office 上的 8080 映到本机
```

监听节点和目标节点必须是两台不同的机器（含 `self` 与它自己的 mesh id）。网关没有同节点短路，self→self 的映射会显示 `listening`，但连上去每条都 `bad_signature`。

`vibeterm forward` 是 `ssh -L` / `-R` 的等价写法，建立在端口映射之上，两端节点都不用改 sshd 配置：

```bash
vibeterm forward -L 15432:127.0.0.1:5432 db-node         # 本机 15432 → db-node 上的 5432
vibeterm forward -R 8080:127.0.0.1:3000 edge --persist   # edge 的 8080 → 本机 3000，常驻
vibeterm forward -L 8080:127.0.0.1:80 -R 9000:127.0.0.1:9000 lab
```

- `-L [bind:]port:host:hostport`：入口节点（本机）监听 `port`，流量由 `<node>` 去连 `host:hostport`。`-R` 相反：在 `<node>` 上监听 `port`，由入口节点去连 `host:hostport`。`bind` 缺省 `127.0.0.1`，`*` 等同 `0.0.0.0`，IPv6 写 `[::1]`；`-L` / `-R` 可重复。入口节点自身不能作为 `<node>`。
- 默认前台运行：建立后保持，每 30 秒巡检映射状态，异常与恢复各提示一次，Ctrl-C 撤销全部转发后退出（清理时再按一次放弃等待，退出码 130）。`--persist` 建立持久映射后立即退出，由网关负责保活（重启、链路断开后自动恢复），名称缺省 `fwd:<L|R><port>`，可用 `--name` 指定，之后用 `vibeterm port ls` / `port rm <id>` 管理（`-R` 的映射在 `<node>` 上，加 `--on <node>`）。
- 授权在目标节点完成：每条转发都会在目标节点登记一条放行，只允许来源节点访问该 `host:hostport`，其余地址一律拒绝，等价 sshd 的 `PermitOpen` / `PermitListen`。无人值守时用 `forward` 作用域的访问令牌调用（见 `token`）。
- 前台转发的映射名为 `fwd:<进程号>:<L|R><端口>`；进程被强杀后遗留的映射，会在下次用同样的端口与目标重建时自动清理。


## 设置

客户端 `vibeterm settings` 经 HTTP / keylog 读写网关，与网页端同一安全边界。改密 / TOTP / 删 passkey 只走根钥签名（CLI 无 WebAuthn）。

```bash
vibeterm settings passwd [--full-reset]
vibeterm settings totp enable|disable [--yes]
vibeterm settings passkey ls
vibeterm settings passkey rm <id> [--yes]
vibeterm settings local-auth bootstrap --user <u>
vibeterm settings local-auth set on|off
vibeterm settings local direct [--node <id>]
vibeterm settings system update-check
vibeterm settings mesh route-mode get
vibeterm settings mesh route-mode set auto|direct|relay
vibeterm settings mesh proxy get
vibeterm settings mesh proxy set direct|system
vibeterm settings memory get
vibeterm settings memory set [--enabled on|off] [--high <MB>] [--max <MB>] [--swap-max <MB>] [--interval <sec>]
vibeterm settings notifications mesh get
vibeterm settings notifications mesh set on|off
vibeterm settings llm providers enable|disable <id>
vibeterm settings llm providers models <id> --manual a,b --disable c,d
vibeterm settings llm default --provider <id> --model <id>
vibeterm settings llm search set none|tavily|brave
vibeterm settings tls set --mode none|external|selfsigned|acme …
vibeterm settings tunnel set_access_mode --access-mode none|login|cloudflare
vibeterm settings tunnel set_access_credentials --api-token-stdin --account-id <id>
vibeterm settings tunnel configure_access --rule email:x --rule domain:y [--hostname]
vibeterm settings tunnel remove --yes
vibeterm settings shortcuts add --label <n> --keys "<seq>"
vibeterm settings shortcuts rm <id|label>
vibeterm settings shortcuts order --ids a,b,c
vibeterm settings shortcuts use-icons on|off
vibeterm settings telegram ls|add|edit|rm
vibeterm settings telegram chats ls <bot>
vibeterm settings telegram chats approve|test|rm <bot> <chat>
vibeterm settings weixin ls|add
vibeterm settings weixin edit|rm|test <account>
vibeterm settings weixin login start|status <account>
vibeterm settings weixin users ls <account>
vibeterm settings weixin users approve <account> <user>
```

- `passwd`：当前密码 `VIBETERM_PASSWORD` 或隐藏 prompt；新密码 `--new-password*` / `VIBETERM_NEW_PASSWORD` 或 TTY 双次确认。新密码须满足账号密码强度规则（至少 12 位，不能是连续、重复字符、常见密码或包含用户名，见 [登录面安全 §1.1](../security/login-security.md)），不满足时在签名前以退出码 2 拒绝。默认 `rotate-root-keep`；`--full-reset` 写 `rotate-root`（非 TTY 要 `--yes`）。两种方式都会吊销全部会话、访问令牌、窗格授权与终端分享；成功后打印一行说明（中文「已撤销全部登录会话、访问令牌、终端分享与窗格授权」，语言跟随 `VIBETERM_CLI_LANG` / `LANG`）。随后 CLI 自动用新密码重新登录入口与名单内其余节点（流程同 `login`；开了两步验证时验证码取 `VIBETERM_TOTP`，TTY 下提示输入）；名册节点若尚未收到 `rotate-root-keep` 会拒绝新委托，CLI 在约 6 秒内重试 3 次再告警。`--json` 输出在改密结果上多 `relogin` 数组与 `cascadeNotice`。重新登录失败时改密仍已生效，退出码 1，按提示手动 `vibeterm login`。
- `totp enable` 打印 secret + otpauth，用 `--code` / `VIBETERM_TOTP` 本地校验后再 `set-totp`。TTY 里码不对就用**同一条** secret 再问一次，Ctrl-C 中止。非 TTY 失败时，提示带上 `--totp-secret <刚打印的 secret>` 重跑，二维码才仍然有效。`totp disable` 非 TTY 必须 `--yes`。
- `passkey ls` 人类输出带「注册只能在浏览器」hint。
- `mesh route-mode get|set`：读写本机选路模式（`auto` / `direct` / `relay`），打 `GET/PUT /api/settings/mesh-route`。非法值用法错误。语义见 [mesh 运维「延迟优化」](./mesh-operations.md) 与 [路径优选](../architecture/path-selection.md)。
- `mesh proxy get|set`：读写本机 mesh / 中继 / 对端出站代理（`direct` / `system`，缺省 `direct`），打 `GET/PUT /api/settings/mesh-proxy`。非法值用法错误。语义见 [mesh 运维「出站代理」](./mesh-operations.md)。
- `memory get|set`：读写该节点的窗口内存限额（`GET/PUT /api/settings/window-memory`）。`set` 先 GET 再按旗标合并，整包 PUT；MB 为整数 `0…1048576`，周期 2–60 秒，软限额不得大于硬限额（两者都非 0 时）。尊重 `--node`。口径见 [窗口内存限额](./window-memory-limits.md)。
- `notifications mesh set`：先签 `notification-sink`（需 `VIBETERM_PASSWORD`，`POST /api/auth/keylog?hub=sync`；查询名冻结），记录未落地（`ok !== true` 或 `hubAck === false`）则不 PUT；成功后再 `PUT /api/notifications/mesh {enabled}`。见 [多节点通知汇聚](../architecture/mesh-notification-sink.md)。
- `llm providers enable|disable`：`PATCH {enabled}`。`models` 全量覆盖 `manualModels` / `disabledModels`（`--clear-manual` / `--clear-disabled` 写成空数组；与 `--manual` / `--disable` 互斥）。`default` 要同时给 `--provider` 与 `--model`。`search set` 的密钥走 `--tavily-key*` / `--brave-key*` / `VIBETERM_TAVILY_API_KEY` / `VIBETERM_BRAVE_API_KEY`（argv 警告）；`--clear-keys` 把两把 key 写成空串。
- `tls set`：`--mode none|external|selfsigned|acme`。selfsigned 要 `--sans`（缺省 `--port 9443`、`--bind-host 0.0.0.0`）；acme 要 `--domain` `--email`，`--challenge http-01|dns-01`（缺省 http-01），dns-01 再加 `--dns-provider cloudflare|dnspod` 与 `--dns-token*` / `VIBETERM_TLS_DNS_TOKEN`（dnspod 还要 `--dns-secret-id`）。凭证省略则沿用已存。仅 `--body` 时不要求其它旗标。`mode: none` 或 `trustProxy: true` 非 TTY 必须 `--yes`。字段契约见 [HTTPS 与 ACME](./https-and-acme.md)。
- `tunnel`：`set_access_mode --access-mode none|login|cloudflare`；`set_access_credentials` 要 `--api-token*` / `VIBETERM_TUNNEL_API_TOKEN` 与 `--account-id`；`configure_access --rule email:<addr> --rule domain:<name>`（`domain:` 写成 `email_domain`），先 `GET /api/tunnel/status`，仅 `mode=off` 时带 `--hostname`。`remove` / `remove_access` / `clear_access_credentials` 非 TTY 必须 `--yes`。`--trust-proxy on` 同样要 `--yes`。
- `shortcuts add --label --keys`（`\t` / `\x1b` 等同 GUI 转义）；`--icon paste|toggleKeyboard|newAgentSession|scrollToBottom` 加 action 项。`rm` 收 id 或唯一 label。`order --ids` 未列出的项保持相对顺序接到后面。`use-icons on|off`。`set --body` 仍可用。
- `local-auth` 与 `local direct` 走 `jsonSelf`，尊重 `--node`；远端若非本机回 `403 LOCAL_ONLY`。`local status` / `leave` 仍只打 entry。
- telegram token 用 `--token*` / `VIBETERM_TELEGRAM_TOKEN`。复杂体一律 `--body <json>|@file`，覆盖旗标。

与本机运维 `vibeterm user passwd|totp` 的对照见 [mesh 运维「账号安全」](./mesh-operations.md)。

## 终端分享

```bash
vibeterm share create laptop:build                 # 窗口名；也可 laptop:@1 或 --window-id @1
vibeterm share create self/laptop:smoke --origin https://vt.example.com
vibeterm share rm <id> --yes
vibeterm share log <id> [--after N] [--limit N] [--all]
vibeterm share replay <id> [--pane %id] [--speed 1|2|4] [--from <ms>]
vibeterm share settings get
vibeterm share settings set --record-logs on|off --retention-days N --log-max-mb N --origin auto|<url> [--body]
```

`create` 会先连上设备、等会话树变热，再把窗口名/序号收成 `@id`（冷启动直接 POST 会 404）。未给 `--origin` 时用 `GET /api/share/origins` 的推荐地址（须在候选里）或第一个候选，并在 stderr 打印实际使用的 origin。口令可省略（与网页端一样自动生成），也可 `--password-stdin` / `VIBETERM_SHARE_PASSWORD`。非 TTY 下 `rm` 必须 `--yes`。`settings set` 先校验旗标 / `--body`，再 GET 当前四字段（`recordLogs`、`logRetentionDays`、`logMaxBytes`、`defaultOrigin`），旗标覆盖、`--body` 最后覆盖后 PUT 全量。`--log-max-mb N` → `N * 1024 * 1024`（1–1024）；`--retention-days` 0–3650；`--origin auto` → `null`，其它 URL 收敛成 `url.origin`。无旗标且无 `--body` 仍是用法错误（不打 GET）。

`log` 打 `GET /api/share/:id/log` 的一页；人读每行 `ts pane kind size`。`--all` 跟随 `nextAfter` 直到耗尽（`truncated` 只在 stderr 警告，不是停页条件）。`--json` 无 `--all` 时仍是网关那一页；`--json --all` 为条目数组。`replay` 始终拉全量日志，默认 pane 是录像里出现的第一个；非法 `--pane` 会列出候选。TTY 上按时间间隔回放 VT（`--speed 0` 不等待）；非 TTY 必须 `--json` 或 `--speed 0`。TTY 回放会丢掉 OSC 52（剪贴板）、CSI 设备查询（`n` / `c` / `$p`）和 DCS / APC / PM / SOS，保留 SGR、光标、擦除、备用屏与 OSC 0/1/2 标题。Ctrl-C / SIGTERM 总会把备用屏、光标、鼠标与 bracketed-paste 模式复位；正常结束仅在回放里进过这些模式时复位。`--json` 形状 `{ panes:[{paneId, cols, rows, chunks}], durationMs, entries }`。Ctrl-C 退出码 130。

## Watch 规则

```bash
vibeterm watch rules ls --device <id> --pane <id>
vibeterm watch rules add --name <n> --device <id> --pane <id> --trigger-type match|unchanged|llm [--pattern] [--body]
vibeterm watch rules edit <id> --extract-group N --confirm-with-llm on|off --summarize-with-llm on|off --provider-id <id> --model-id <id>
vibeterm watch rules state <id> [on|off]
```

`add` / `edit` 还收 `--extract-group N`（含 `0`）、`--confirm-with-llm on|off`、`--summarize-with-llm on|off`、`--provider-id` / `--model-id`（空串写成 `null`；清空 provider 且未给 model 时一并清 model）。只提交给出的字段（PATCH 语义），不按 GUI 全量草稿重建。`--body` 仍覆盖旗标。字段与 GUI watch 草稿及 [Watch 屏幕监控](../architecture/watch-monitor.md) 的 LLM 介入点同一套。

## 安全说明

- **边界与网页端完全一致**。CLI 没有任何「本机特权」：它拿的是和浏览器一样的会话 cookie（或收窄 scope 的访问令牌），能做的事一条不多。访问别的节点走 entry 的 `/n/<nodeId>/…` 转发并带**那个节点自己的**会话，和网页端一模一样；CLI 从不使用本机节点的 mesh 身份、数据库或主密钥去碰别的机器。
- **会话随时可撤销**。`vibeterm logout` 会让服务端撤销该账号的会话，等同于网页端退出登录，并清掉本地 sid 与会话私钥。v2 会话文件含会话私钥，拿到它等于拿到完整会话能力（不只是 cookie）；真要止血就 `logout`，必要时再在网页端改密码。无人值守的 agent / CI 不要共用会话文件，改用按 scope 授权、可吊销的[访问令牌](../security/access-tokens.md)（`vibeterm token`）；`$VIBETERM_SESSION_FILE` 只换路径、不缩小权限（见 [KI-16](../known-issues.md)）。
- **窗格是共享的**。`term send` / `term run` 打进去的字符和真人敲的没有区别，会被同一个窗格的其他观看者看到，也会进 shell 历史。别把口令、令牌当按键发；要传密钥用 `vibeterm cp`。
- **`term run` 会执行任意命令**。给 AI agent 用之前想清楚它能碰到哪些节点——权限就是那个账号的权限。需要收紧就为它单独建账号 / 单独的节点授权，而不是共用管理员会话。
- 非交互场景把密码放 `VIBETERM_PASSWORD`、TOTP 放 `VIBETERM_TOTP`，不要写进命令行参数（会进 shell 历史与进程列表）。令牌 secret 同理：用 `token add … -` 从 stdin 读，别放在参数里；令牌文件 `tokens.json` 与会话文件一样是完整凭据（0600，group/world 可读会拒绝）。
- `exec` / `rsh` 以节点服务用户的身份跑命令，`exec` 作用域的令牌等同于该账号在节点上的 shell；签发时只给需要的 scope，并设置较短的有效期。

## 排障

| 现象 | 原因与处置 |
| --- | --- |
| 退出码 3 | 会话过期或没登录：`vibeterm login`（跨节点加 `--node`） |
| 退出码 4 | node / device / 窗口 / 窗格不存在：`vibeterm nodes ls`、`vibeterm devices ls`、`vibeterm tmux ls` 逐层确认 |
| 退出码 5 | 连不上、握手超时，或改动没在 `--timeout` 内落地。`exec` 重连预算用尽（自首次断线起 5 分钟）也是 5；回退到旧接口的 `exec` 在收到 `exit` 前被掐断为 `EXEC_STREAM_CLOSED` |
| `rsh` 退出码 255 | vibeterm 一侧失败（认证、网络、找不到目标），原因在 stderr 的 `vibeterm rsh: …`；远端命令自己的退出码原样透传 |
| `TOKEN_SCOPE`（403） | 令牌的 scope 不含该请求（`exec` / `files` / `forward`），或在用令牌管理令牌；换会话登录，或重新签发带该 scope 的令牌 |
| 提示「目标节点版本过旧」 | 目标节点没有 exec 通道，已回退到兼容接口；`-t`、登录 shell、超过约 740 KiB 的 stdin 在兼容模式下不可用，升级该节点 |
| `attach` 退出码 2 | 当前不是交互终端：脚本里请用 `term run|send|capture` |
| `run` 的输出里混着提示符 | 见上面的「尽力而为」说明，加 `--marker` |
| `run` 退出码 1、`reason` 是 timeout / truncated | 输出没收全：加大 `--timeout`、缩小输出，或明确接受半截结果时加 `--allow-timeout` |
| 版本太旧被 1002 关掉 | CLI 与网关都要 ≥ 1.1.23（canonical v1.1 版本门），升级两端 |

每条命令都有 `--help`，`--json` 的形状写在各自的用法里。没被包成命令组的接口一律可以用 `vibeterm api <METHOD> <path>` 直接打。
