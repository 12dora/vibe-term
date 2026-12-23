export const zhCN: Record<string, string> = {
  'tls.reset.warning':
    '此操作将直接删除全部本机 TLS 证书、私钥、ACME 账户及 DNS 凭据，无需解密旧材料。请先停止服务；之后须重新配置 HTTPS，新 CA 需要逐台更新成员的信任固定值。',
  'tls.reset.done': 'TLS 配置已清除。请启动服务，通过本地 HTTP 登录并重新配置 HTTPS。',
  'mesh.reset.warning': '此操作将清除所有通行密钥和 TOTP、撤销全部会话，并清空中继密封包。',
  'mesh.reset.confirm': '输入 yes 以继续',
  'mesh.reset.requiresYes': '非交互模式必须显式传入 --yes。',
  'mesh.reset.cancelled': '操作已取消。',
  'mesh.identity.warning':
    '此操作将更换本机节点身份、清除中继连接密钥与节点缓存，并撤销本机会话。保留账户凭据；完成后须重新加入中继。',
  'mesh.identity.done':
    '节点身份已重建：{{nodeId}}。请重新加入中继，然后重启服务；若 TLS 密钥也已丢失，请重新配置 HTTPS。',
  'mesh.keylog.fork':
    '检测到分叉。不要重放日志；执行 vibeterm mesh reset-root 后重新加入选定的可信链。',
  'mesh.keylog.unknown': '无法确认远端日志头；请启动或恢复本机网关的上行连接后重试。',

  'cli.error.unknownCommand': '未知命令：{{command}}',
  'cli.error.unknownFlag': '未知参数：--{{flag}}',
  'cli.passkey.loginUnavailable':
    '该账户密码登录需要通行密钥（未启用两步验证），命令行无法完成口令登录。请改用网页登录。',
  'cli.passkey.enrollUnavailable':
    '该账户密码登录需要通行密钥（未启用两步验证），命令行无法完成口令注册。请在网页「设置 → 多节点互联 → 节点管理 → 添加 → 生成加入码」后使用加入命令。',
  'cli.passkey.relayUnavailable':
    '该账户密码登录需要通行密钥（未启用两步验证），命令行无法执行中继相关操作。请改用网页「设置 → 多节点互联 → 中继」。',

  'common.cancelled': '已取消。',
  'common.done': '完成。',

  'errors.args.invalidFlag': '参数值非法：--{{flag}}={{value}}',

  'errors.validate.invalidPort': '非法端口：{{value}}',
  'errors.validate.emptyField': '{{field}} 不能为空。',

  'errors.version.invalid': '非法版本号：{{input}}',

  'errors.layout.packageRootNotFound': '无法定位 VibeTerm 包根目录，请确认 dist 产物完整。',
  'errors.layout.runtimeMissing': '未找到 runtime 产物：{{path}}',
  'errors.layout.feMissing': '未找到前端静态资源：{{path}}',
  'errors.layout.drizzleMissing': '未找到网关迁移资源：{{path}}',

  'bun.notFound': '未检测到 Bun，请先安装 Bun 并确保在 PATH 中可用。',
  'bun.versionExecFailed': '无法执行 bun --version，请检查 Bun 安装是否完整。',
  'bun.versionTooLow': 'Bun 版本过低：当前 {{version}}，要求 >= {{minVersion}}',
  'bun.checkFailed': 'Bun 检查失败。',
  'bun.explicitInvalid': '指定的 bun 路径无效或不可执行：{{path}}',
  'bun.unsafePath': 'bun 路径包含 shell 特殊字符，不安全：{{path}}',

  'service.install.unsupportedPlatform': '当前平台不支持自动安装服务：{{platform}}',
  'service.systemd.daemonReloadFailed': 'systemctl daemon-reload 失败：{{detail}}',
  'service.systemd.enableFailed': 'systemctl enable 失败：{{detail}}',
  'service.systemd.restartFailed': 'systemctl restart 失败：{{detail}}',
  'service.systemd.lingerEnabled':
    '已为 {{user}} 启用 systemd linger，登出后服务继续运行（可用 --no-linger 关闭）。',
  'service.systemd.lingerFailed':
    '无法启用 systemd linger，最后一个登录会话退出后服务会停止。请手动执行：{{command}}',
  'service.launchd.bootstrapFailed': 'launchctl bootstrap 失败：{{detail}}',
  'service.status.none': '当前平台未集成服务管理：{{platform}}',
  'service.status.plistMissing': 'plist 不存在',
  'service.hint.systemd': 'systemctl --user status {{serviceName}}',
  'service.hint.launchd': 'launchctl print gui/$(id -u)/com.vibeterm.{{serviceName}}',
  'service.hint.none': '当前平台无服务管理命令',
  'service.hint.openrc': 'rc-service {{serviceName}} status',
  'service.status.openrcNotBooted':
    '已安装 OpenRC，但本系统并非由 OpenRC 引导（常见于容器），无法托管服务。',
  'service.openrc.sudoPrompt': 'OpenRC 服务需以 root 管理，sudo 可能要求输入密码。',
  'service.openrc.sudoRequired':
    '执行「{{command}}」需要 root 权限。请以 root 或 sudo 运行，或加 --no-service。',
  'service.commandFailed': '{{command}} 失败：{{detail}}',
  'service.openrc.unsafePath':
    'OpenRC 服务不支持该路径（仅允许字母、数字和 _ . / : @ + -）：{{path}}',
  'service.openrc.foreignScript': '{{path}} 不是 VibeTerm 写入的，请用 --service-name 换个服务名。',
  'service.openrc.ownedByOther':
    '{{path}} 属于 {{installDir}} 的 VibeTerm 安装，请用 --service-name 换名或加 --force。',
  'service.openrc.refreshSkipped':
    '未刷新 OpenRC 服务文件（需要 sudo），继续启动现有服务：{{detail}}',
  'service.invalidName': '服务名或用户名无效：{{name}}',
  'service.openrc.sudoersSkipped':
    '未能写入 sudoers 规则，之后在网页上升级或重启需要 sudo：{{detail}}',
  'service.openrc.uninstallManual':
    '未能移除 OpenRC 服务（{{detail}}）。请以 root 执行：{{commands}}',

  'service.sudoPasswordRejected': 'sudo 未接受标准输入提供的密码。',
  'service.hint.launchdSystem': 'launchctl print system/com.vibeterm.{{serviceName}}',
  'service.launchd.sudoPrompt': '开机启动的服务需以 root 登记，sudo 可能要求输入密码。',
  'service.launchd.sudoRequired':
    '执行「{{command}}」需要管理员权限。请在可以使用 sudo 的终端重新执行。',
  'service.launchd.daemonMissing':
    '开机启动的服务文件不存在，请在终端执行 vibeterm autostart boot 重新登记。',
  'service.launchd.daemonOutdated':
    '开机启动的服务文件有更新，请在终端执行一次 vibeterm autostart boot。',
  'service.launchd.ownedByOther': '{{path}} 不属于本安装，未做改动。',
  'service.launchd.uninstallManual':
    '未能移除开机启动的服务（{{detail}}）。请在终端执行：{{commands}}',
  'service.launchd.foreignJob': '{{label}}（{{path}}）\n  移除命令：{{commands}}',

  'autostart.mode.boot': '开机启动（无需登录）',
  'autostart.mode.login': '登录后启动',
  'autostart.mode.off': '不自动启动',
  'autostart.status.mode': '启动方式',
  'autostart.status.registered': '已登记',
  'autostart.status.running': '运行中',
  'autostart.status.sudoers': '升级与重启免密',
  'autostart.yes': '是',
  'autostart.no': '否',
  'autostart.done': '启动方式已改为：{{mode}}。',
  'autostart.unchanged': '启动方式已是：{{mode}}，无需改动。',
  'autostart.linux': 'Linux 上服务已随开机启动（systemd linger 或 OpenRC），此设置仅用于 macOS。',
  'autostart.unmanaged': '此安装使用 --no-service，没有可切换的服务。',
  'autostart.notAsRoot': '请以安装 VibeTerm 的用户执行，不要加 sudo；需要时会自动调用 sudo。',
  'autostart.noLoginSession': '当前用户没有登录桌面，无法改为登录后启动。请登录桌面后重试。',
  'autostart.needsSudo':
    '需要 sudo 授权。请在终端执行：{{command}}；无人值守时加 --sudo-stdin 并从标准输入提供密码。',
  'autostart.foreignJobs':
    '另有 launchd 任务在启动此安装，请先移除，或用 --replace <label> 停用：\n{{jobs}}',
  'autostart.restored': '切换失败，已恢复原来的启动方式：{{detail}}',
  'autostart.restoreFailed':
    '切换失败：{{detail}}。恢复原来的启动方式时也出错：{{failures}}。请运行 vibeterm doctor 检查。',

  'init.prompt.dirExistsConfirm': '目录 {{installDir}} 非空，是否仍在此安装（不会删除现有文件）？',
  'init.error.installDirNotEmpty': '安装目录非空：{{installDir}}。如需清空后重装，请加 --force',
  'init.error.alreadyInstalled':
    '{{installDir}} 已安装 VibeTerm {{version}}，更新请运行 vibeterm upgrade。',
  'init.error.alreadyInstalledNoVersion':
    '{{installDir}} 已安装 VibeTerm，更新请运行 vibeterm upgrade。',
  'init.error.noFreePort': '{{host}} 上 {{from}}-{{to}} 无可用端口，请用 --{{flag}} 指定。',
  'init.port.fallback': '端口 {{from}} 不可用，改用 {{to}}。',
  'init.error.noServiceManager':
    '未检测到可用的服务管理器（平台：{{platform}}）。Linux 需要 systemd 用户会话或 OpenRC，macOS 需要 launchd；也可加 --no-service。',
  'init.error.bootConflict': '--boot 不能与 {{flag}} 同时使用。',
  'init.error.openrcNotBooted':
    '已安装 OpenRC，但本系统并非由 OpenRC 引导（常见于容器）。请加 --no-service，由容器的进程管理负责运行 VibeTerm。',
  'init.warning.noServiceManager': '当前平台 {{platform}} 未实现自动服务安装，已完成文件部署。',
  'init.done': '初始化完成。',
  'init.summary.installDir': '安装目录',
  'init.summary.serviceName': '服务名称',
  'init.summary.bun': 'Bun',
  'init.summary.autostart': '自启动',
  'init.summary.autostart.on': '开启',
  'init.summary.autostart.off': '关闭',
  'init.summary.serviceHint': '服务状态命令',
  'init.summary.turnFirewall': '请在云安全组 / ufw 放行 UDP {{port}} 与 UDP {{range}}',
  'init.summary.ports': '入站端口',
  'init.summary.portsHint': '请在防火墙或安全组放行',

  'doctor.platform.supported': '平台：{{platform}}',
  'doctor.platform.unsupported':
    '当前平台 {{platform}} 非官方支持范围（仅保证 macOS 与常见 Linux 发行版）。',
  'doctor.bun.ok': 'Bun 已安装：{{version}}',
  'doctor.bun.fail': 'Bun 检查失败：{{reason}}',
  'doctor.tmux.ok': 'tmux 已安装：{{version}}',
  'doctor.tmux.fail': '未检测到 tmux（VibeTerm 需要 tmux >= 3.0 才能工作）。',
  'doctor.tmux.versionLow': 'tmux 版本过低：{{version}}（要求 >= 3.0）',
  'doctor.legacyLayout.leftovers':
    '发现改名前布局的残留文件，建议删除，避免旧版 CLI 拉起第二个实例。',
  'doctor.fix.header': '正在尝试修复问题...',
  'doctor.fix.skip': '跳过无法自动修复的项目：{{id}}',
  'doctor.fix.hint': '运行 "vibeterm doctor --fix" 尝试自动安装缺失的依赖。',
  'doctor.ssh.ok': 'ssh 已安装',
  'doctor.ssh.missing': '未检测到 ssh，远程设备将不可用。',
  'doctor.installDir.exists': '安装目录存在：{{installDir}}',
  'doctor.installDir.missing': '未发现安装目录：{{installDir}}',
  'doctor.env.exists': '发现配置文件：{{envPath}}',
  'doctor.env.missing': '未发现配置文件：{{envPath}}',
  'doctor.env.keyMissing': '配置缺失：{{key}}',
  'doctor.stun.builtin': 'app.env 未设置：使用发行版内置列表（中继下发自定义列表时以其为准）',
  'doctor.stun.custom': 'STUN 服务器：自定义（app.env）',
  'doctor.stun.disabled': 'STUN 服务器：已禁用',
  'doctor.turn.external': 'TURN：外部（已配置 VIBETERM_TURN_URL 三元组，内置 TURN 未启动）',
  'doctor.turn.off': 'TURN：内置已关闭（VIBETERM_TURN_PORT=0/off）',
  'doctor.turn.builtinListening': 'TURN：内置已在 UDP {{port}} 监听，绑定 {{bind}}',
  'doctor.turn.builtinNotListening':
    'TURN：内置配置为 UDP {{port}} 绑定 {{bind}}，但 Binding 探测失败',
  'doctor.db.missing': '数据库文件不存在（首次启动前可能正常）：{{path}}',
  'doctor.db.exists': '数据库文件存在：{{path}}',
  'doctor.port.invalid': '配置端口非法：{{value}}',
  'doctor.service.notInstalled': '服务未安装：{{serviceName}}',
  'doctor.service.notRunning': '服务未运行：{{serviceName}}',
  'doctor.service.running': '服务运行中：{{serviceName}}',
  'doctor.service.unmanaged': '以 --no-service 安装，未使用服务管理器。',
  'doctor.service.foreign': '另有 launchd 任务在启动此安装，会与服务抢占端口并妨碍升级。',
  'doctor.service.noManager': '{{detail}}',
  'doctor.health.pass': '健康检查通过：{{url}}',
  'doctor.health.fail': '健康检查失败或不可达：{{url}}',
  'doctor.passkey.otherOrigin':
    '已有通行密钥，但 {{origin}} 上没有：该地址登录只有密码把关。登录后可为该地址添加；已有的通行密钥若无法使用，执行 vibeterm mesh passkey remove-all 全部移除。',
  'doctor.passkey.otherOriginTotp':
    '已有通行密钥，但 {{origin}} 上没有：该地址登录由密码与两步验证把关。登录后可为该地址添加；已有的通行密钥若无法使用，执行 vibeterm mesh passkey remove-all 全部移除。',
  'doctor.ports.plan': '入站端口：{{list}}',
  'doctor.ports.peerListening': 'PEER：已在 {{port}}/tcp 监听',
  'doctor.ports.peerNotListening': 'PEER：未在 {{port}}/tcp 监听',
  'doctor.ports.blocked': '端口不可达：{{list}}',
  'doctor.health.loopStall':
    '服务进程仍在运行，但 HTTP 无响应（{{url}}）：网关主线程可能已卡住；事件循环看门狗会自动重启（参见 `journalctl --user -u vibeterm` / `{{installDir}}/loop-watchdog.log`）；立即恢复可执行 `systemctl --user restart vibeterm` / `launchctl kickstart -k gui/$UID/com.vibeterm.vibeterm`',
  'doctor.health.loopStallOpenrc':
    '服务进程仍在运行，但 HTTP 无响应（{{url}}）：网关主线程可能已卡住；事件循环看门狗会自动重启（参见 `rc-service {{serviceName}} status` / `{{installDir}}/vibeterm.log` / `{{installDir}}/loop-watchdog.log`）；立即恢复可执行 `sudo rc-service {{serviceName}} restart`',
  'doctor.health.loopStallDaemon':
    '服务进程仍在运行，但 HTTP 无响应（{{url}}）：网关主线程可能已卡住；事件循环看门狗会自动重启（参见 `{{installDir}}/loop-watchdog.log`）；立即恢复可执行 `sudo launchctl kickstart -k system/com.vibeterm.{{serviceName}}`',
  'doctor.loopWatchdog.killed':
    'loop-watchdog.log 最近 64 KiB 内至少 {{count}} 次终止；最近一次于 {{ts}}（卡住 {{stalledSec}} 秒，阶段 {{phase}}，版本 {{version}}）',

  'mesh.passkey.removed':
    '已移除 {{username}} 的 {{count}} 把通行密钥；两步验证与密码会话保持不变，用这些通行密钥建立的会话已注销。',

  'upgrade.delegateFailed': '委托升级失败，退出码 {{code}}',
  'upgrade.missingMeta': '未找到安装元数据：{{path}}，请先执行 init',
  'upgrade.healthFailed': '健康检查失败：HTTP {{status}}',
  'upgrade.done': '升级完成。',
  'upgrade.failedRollingBack': '升级失败，开始回滚。',
  'upgrade.summary.targetVersion': '目标版本',
  'upgrade.summary.installDir': '安装目录',
  'upgrade.versionNotFound': '未找到版本 {{version}}（HTTP 404）。',
  'upgrade.networkFailed': '无法访问 GitHub Releases：{{detail}}',
  'upgrade.latestLookupFailed': 'GitHub releases/latest 未重定向到发行 tag。',
  'upgrade.assetMissing': '版本 {{version}} 的解压结果缺少 package/bin/vibeterm.js。',
  'upgrade.extractFailed': '解压发行包失败（退出码 {{code}}）。',
  'upgrade.lockHeld': '另有升级正在进行（pid {{pid}}）。若该进程已退出，请重试；锁文件：{{path}}。',
  'upgrade.legacyMissingVersion':
    'install-meta.json 缺少 cliVersion（{{path}}），无法转换旧版安装布局。',
  'upgrade.healthVersionMismatch': '健康检查版本不符：期望 {{expected}}，实际 {{actual}}。',
  'upgrade.integrityUnverified': '发行包缺少 SHA256SUMS，未校验完整性。',
  'upgrade.integrityMismatch': '发行包 sha256 与 SHA256SUMS 不符：{{file}}。',
  'upgrade.repairDone': '升级修复完成（{{action}}）。',
  'upgrade.stunEnvMigrated':
    'app.env：VIBETERM_STUN_SERVERS 为旧版内置默认值，已移除以便使用本发行版内置列表（备份：{{backup}}）',
  'upgrade.hubEnvMigrated':
    '2.5.0 已移除 Hub 模式：VIBETERM_ROLES 已从 hub,node 改写为 node，并删除 {{count}} 个 VIBETERM_HUB_* 键（备份：{{backup}}）。每台成员现在都必须加入中继：vibeterm relay join',
  'upgrade.hubEnvKeysDeleted':
    '2.5.0 已移除 Hub 模式：已从 app.env 删除 {{count}} 个残留的 VIBETERM_HUB_* 键（备份：{{backup}}）',
  'upgrade.turnExternalNotice': '已配置外部 TURN，内置 TURN 未启动',
  'upgrade.rolledBack': '已回滚到 {{version}}：{{error}}',
  'upgrade.preflightFailed': '预启动 {{version}} 失败：{{error}}',
  'upgrade.serviceDidNotStop':
    '服务未在 {{timeout}}ms 内退出，可能由其他启动项管理。请运行 `vibeterm doctor` 查看。',
  'upgrade.serviceStillRunning': '服务仍在运行',
  'upgrade.serviceStillServing':
    '停止服务后，端口 {{port}} 上仍有 VibeTerm 在运行，可能由其他启动项管理。升级已中止，数据未改动。请运行 `vibeterm doctor` 查看。',
  'upgrade.migrationStopFailed':
    '拒绝回退安装迁移：{{dir}} 的服务未停止（{{error}}）。请先停掉它，再执行 `vibeterm upgrade --repair`。',
  'upgrade.migrationRevertBlocked':
    '无法把安装搬回 {{dir}}：该路径已存在。请先移走或改名，再执行 `vibeterm upgrade --repair`。',
  'upgrade.healthStaleStartedAt': '健康检查 startedAt {{actual}} 不晚于本次重启时间 {{expected}}。',
  'upgrade.nativeRequired':
    '{{fromVersion}} 已安装 Direct 原生插件，但未能装入 {{toVersion}}：{{error}}',
  'upgrade.noPidOwnership':
    '本机安装未托管服务（serviceMode=none），且没有存活的 pid 文件。请先停止正在运行的进程，再重试。',
  'upgrade.repairStartFailed': '修复未能启动 {{version}}：{{error}}',
  'upgrade.alreadyCurrent': '当前已是 {{version}}，无需升级。',
  'upgrade.downgradeRefused':
    '不允许降级到旧版本（当前 {{current}}，目标 {{version}}）。本机降级请加 --allow-downgrade。',
  'upgrade.checksumHttpFailed': '获取 SHA256SUMS 失败：{{detail}}',
  'upgrade.integrityRequired':
    '版本 {{version}} 必须提供 SHA256SUMS（HTTP 200 且摘要匹配），拒绝继续。',
  'upgrade.integrityUnverifiedDenied':
    '版本 {{version}} 缺少 SHA256SUMS。若需跳过校验，请显式传入 --allow-unverified。',
  'upgrade.integrityMissingEntry': 'SHA256SUMS 中没有 {{file}}。',
  'upgrade.signatureRequired':
    '版本 {{version}} 缺少 SHA256SUMS.sig。{{since}} 起的发行包必须带签名，拒绝继续。',
  'upgrade.signatureInvalid': '版本 {{version}} 的 SHA256SUMS 签名无效（{{reason}}），拒绝继续。',
  'upgrade.signatureHttpFailed': '获取 SHA256SUMS.sig 失败：{{detail}}',
  'upgrade.pidNotOwned': 'PID {{pid}} 不属于此安装目录的 VibeTerm 运行时（{{installDir}}）。',
  'upgrade.healthTlsListenerDown': 'TLS 监听未运行（mode {{mode}}）。',
  'upgrade.portEnvMigrated': 'app.env：已写入 {{keys}}（备份：{{backup}}）',
  'upgrade.rtcPortRangeFixed': '已固定 P2P 端口段 {{range}}/udp，请在防火墙放行',
  'upgrade.udpSegmentUnified': 'UDP 已统一为 40000-40099，请在防火墙放行该段',

  'cli.shim.pathHint':
    '{{binDir}} 不在 PATH 中。加入后即可使用 vibeterm 命令：export PATH="{{binDir}}:$PATH"',
  'cli.shim.ready': 'CLI 命令：vibeterm（{{shimPath}}）',
  'cli.shim.skipOwned':
    '已跳过 PATH shim：现有安装 {{installDir}} 仍在使用；如需替换，请使用 init --replace-shim。',
  'cli.shim.skipUnknown':
    '已跳过 PATH shim：{{path}} 的安装归属未知；如需替换，请使用 init --replace-shim。',
  'cli.shim.skipForeign': '已跳过替换 {{path}}（现有文件不是 vibeterm 托管的 shim）。',

  'uninstall.prompt.removeService': '是否卸载系统服务',
  'uninstall.prompt.removeProgram': '是否删除程序文件（runtime/resources/cli/run.sh/meta）',
  'uninstall.prompt.removeEnv': '是否删除 app.env',
  'uninstall.prompt.removeDatabase': '是否删除数据库文件',
  'uninstall.done': '卸载完成。',
  'uninstall.summary.installDir': '安装目录',
  'uninstall.summary.serviceName': '服务名称',

  'tmux.notFound': '未检测到 tmux。VibeTerm 需要 tmux >= 3.0 才能工作。',
  'tmux.versionTooLow': 'tmux 版本过低：当前 {{version}}，要求 >= 3.0',

  'deps.install.confirm': '是否现在安装 {{dep}}？',
  'deps.install.running': '正在安装 {{dep}}...',
  'deps.install.success': '{{dep}} 安装成功。',
  'deps.install.failed': '安装 {{dep}} 失败。',
  'deps.install.manual': '请手动安装后重试。',
  'deps.install.sudoRequired': '此操作需要 sudo 权限。',
  'deps.install.sudoUnavailable': 'sudo 不可用，请以 root 身份执行或安装 sudo。',
  'deps.install.nonInteractive': '缺少依赖：{{dep}}。使用 --install-deps 自动安装。',
  'deps.install.hint': '建议安装命令：{{command}}',
  'deps.install.brewMissing': '未检测到 Homebrew，请先安装 Homebrew：https://brew.sh',
  'deps.install.unknownDistro': '无法检测 Linux 发行版，请手动安装 {{dep}}。',

  'runtime.restartRequested': '收到重启请求，退出并等待服务管理器拉起。',
  'runtime.started': '服务已启动：{{url}}',
  'runtime.frontendMissing': '未找到前端静态资源。',
  'runtime.methodNotAllowed': '方法不允许',
  'runtime.forbidden': '禁止访问',
  'runtime.notFound': '资源不存在',

  'relay.join.portsHint': '请放行入站 {{list}}',
  'relay.join.relay': '中继：{{url}}（租户 {{tenantId}}）',
  'relay.join.refreshed': '已更新 {{url}} 的中继令牌（租户 {{tenantId}}）',
  'relay.join.alsoConfigured': '同时配置：{{urls}}',
  'relay.join.enrollSas': '确认码：{{code}}（在网页确认加入时核对）',
  'relay.join.tokenArgvWarning':
    '警告：--token 会出现在本机其他用户可见的进程参数里。请改用 --token-stdin 或环境变量 VIBETERM_RELAY_JOIN_TOKEN。',
  'relay.join.pending': '已提交加入申请，等待批准：请在生成加入码的设备上点「确认加入」。',
  'relay.join.pendingLater': '批准后，本机会出现在其他设备的节点页。',
  'relay.join.pendingLaterRestart': '批准后请重启 VibeTerm，本机随后会出现在其他设备的节点页。',
  'relay.join.done': '加入成功。',
  'relay.join.doneRestart': '加入成功。请重启 VibeTerm 使其生效。',
  'relay.join.next.auto': '批准后本机会自动完成加入。',
  'relay.join.next.restart': '批准后请重启 VibeTerm 完成加入。',
  'relay.join.failed': '加入失败：{{reason}}',
  'relay.join.timeout': '{{minutes}} 分钟内未收到批准。加入申请仍然有效，{{next}}',
  'relay.join.interrupted': '已停止等待。加入申请仍然有效，{{next}}',
  'relay.join.reason.unreachable': '无法连接中继，请检查网络和中继地址',
  'relay.join.reason.codeInvalid': '加入码无效或已过期，请重新生成加入码',
  'relay.join.reason.codeUsed': '加入码已被使用，请重新生成加入码',
  'relay.join.reason.codeExpired': '加入码已过期，请重新生成加入码',
  'relay.join.reason.tokenRejected': '中继已不接受该加入码，请重新生成加入码',
  'relay.join.reason.joinCodeStale': '设备列表已变更，此加入码已失效，请重新生成。',
  'relay.join.reason.tenantNotFound': '中继上找不到该租户，请核对租户编号和中继地址',
  'relay.join.reason.tenantKicked': '该租户已被中继管理员移除',
  'relay.join.reason.wrongPassword': '密码错误',
  'relay.join.reason.rateLimited': '尝试过于频繁，请稍后再试',
  'relay.join.reason.quotaNodes': '该租户的节点数已达上限',
  'relay.join.reason.nodeRevoked':
    '本机身份已被撤销，请先执行 vibeterm mesh reset-identity，再重新加入',
  'relay.join.reason.caMismatch': '中继 CA 指纹与预期不符',
  'relay.join.reason.relayNotAuthorized': '该中继不在账户签名的中继列表里',
  'relay.join.reason.localUserExists': '本机已有 mesh 用户，密码加入不会覆盖',
  'relay.join.reason.packInvalid':
    '中继上该租户的数据缺失或已过期，请先在已接入的节点执行 vibeterm relay pack upload，再重新加入',
  'relay.trust.fingerprintInvalid': '--fingerprint 需要中继 CA 的 64 位十六进制 SHA-256 SPKI 指纹',
  'relay.trust.pinned': '已钉扎中继 CA：{{url}} SHA256 SPKI {{fingerprint}}',
  'relay.trust.restartHint': '请重启 VibeTerm 以使新的中继 CA 钉扎生效。',

  'password.tooShort': '密码至少 12 位',
  'password.tooSimple': '密码过于简单，请避免连续、重复字符或常见密码',

  'user.passwd.nodesTooOld': '有节点版本低于 1.1.16，须先升级全部节点。',
  'user.passwd.failed': '密码更新失败：{{error}}',
  'user.passwd.doneKeep':
    '已更新 {{username}} 的密码（保留通行密钥与两步验证）；全部登录会话、访问令牌、终端分享与窗格授权已撤销。',
  'user.passwd.doneFullReset':
    '已更新 {{username}} 的密码（全量重置）：已移除通行密钥、两步验证并注销全部会话。',

  'port.probe.searching': '地址未写端口，正在探测 443 及内置候选端口……',
  'port.probe.foundRelay': '已在 {{port}} 端口探测到中继，使用 {{url}}',
  'port.probe.notFound':
    '443 及内置候选端口（{{ports}}）均无响应，请放行端口或直接填写带端口的地址',
  'init.prompt.publicPort': '公网 HTTPS 端口（443 为标准端口，{{suggested}} 为建议的高位端口）',

  'relay.passwd.modeKick':
    '踢出模式：所有还在用旧口令的租户会被断开，需要重新执行 vibeterm relay reauth',
  'relay.passwd.modeKeep': '保留模式：已接入的租户继续在线，新口令只对新的接入生效',
  'relay.passwd.updated': '中继口令已更新（口令世代 {{epoch}}）',
  'relay.passwd.cleared': '已清除中继口令，接入不再需要口令（世代 {{epoch}}）',
  'relay.kick.offline': '中继成员：{{online}} 在线 / {{admitted}} 已接入。',
  'relay.kick.recovery':
    '先在可访问节点执行 vibeterm relay reauth <url>，再在离线成员上执行 vibeterm relay join <url> --tenant <id> --password。',
  'relay.kick.forceRequired': '存在离线成员，请使用 --force 确认操作。',
  'relay.kick.done': '已踢出租户 {{tenantId}}，其令牌在重新接入前失效',
  'relay.remove.confirm': '删除租户 {{tenantId}} 及其注册表与密钥日志？该操作不可撤销',
  'relay.remove.done': '已删除租户 {{tenantId}}',
  'relay.label.set': '已把租户 {{tenantId}} 的备注设为 {{label}}',
  'relay.label.cleared': '已清除租户 {{tenantId}} 的备注',
  'relay.quota.default': '默认配额：{{quota}}',
  'relay.quota.tenant': '租户 {{tenantId}} 配额：{{quota}}',
  'relay.limits.current': '中继限额：{{limits}}',
  'relay.limits.updated': '中继限额已更新：{{limits}}',
  'relay.enroll.passwordRequired': '该中继需要口令',
  'relay.enroll.readmitPending': '接入后仍有 {{count}} 个成员待重新确认，已中止 set-relays',
  'relay.enroll.done': '已接入中继 {{url}}（租户 {{tenantId}}）',
  'relay.enroll.pending': 'set-relays 已提交，但中继尚未挂上：{{url}} {{error}}',
  'relay.enroll.maxRelays':
    '该节点已有 {{count}} 条中继（上限 {{max}}）；enroll 为追加，请先删除一条再添加',
  'relay.pack.tokenNotCurrent':
    '中继密封包上传需要当前令牌。请先在持有当前令牌的节点运行 vibeterm relay resend-token，或在本节点通过密码加入，再重试 vibeterm relay pack upload。',
  'relay.pack.materialMissing': '当前中继令牌或加密密钥不可用。',
  'relay.pack.failed': '中继密封包上传失败：{{reason}} 重试：{{command}}',
  'relay.pack.done': '已上传当前中继密封包。',
  'relay.resendToken.failed': '中继未确认 set-relays：{{reason}} 重试：vibeterm relay resend-token',
  'relay.resendToken.unconfirmed': '未收到确认。',
  'relay.resendToken.done': '已按当前令牌重新下发 set-relays，覆盖 {{count}} 个成员节点',
  'relay.leave.done': '已离开中继；在接入中继前该节点没有上级',
  'relay.leave.pending': 'set-relays 已提交，但中继上行仍处于挂载状态',
};
