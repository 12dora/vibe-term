import { enRuntime } from './en-runtime';

export const en: Record<string, string> = {
  ...enRuntime,
  'tls.reset.warning':
    'This deletes all local TLS certificates, private keys, ACME account and DNS credentials without decrypting them. Stop the service first; HTTPS must be configured again and a new CA requires refreshing member trust pins.',
  'tls.reset.done':
    'TLS configuration cleared. Start the service, log in through local HTTP and configure HTTPS again.',
  'mesh.reset.warning':
    'This clears all passkeys and TOTP, revokes all sessions, and clears the relay pack.',
  'mesh.reset.confirm': 'Type yes to continue',
  'mesh.reset.requiresYes': 'Non-interactive use requires --yes.',
  'mesh.reset.cancelled': 'Operation cancelled.',
  'mesh.identity.warning':
    'This replaces the local node identity, clears relay keys and peer caches, and revokes local sessions. Account credentials are retained; re-join the relay afterward.',
  'mesh.identity.done':
    'Node identity rebuilt: {{nodeId}}. Re-join the relay, then restart the service. Reconfigure HTTPS if its private key was also lost.',
  'mesh.keylog.fork':
    'Fork detected. Do not replay records; run vibeterm mesh reset-root and re-join the chosen trusted chain.',
  'mesh.keylog.unknown':
    'Remote head unavailable; start or restore the local gateway uplink and retry.',

  'cli.error.unknownCommand': 'Unknown command: {{command}}',
  'cli.error.unknownFlag': 'Unknown flag: --{{flag}}',
  'cli.passkey.loginUnavailable':
    'This account requires a passkey for password sign-in (two-step verification is not enabled); CLI password login is unavailable. Use the web UI to sign in.',
  'cli.passkey.enrollUnavailable':
    'This account requires a passkey for password sign-in (two-step verification is not enabled), so CLI password enrollment is unavailable. Use the web UI (Settings → Nodes → Node management → Add → generate a join code) and run the join command instead.',
  'cli.passkey.relayUnavailable':
    'This account requires a passkey for password sign-in (two-step verification is not enabled), so relay commands are unavailable from the CLI. Use the web UI (Settings → Nodes → relay) instead.',

  'common.cancelled': 'Cancelled by user.',
  'common.done': 'Done.',

  'errors.args.invalidFlag': 'Invalid flag value: --{{flag}}={{value}}',

  'errors.version.invalid': 'Invalid version: {{input}}',

  'bun.notFound': 'Bun not found. Please install Bun and ensure it is available in PATH.',
  'bun.versionExecFailed': 'Failed to execute bun --version. Please verify Bun installation.',
  'bun.versionTooLow': 'Bun version too low: current {{version}}, required >= {{minVersion}}',
  'bun.checkFailed': 'Bun check failed.',
  'bun.explicitInvalid': 'Specified bun path is invalid or not executable: {{path}}',
  'bun.unsafePath': 'Unsafe bun path (contains shell metacharacters): {{path}}',

  'service.sudoPasswordRejected': 'sudo did not accept the password from stdin.',
  'service.hint.launchdSystem': 'launchctl print system/com.vibeterm.{{serviceName}}',
  'service.launchd.sudoPrompt':
    'A service that starts at boot is registered as root; sudo may ask for your password.',
  'service.launchd.sudoRequired':
    'Administrator rights are required for "{{command}}". Run again in a terminal where sudo is available.',
  'service.launchd.daemonMissing':
    'The start-at-boot service file is missing. Run "vibeterm autostart boot" in a terminal to register it again.',
  'service.launchd.daemonOutdated':
    'The start-at-boot service file has changed. Run "vibeterm autostart boot" once in a terminal.',
  'service.launchd.ownedByOther': '{{path}} does not belong to this install; nothing was changed.',
  'service.launchd.uninstallManual':
    'Could not remove the start-at-boot service ({{detail}}). Run in a terminal: {{commands}}',
  'service.launchd.foreignJob': '{{label}} ({{path}})\n  remove with: {{commands}}',

  'autostart.mode.boot': 'at boot, without login',
  'autostart.mode.login': 'after login',
  'autostart.mode.off': 'not started automatically',
  'autostart.status.mode': 'Start mode',
  'autostart.status.registered': 'Registered',
  'autostart.status.running': 'Running',
  'autostart.status.sudoers': 'Upgrade and restart without a password',
  'autostart.yes': 'yes',
  'autostart.no': 'no',
  'autostart.done': 'Start mode changed: {{mode}}.',
  'autostart.unchanged': 'Start mode is already: {{mode}}. Nothing to change.',
  'autostart.linux':
    'On Linux the service already starts at boot (systemd linger or OpenRC); this setting is for macOS only.',
  'autostart.unmanaged': 'This install uses --no-service; there is no service to switch.',
  'autostart.notAsRoot':
    'Run this as the user who installed VibeTerm, without sudo; sudo is called when needed.',
  'autostart.noLoginSession':
    'This user has no desktop session, so the service cannot start after login. Log in to the desktop and retry.',
  'autostart.needsSudo':
    'sudo authorization is required. Run in a terminal: {{command}}. For unattended setup add --sudo-stdin and pass the password on stdin.',
  'autostart.foreignJobs':
    'Another launchd job starts this install. Remove it first, or disable it with --replace <label>:\n{{jobs}}',
  'autostart.restored': 'Switch failed; the previous start mode was restored: {{detail}}',
  'autostart.restoreFailed':
    'Switch failed: {{detail}}. Restoring the previous start mode also failed: {{failures}}. Run vibeterm doctor.',

  'init.prompt.dirExistsConfirm':
    'Directory {{installDir}} is not empty. Install into it anyway (existing files are not deleted)?',
  'init.error.installDirNotEmpty':
    'Install directory is not empty: {{installDir}}. Use --force to delete it and reinstall.',
  'init.error.alreadyInstalled':
    'VibeTerm {{version}} is already installed in {{installDir}}. Run "vibeterm upgrade" to update.',
  'init.error.alreadyInstalledNoVersion':
    'VibeTerm is already installed in {{installDir}}. Run "vibeterm upgrade" to update.',
  'init.error.noFreePort':
    'No free port found in {{from}}-{{to}} on {{host}}. Choose one with --{{flag}}.',
  'init.port.fallback': 'Port {{from}} is unavailable; using {{to}}.',
  'init.error.noServiceManager':
    'No supported service manager found (platform: {{platform}}). Use a systemd user session or OpenRC on Linux, launchd on macOS, or pass --no-service.',
  'init.error.bootConflict': '--boot cannot be combined with {{flag}}.',
  'init.error.openrcNotBooted':
    'OpenRC is installed but did not boot this system (common in containers). Pass --no-service and let the container supervisor run VibeTerm.',
  'init.warning.noServiceManager':
    'Service manager is not supported on platform {{platform}}. Files are deployed but autostart is not configured.',
  'init.done': 'Initialization completed.',
  'init.summary.installDir': 'Install dir',
  'init.summary.serviceName': 'Service name',
  'init.summary.bun': 'Bun',
  'init.summary.autostart': 'Autostart',
  'init.summary.autostart.on': 'on',
  'init.summary.autostart.off': 'off',
  'init.summary.serviceHint': 'Service status command',
  'init.summary.turnFirewall':
    'open UDP {{port}} and UDP {{range}} on the cloud security group / ufw',
  'init.summary.ports': 'Inbound ports',
  'init.summary.portsHint': 'Allow them in the firewall or security group',

  'doctor.platform.supported': 'Platform: {{platform}}',
  'doctor.platform.unsupported':
    'Platform {{platform}} is not officially supported (only macOS and common Linux distros are guaranteed).',
  'doctor.bun.ok': 'Bun installed: {{version}}',
  'doctor.bun.fail': 'Bun check failed: {{reason}}',
  'doctor.tmux.ok': 'tmux installed: {{version}}',
  'doctor.tmux.fail': 'tmux not found (VibeTerm requires tmux >= 3.0).',
  'doctor.tmux.versionLow': 'tmux version too low: {{version}} (requires >= 3.0)',
  'doctor.legacyLayout.leftovers':
    'Leftover files from the pre-rename layout found. Remove them so an older CLI cannot start a second instance.',
  'doctor.fix.header': 'Attempting to fix issues...',
  'doctor.fix.skip': 'Skipping unfixable item: {{id}}',
  'doctor.fix.hint': 'Run "vibeterm doctor --fix" to attempt automatic installation.',
  'doctor.ssh.ok': 'ssh installed',
  'doctor.ssh.missing': 'ssh not found; SSH devices will not work.',
  'doctor.installDir.exists': 'Install directory exists: {{installDir}}',
  'doctor.installDir.missing': 'Install directory not found: {{installDir}}',
  'doctor.env.exists': 'Config file found: {{envPath}}',
  'doctor.env.missing': 'Config file not found: {{envPath}}',
  'doctor.env.keyMissing': 'Missing config key: {{key}}',
  'doctor.stun.builtin':
    'app.env not set: using the release built-in list (a custom list from the relay takes precedence)',
  'doctor.stun.custom': 'STUN servers: custom (app.env)',
  'doctor.stun.disabled': 'STUN servers: disabled',
  'doctor.turn.external': 'TURN: external (VIBETERM_TURN_URL triple; builtin disabled)',
  'doctor.turn.off': 'TURN: builtin disabled (VIBETERM_TURN_PORT=0/off)',
  'doctor.turn.builtinListening': 'TURN: builtin listening on UDP {{port}} bind {{bind}}',
  'doctor.turn.builtinNotListening':
    'TURN: builtin configured on UDP {{port}} bind {{bind}} but Binding probe failed',
  'doctor.db.missing': 'Database file not found (may be normal before first start): {{path}}',
  'doctor.db.exists': 'Database file exists: {{path}}',
  'doctor.port.invalid': 'Invalid port in config: {{value}}',
  'doctor.service.notInstalled': 'Service not installed: {{serviceName}}',
  'doctor.service.notRunning': 'Service not running: {{serviceName}}',
  'doctor.service.running': 'Service running: {{serviceName}}',
  'doctor.service.unmanaged': 'Installed with --no-service; no service manager is used.',
  'doctor.service.foreign':
    'Another launchd job also starts this install; it competes for the port and blocks upgrades.',
  'doctor.service.noManager': '{{detail}}',
  'doctor.health.pass': 'Health check OK: {{url}}',
  'doctor.health.fail': 'Health check failed or unreachable: {{url}}',
  'doctor.passkey.otherOrigin':
    'Passkeys exist, but none is registered for {{origin}}; signing in there is protected by the password alone. Add one after signing in, or run "vibeterm mesh passkey remove-all" if the existing passkeys are unusable.',
  'doctor.passkey.otherOriginTotp':
    'Passkeys exist, but none is registered for {{origin}}; signing in there is protected by the password and two-step verification. Add one after signing in, or run "vibeterm mesh passkey remove-all" if the existing passkeys are unusable.',
  'doctor.ports.plan': 'Inbound ports: {{list}}',
  'doctor.ports.peerListening': 'PEER: listening {{port}}/tcp',
  'doctor.ports.peerNotListening': 'PEER: not listening {{port}}/tcp',
  'doctor.ports.blocked': 'Unreachable ports: {{list}}',
  'doctor.health.loopStall':
    'Service process is running but HTTP is not answering ({{url}}): the gateway main thread may be stalled; the loop watchdog restarts it automatically (see `journalctl --user -u vibeterm` / `{{installDir}}/loop-watchdog.log`); to recover now run `systemctl --user restart vibeterm` / `launchctl kickstart -k gui/$UID/com.vibeterm.vibeterm`',
  'doctor.health.loopStallOpenrc':
    'Service process is running but HTTP is not answering ({{url}}): the gateway main thread may be stalled; the loop watchdog restarts it automatically (see `rc-service {{serviceName}} status` / `{{installDir}}/vibeterm.log` / `{{installDir}}/loop-watchdog.log`); to recover now run `sudo rc-service {{serviceName}} restart`',
  'doctor.health.loopStallDaemon':
    'Service process is running but HTTP is not answering ({{url}}): the gateway main thread may be stalled; the loop watchdog restarts it automatically (see `{{installDir}}/loop-watchdog.log`); to recover now run `sudo launchctl kickstart -k system/com.vibeterm.{{serviceName}}`',
  'doctor.loopWatchdog.killed':
    'at least {{count}} kill(s) in the last 64 KiB of loop-watchdog.log; last at {{ts}} (stalled {{stalledSec}}s, phase {{phase}}, version {{version}})',

  'mesh.passkey.removed':
    'Removed {{count}} passkey(s) for {{username}}. Two-step verification and password sessions stay; sessions created with those passkeys are signed out.',

  'upgrade.delegateFailed': 'Upgrade delegation failed with exit code {{code}}',
  'upgrade.missingMeta': 'Install metadata not found: {{path}}. Please run init first.',
  'upgrade.healthFailed': 'Health check failed: HTTP {{status}}',
  'upgrade.done': 'Upgrade completed.',
  'upgrade.failedRollingBack': 'Upgrade failed; rolling back.',
  'upgrade.summary.targetVersion': 'Target version',
  'upgrade.summary.installDir': 'Install dir',
  'upgrade.versionNotFound': 'Release not found: {{version}} (HTTP 404).',
  'upgrade.networkFailed': 'Failed to reach GitHub Releases: {{detail}}',
  'upgrade.latestLookupFailed': 'GitHub releases/latest did not redirect to a release tag.',
  'upgrade.assetMissing':
    'Extracted release is missing package/bin/vibeterm.js for version {{version}}.',
  'upgrade.extractFailed': 'Failed to extract the release tarball (exit {{code}}).',
  'upgrade.lockHeld':
    'Another upgrade is already running (pid {{pid}}). If that process is dead, retry; lock: {{path}}.',
  'upgrade.legacyMissingVersion':
    'install-meta.json is missing cliVersion ({{path}}). Cannot convert the legacy install layout.',
  'upgrade.healthVersionMismatch':
    'Health check version mismatch: expected {{expected}}, got {{actual}}.',
  'upgrade.integrityUnverified': 'Release SHA256SUMS is missing; tarball integrity is unverified.',
  'upgrade.integrityMismatch': 'Release tarball sha256 mismatch for {{file}}.',
  'upgrade.repairDone': 'Upgrade repair finished ({{action}}).',
  'upgrade.stunEnvMigrated':
    "app.env: VIBETERM_STUN_SERVERS was the old built-in default; removed so the release's built-in list applies (backup: {{backup}})",
  'upgrade.hubEnvMigrated':
    'Hub mode was removed in 2.5.0: VIBETERM_ROLES rewritten hub,node → node and {{count}} VIBETERM_HUB_* keys deleted (backup: {{backup}}). Every member must now join a relay: vibeterm relay join',
  'upgrade.hubEnvKeysDeleted':
    'Hub mode was removed in 2.5.0: {{count}} leftover VIBETERM_HUB_* keys deleted from app.env (backup: {{backup}})',
  'upgrade.turnExternalNotice': 'external TURN configured; builtin TURN disabled',
  'upgrade.rolledBack': 'Upgrade rolled back to {{version}}: {{error}}',
  'upgrade.preflightFailed': 'Preflight of {{version}} failed: {{error}}',
  'upgrade.serviceDidNotStop':
    'Service did not stop within {{timeout}}ms. Another startup item may be running it; check with `vibeterm doctor`.',
  'upgrade.serviceStillRunning': 'the service is still running',
  'upgrade.serviceStillServing':
    'VibeTerm is still running on port {{port}} after the service was stopped, probably under another startup item. The upgrade was aborted and no data was changed. Run `vibeterm doctor` for details.',
  'upgrade.migrationStopFailed':
    'Refusing to undo the install migration: the service in {{dir}} did not stop ({{error}}). Stop it, then run `vibeterm upgrade --repair`.',
  'upgrade.migrationRevertBlocked':
    'Cannot move the install back to {{dir}}: the path already exists. Remove or rename it, then run `vibeterm upgrade --repair`.',
  'upgrade.healthStaleStartedAt':
    'Health check startedAt {{actual}} is not newer than restart at {{expected}}.',
  'upgrade.nativeRequired':
    'Native Direct addon is installed on {{fromVersion}} but could not be installed into {{toVersion}}: {{error}}',
  'upgrade.noPidOwnership':
    'This install is not managed by a service (serviceMode=none) and has no live pid file. Stop the running process, then retry.',
  'upgrade.repairStartFailed': 'Repair could not start {{version}}: {{error}}',
  'upgrade.alreadyCurrent': 'Already running {{version}}; nothing to upgrade.',
  'upgrade.downgradeRefused':
    'Refusing to downgrade (current {{current}}, target {{version}}). Pass --allow-downgrade to override on this machine.',
  'upgrade.checksumHttpFailed': 'Failed to fetch SHA256SUMS: {{detail}}',
  'upgrade.integrityRequired':
    'Release {{version}} requires SHA256SUMS (HTTP 200, matching digest). Refusing to continue.',
  'upgrade.integrityUnverifiedDenied':
    'Release {{version}} has no SHA256SUMS. Re-run with --allow-unverified to proceed.',
  'upgrade.integrityMissingEntry': 'SHA256SUMS does not list {{file}}.',
  'upgrade.signatureRequired':
    'Release {{version}} has no SHA256SUMS.sig. Signed releases are required from {{since}} on; refusing to continue.',
  'upgrade.signatureInvalid':
    'Release {{version}} SHA256SUMS signature is not valid ({{reason}}). Refusing to continue.',
  'upgrade.signatureHttpFailed': 'Failed to fetch SHA256SUMS.sig: {{detail}}',
  'upgrade.pidNotOwned':
    'PID {{pid}} is not the VibeTerm runtime for this install ({{installDir}}).',
  'upgrade.healthTlsListenerDown': 'TLS listener is not running (mode {{mode}}).',
  'upgrade.portEnvMigrated': 'app.env: wrote {{keys}} (backup: {{backup}})',
  'upgrade.rtcPortRangeFixed': 'P2P port range fixed to {{range}}/udp — allow it in the firewall',
  'upgrade.udpSegmentUnified': 'UDP unified to 40000-40099 — allow this range in the firewall',

  'cli.shim.pathHint':
    '{{binDir}} is not on PATH. Add it so the vibeterm command is available: export PATH="{{binDir}}:$PATH"',
  'cli.shim.ready': 'CLI command: vibeterm ({{shimPath}})',
  'cli.shim.skipOwned':
    'Skipped PATH shims: existing install {{installDir}} owns them; use init --replace-shim to replace them.',
  'cli.shim.skipUnknown':
    'Skipped PATH shims: {{path}} has unknown install ownership; use init --replace-shim to replace it.',
  'cli.shim.skipForeign':
    'Skipped replacing {{path}} (existing file is not a vibeterm-managed shim).',

  'uninstall.prompt.removeService': 'Uninstall system service',
  'uninstall.prompt.removeProgram': 'Remove program files (runtime/resources/cli/run.sh/meta)',
  'uninstall.prompt.removeEnv': 'Remove app.env',
  'uninstall.prompt.removeDatabase': 'Remove database file',
  'uninstall.done': 'Uninstall completed.',
  'uninstall.summary.installDir': 'Install dir',
  'uninstall.summary.serviceName': 'Service name',

  'tmux.notFound': 'tmux not found. VibeTerm requires tmux >= 3.0 to operate.',
  'tmux.versionTooLow': 'tmux version too low: current {{version}}, required >= 3.0',

  'deps.install.confirm': 'Install {{dep}} now?',
  'deps.install.running': 'Installing {{dep}}...',
  'deps.install.success': '{{dep}} installed successfully.',
  'deps.install.failed': 'Failed to install {{dep}}.',
  'deps.install.manual': 'Please install manually and retry.',
  'deps.install.sudoRequired': 'This operation requires sudo.',
  'deps.install.sudoUnavailable': 'sudo is not available. Please run as root or install sudo.',
  'deps.install.nonInteractive':
    'Missing dependency: {{dep}}. Use --install-deps to install automatically.',
  'deps.install.hint': 'Suggested install command: {{command}}',
  'deps.install.brewMissing': 'Homebrew not found. Install Homebrew first: https://brew.sh',
  'deps.install.unknownDistro':
    'Unable to detect Linux distribution. Please install {{dep}} manually.',

  'relay.join.portsHint': 'Allow inbound {{list}}',
  'relay.join.relay': 'Relay: {{url}} (tenant {{tenantId}})',
  'relay.join.refreshed': 'refreshed the relay token for {{url}} (tenant {{tenantId}})',
  'relay.join.alsoConfigured': 'also configured: {{urls}}',
  'relay.join.enrollSas':
    'Confirmation code: {{code}} (compare this when confirming the join in the web UI)',
  'relay.join.tokenArgvWarning':
    'Warning: --token is visible to other local users via process arguments. Prefer --token-stdin or VIBETERM_RELAY_JOIN_TOKEN.',
  'relay.join.pending':
    'Join request sent. Waiting for approval: click "Confirm join" on the device that created the join code.',
  'relay.join.pendingLater': 'Once approved, this node appears on the other devices.',
  'relay.join.pendingLaterRestart':
    'Once approved, restart VibeTerm; this node then appears on the other devices.',
  'relay.join.done': 'Joined.',
  'relay.join.doneRestart': 'Joined. Restart VibeTerm to apply.',
  'relay.join.next.auto': 'once approved, this node completes the join automatically.',
  'relay.join.next.restart': 'once approved, restart VibeTerm to complete the join.',
  'relay.join.failed': 'Join failed: {{reason}}',
  'relay.join.timeout':
    'No approval within {{minutes}} minutes. The join request stays pending; {{next}}',
  'relay.join.interrupted': 'Stopped waiting. The join request stays pending; {{next}}',
  'relay.join.reason.unreachable':
    'cannot reach the relay; check the network and the relay address',
  'relay.join.reason.codeInvalid': 'the join code is invalid or has expired; generate a new one',
  'relay.join.reason.codeUsed': 'the join code has already been used; generate a new one',
  'relay.join.reason.codeExpired': 'the join code has expired; generate a new one',
  'relay.join.reason.tokenRejected':
    'the relay no longer accepts this join code; generate a new one',
  'relay.join.reason.joinCodeStale':
    'This join code is no longer valid because the device list changed. Generate a new one.',
  'relay.join.reason.tenantNotFound':
    'the relay has no such tenant; check the tenant ID and the relay address',
  'relay.join.reason.tenantKicked': 'this tenant was removed by the relay administrator',
  'relay.join.reason.wrongPassword': 'wrong password',
  'relay.join.reason.rateLimited': 'too many attempts; try again later',
  'relay.join.reason.quotaNodes': 'this tenant has reached its node limit',
  'relay.join.reason.nodeRevoked':
    'this node identity was revoked; run vibeterm mesh reset-identity, then join again',
  'relay.join.reason.caMismatch': 'the relay CA fingerprint does not match the expected one',
  'relay.join.reason.relayNotAuthorized':
    'this relay is not in the relay list signed by the account',
  'relay.join.reason.localUserExists':
    'this machine already has a mesh user; password join does not overwrite it',
  'relay.join.reason.packInvalid':
    'the relay data for this tenant is missing or out of date; run vibeterm relay pack upload on a connected node, then join again',
  'relay.trust.fingerprintInvalid':
    '--fingerprint requires the 64-hex SHA-256 SPKI fingerprint of the relay CA',
  'relay.trust.pinned': 'relay CA pinned: {{url}} SHA256 SPKI {{fingerprint}}',
  'relay.trust.restartHint': 'Restart VibeTerm to apply the new relay CA pin.',

  'password.tooShort': 'Use at least 12 characters',
  'password.tooSimple':
    'Password is too easy to guess. Avoid sequences, repeats and common passwords',

  'user.passwd.nodesTooOld': 'Some nodes are older than 1.1.16. Update every node first.',
  'user.passwd.failed': 'password update failed: {{error}}',
  'user.passwd.doneKeep':
    'password updated for {{username}} (keep: passkeys and two-step verification kept); all sessions, access tokens, terminal shares and pane grants were revoked',
  'user.passwd.doneFullReset':
    'password updated for {{username}} (full-reset): passkeys, two-step verification, and sessions were removed',

  'port.probe.searching': 'no port given; probing 443 and the built-in candidate ports…',
  'port.probe.foundRelay': 'relay found on port {{port}}; using {{url}}',
  'port.probe.notFound':
    'no response on 443 or the built-in candidate ports ({{ports}}); open the port or give an address with an explicit port',
  'init.prompt.publicPort':
    'Public HTTPS port (443 = standard, {{suggested}} = suggested when the ISP blocks 443)',

  'relay.passwd.modeKick':
    'kick mode: every tenant using the old relay password is disconnected and must re-run vibeterm relay reauth',
  'relay.passwd.modeKeep':
    'keep mode: tenants already enrolled stay connected; the new password only applies to new enrollments',
  'relay.passwd.updated': 'relay password updated (password epoch {{epoch}})',
  'relay.passwd.cleared':
    'relay password cleared; enrollment no longer asks for one (epoch {{epoch}})',
  'relay.kick.offline': 'Relay members: {{online}} online / {{admitted}} admitted.',
  'relay.kick.recovery':
    'On a reachable node, run vibeterm relay reauth <url>; then offline members must run vibeterm relay join <url> --tenant <id> --password.',
  'relay.kick.forceRequired': 'Offline members require --force.',
  'relay.kick.done': 'tenant {{tenantId}} kicked; its token is void until it re-enrolls',
  'relay.remove.confirm':
    'Remove tenant {{tenantId}} together with its registry and key log? This cannot be undone',
  'relay.remove.done': 'tenant {{tenantId}} removed',
  'relay.label.set': 'tenant {{tenantId}} labelled {{label}}',
  'relay.label.cleared': 'tenant {{tenantId}} label cleared',
  'relay.quota.default': 'default quota: {{quota}}',
  'relay.quota.tenant': 'tenant {{tenantId}} quota: {{quota}}',
  'relay.limits.current': 'relay limits: {{limits}}',
  'relay.limits.updated': 'relay limits updated: {{limits}}',
  'relay.enroll.passwordRequired': 'this relay requires a password',
  'relay.enroll.readmitPending':
    'members still need re-affirming after enroll ({{count}}); aborting before set-relays',
  'relay.enroll.done': 'attached to relay {{url}} (tenant {{tenantId}})',
  'relay.enroll.pending':
    'set-relays was accepted but the relay is not attached yet: {{url}} {{error}}',
  'relay.enroll.maxRelays':
    'this node already lists {{count}} relays (limit {{max}}); enroll appends — remove one before adding another',
  'relay.pack.tokenNotCurrent':
    'Relay pack upload requires the current token. First run vibeterm relay resend-token on a node with the current token, or join with your password on this node; then retry vibeterm relay pack upload.',
  'relay.pack.materialMissing': 'Current relay token or encryption keys are unavailable.',
  'relay.pack.failed': 'Relay pack upload failed: {{reason}} Retry: {{command}}',
  'relay.pack.done': 'Current sealed relay packs uploaded.',
  'relay.resendToken.failed':
    'Relay did not acknowledge set-relays: {{reason}} Retry: vibeterm relay resend-token',
  'relay.resendToken.unconfirmed': 'Acknowledgment unavailable.',
  'relay.resendToken.done':
    'set-relays re-published with the current relay token for {{count}} member node(s)',
  'relay.leave.done': 'left the relay; this node has no upstream until you join a relay',
  'relay.leave.pending': 'set-relays was accepted but the relay uplink is still attached',
};
