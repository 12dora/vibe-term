import { afterEach, describe, expect, test } from 'bun:test';
import { rm } from 'node:fs/promises';
import { parseDurationMs } from '../core/cmd';
import { AuthError, CliError, UsageError } from '../core/errors';
import { NODE, meshNode, routeFetch, testContext } from './cli-test-harness';
import { command as nodes } from './nodes';

const dirs: string[] = [];

afterEach(async () => {
  delete process.env.VIBETERM_PASSWORD;
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function ctx(routes: Parameters<typeof routeFetch>[0], json = true) {
  const built = await testContext(routeFetch(routes), { json });
  dirs.push(built.dir);
  return built;
}

describe('parseDurationMs', () => {
  test('parses m/s/h', () => {
    expect(parseDurationMs('10m')).toBe(600_000);
    expect(parseDurationMs('30s')).toBe(30_000);
    expect(parseDurationMs('1h')).toBe(3_600_000);
  });
});

describe('vibeterm nodes', () => {
  test('ls treats missing mesh roster as empty', async () => {
    const { ctx: cli, stdout } = await ctx({});
    await nodes.run(cli, ['ls']);
    expect(JSON.parse(stdout.text())).toEqual({ nodes: [] });
  });

  test('ls prints the mesh roster', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
    });
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as { nodes: Array<{ id: string }> };
    expect(payload.nodes[0].id).toBe(NODE);
  });

  test('ls with a fallback roster notes the source on stderr', async () => {
    const peer = 'b'.repeat(32);
    const { ctx: cli, stderr } = await ctx(
      {
        'GET /api/mesh/nodes': () =>
          new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }),
        [`GET /n/${peer}/api/mesh/nodes`]: () => ({
          nodes: [meshNode({ id: peer, name: 'office' })],
        }),
      },
      false
    );
    cli.http.jar.set(peer, 'sid-peer', Date.now() + 60_000);
    await nodes.run(cli, ['ls']);
    expect(stderr.text()).toContain('roster via office (entry has no session)');
  });

  test('ls --json with a fallback roster keeps the note off stdout', async () => {
    const peer = 'b'.repeat(32);
    const {
      ctx: cli,
      stdout,
      stderr,
    } = await ctx({
      'GET /api/mesh/nodes': () =>
        new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }),
      [`GET /n/${peer}/api/mesh/nodes`]: () => ({
        nodes: [meshNode({ id: peer, name: 'office' })],
      }),
    });
    cli.http.jar.set(peer, 'sid-peer', Date.now() + 60_000);
    await nodes.run(cli, ['ls']);
    expect(JSON.parse(stdout.text())).toMatchObject({ nodes: [{ name: 'office' }] });
    expect(stderr.text()).not.toContain('roster via');
  });

  test('ls --json passes paused', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode({ paused: true })] }),
    });
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as { nodes: Array<{ paused?: boolean }> };
    expect(payload.nodes[0]?.paused).toBe(true);
  });

  test('ls --json includes address and lastSeenAt', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({
        nodes: [
          meshNode({
            peerAddress: '10.0.0.8',
            transport: 'dc',
            lastSeenAt: 1_700_000_000_000,
          }),
        ],
      }),
    });
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as {
      nodes: Array<{ address?: string; lastSeenAt?: number | null }>;
    };
    expect(payload.nodes[0]?.address).toBe('10.0.0.8');
    expect(payload.nodes[0]?.lastSeenAt).toBe(1_700_000_000_000);
  });

  test('ls table splits STATE / LAST SEEN / LOGIN and drops ROLE / ONLINE', async () => {
    const { ctx: cli, stdout } = await ctx(
      {
        'GET /api/mesh/nodes': () => ({
          nodes: [
            meshNode({
              online: false,
              reach: null,
              transport: null,
              loggedIn: true,
              lastSeenAt: Date.now() - 3 * 60 * 60 * 1000,
              endpoints: ['wss://edge.example:39001/peer'],
            }),
          ],
        }),
      },
      false
    );
    await nodes.run(cli, ['ls']);
    const text = stdout.text();
    const header = text
      .split('\n')[0]
      ?.trim()
      .split(/\s{2,}/);
    expect(header).toEqual([
      'NAME',
      'ID',
      'STATE',
      'LAST SEEN',
      'LOGIN',
      'REACH',
      'VERSION',
      'ADDRESS',
      'PAUSED',
      'RTT',
    ]);
    expect(text).toContain('edge.example:39001');
    expect(text).toMatch(/offline\s+3h ago\s+-\s/);
    expect(text).not.toContain('signed-');
  });

  test('ls online node shows now; LOGIN follows the CLI jar, not server loggedIn', async () => {
    const peer = 'b'.repeat(32);
    const { ctx: cli, stdout } = await ctx(
      {
        'GET /api/mesh/nodes': () => ({
          nodes: [
            meshNode({ online: true, loggedIn: false }),
            meshNode({ id: peer, name: 'peer', online: true, loggedIn: true }),
          ],
        }),
      },
      false
    );
    cli.http.jar.set(NODE, 'sid-office', Date.now() + 60_000);
    await nodes.run(cli, ['ls']);
    const lines = stdout.text().split('\n');
    expect(lines.find((line) => line.startsWith('office'))).toMatch(/online\s+now\s+session\s/);
    expect(lines.find((line) => line.startsWith('peer'))).toMatch(/online\s+now\s+-\s/);
  });

  test('ls ignores an expired jar session', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
    });
    cli.http.jar.set(NODE, 'sid-old', Date.now() - 1000);
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as { nodes: Array<{ login: string }> };
    expect(payload.nodes[0]?.login).toBe('-');
  });

  test('ls --json adds state and login; pending ids are state=pending', async () => {
    const pending = 'c'.repeat(32);
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({
        nodes: [meshNode({ online: false, lastSeenAt: null })],
        pendingMemberIds: [pending],
      }),
    });
    cli.http.jar.set(NODE, 'sid-office', 0);
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as {
      nodes: Array<{ id: string; status: string; state: string; login: string }>;
    };
    expect(payload.nodes[0]).toMatchObject({
      status: 'admitted',
      state: 'offline',
      login: 'session',
    });
    expect(payload.nodes[1]).toMatchObject({
      id: pending,
      status: 'pending',
      state: 'pending',
      login: '-',
    });
  });

  test('ls treats the self gateway session (jar key self) as LOGIN=session', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/auth/mode': () => ({ mode: 'passkey', nodeId: NODE }),
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode({ loggedIn: false })] }),
    });
    cli.http.jar.set('self', 'sid-self', Date.now() + 60_000);
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as { nodes: Array<{ login: string }> };
    expect(payload.nodes[0]?.login).toBe('session');
  });

  test('show with a fallback roster notes the source on stderr', async () => {
    const peer = 'b'.repeat(32);
    const { ctx: cli, stderr } = await ctx(
      {
        'GET /api/mesh/nodes': () =>
          new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), { status: 401 }),
        [`GET /n/${peer}/api/mesh/nodes`]: () => ({
          nodes: [meshNode({ id: peer, name: 'office' })],
        }),
      },
      false
    );
    cli.http.jar.set(peer, 'sid-peer', Date.now() + 60_000);
    await nodes.run(cli, ['show', 'office']);
    expect(stderr.text()).toContain('roster via office (entry has no session)');
  });

  test('show prints State / Last seen / Login lines', async () => {
    const { ctx: cli, stdout } = await ctx(
      {
        'GET /api/mesh/nodes': () => ({
          nodes: [meshNode({ online: false, loggedIn: true, lastSeenAt: 1_700_000_000_000 })],
        }),
      },
      false
    );
    await nodes.run(cli, ['show', 'office']);
    const text = stdout.text();
    expect(text).toMatch(/^state\s+offline$/m);
    expect(text).toMatch(/^last seen\s+\d+d ago \(2023-11-14T22:13:20\.000Z\)$/m);
    expect(text).toMatch(/^login\s+-$/m);
    expect(text).not.toMatch(/^(role|online|loggedIn|lastSeenAt)\s/m);
  });

  test('show prints the open paths with live marked', async () => {
    const { ctx: cli, stdout } = await ctx(
      {
        'GET /api/mesh/nodes': () => ({
          nodes: [
            meshNode({
              paths: [
                { transport: 'ws-secure', rttMs: 94, live: true },
                { transport: 'relay', rttMs: 101, live: false },
                { transport: 'dc', rttMs: null, live: false },
              ],
            }),
          ],
        }),
      },
      false
    );
    await nodes.run(cli, ['show', 'office']);
    expect(stdout.text()).toMatch(/^paths\s+ws-secure\/94\* {2}relay\/101 {2}dc\/-$/m);
  });

  test('pause and resume POST to the entry', async () => {
    const seen: string[] = [];
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
      [`POST /api/mesh/nodes/${NODE}/pause`]: () => {
        seen.push('pause');
        return { ok: true, node: meshNode({ paused: true }) };
      },
      [`POST /api/mesh/nodes/${NODE}/resume`]: () => {
        seen.push('resume');
        return { ok: true, node: meshNode() };
      },
    });
    await nodes.run(cli, ['pause', 'office']);
    await nodes.run(cli, ['resume', 'office']);
    expect(seen).toEqual(['pause', 'resume']);
    expect(stdout.text()).toContain('paused');
  });

  test('show returns the full row', async () => {
    const row = meshNode({
      directFailure: { at: 1, ws: 'timeout' },
      dcBreaker: { cooling: false, until: null, failures: 0, level: 0, lastFailureKind: null },
      endpoints: ['ws://10.0.0.2:39001/peer'],
      lastSeenAt: 1_700_000_000_000,
      peerAddress: '10.0.0.2',
      transport: 'ws-secure',
    });
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [row] }),
    });
    await nodes.run(cli, ['show', 'office']);
    const payload = JSON.parse(stdout.text()) as {
      endpoints: string[];
      address: string;
      lastSeenAt: number;
    };
    expect(payload.endpoints).toEqual(['ws://10.0.0.2:39001/peer']);
    expect(payload.address).toBe('10.0.0.2');
    expect(payload.lastSeenAt).toBe(1_700_000_000_000);
  });

  test('rename without a relay uplink is NODE_NOT_ON_RELAY', async () => {
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
      'GET /api/mesh/relay/status': () => ({ mode: 'none' }),
    });
    const error = (await nodes
      .run(cli, ['rename', 'office', 'desk'])
      .catch((err) => err)) as CliError;
    expect(error).toBeInstanceOf(CliError);
    expect(error.code).toBe('NODE_NOT_ON_RELAY');
    expect(error.exitCode).toBe(1);
  });

  test('disallow patches domain-access', async () => {
    let body = '';
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
      [`PATCH /n/${NODE}/api/system/domain-access`]: (_url, init) => {
        body = String(init?.body);
        return { allowed: false, viaDomain: false, hosts: [] };
      },
    });
    await nodes.run(cli, ['disallow', 'office']);
    expect(JSON.parse(body)).toEqual({ allowed: false });
  });

  test('uninstall requires --yes off-tty', async () => {
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
    });
    const error = (await nodes.run(cli, ['uninstall', 'office']).catch((err) => err)) as UsageError;
    expect(error).toBeInstanceOf(UsageError);
    expect(error.hint).toContain('--yes');
  });

  test('uninstall posts then signed-revokes (not DELETE operation)', async () => {
    const methods: string[] = [];
    process.env.VIBETERM_PASSWORD = 'x';
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
      [`POST /api/mesh/nodes/${NODE}/uninstall`]: () => {
        methods.push('POST uninstall');
        return { ok: true };
      },
      'GET /api/auth/mode': () => {
        methods.push('GET mode');
        return { mode: 'mesh' };
      },
      [`DELETE /api/mesh/nodes/${NODE}/operation`]: () => {
        methods.push('DELETE operation');
        return { ok: true };
      },
    });
    await expect(nodes.run(cli, ['uninstall', 'office', '--yes'])).rejects.toBeInstanceOf(CliError);
    expect(methods).toContain('POST uninstall');
    expect(methods).toContain('GET mode');
    expect(methods).not.toContain('DELETE operation');
    delete process.env.VIBETERM_PASSWORD;
  });

  test('uninstall on the entry attaches the target node cookie', async () => {
    const peer = 'b'.repeat(32);
    let cookie = '';
    process.env.VIBETERM_PASSWORD = 'x';
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({
        nodes: [meshNode({ id: peer, name: 'node-sh' })],
      }),
      [`POST /api/mesh/nodes/${peer}/uninstall`]: (_url, init) => {
        cookie = new Headers(init?.headers).get('cookie') ?? '';
        return { ok: true };
      },
      'GET /api/auth/mode': () => ({ mode: 'mesh' }),
    });
    cli.http.jar.set('self', 'sid-self', 0);
    cli.http.jar.set(peer, 'sid-peer', 0);
    await expect(nodes.run(cli, ['uninstall', 'node-sh', '--yes'])).rejects.toBeInstanceOf(
      CliError
    );
    expect(cookie).toContain('vibeterm_s_self=sid-self');
    expect(cookie).toContain(`vibeterm_s_${peer}=sid-peer`);
    delete process.env.VIBETERM_PASSWORD;
  });

  test('revoke requires --yes off-tty', async () => {
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode()] }),
    });
    const error = (await nodes.run(cli, ['revoke', 'office']).catch((err) => err)) as UsageError;
    expect(error).toBeInstanceOf(UsageError);
    expect(error.hint).toContain('--yes');
  });

  test('ls lists pendingMemberIds that are not yet in the mesh roster', async () => {
    const pendingId = 'b'.repeat(32);
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/nodes': () => ({
        nodes: [meshNode()],
        pendingMemberIds: [pendingId],
      }),
    });
    await nodes.run(cli, ['ls']);
    const payload = JSON.parse(stdout.text()) as {
      nodes: Array<{ id: string; status: string; name: string }>;
    };
    expect(payload.nodes).toHaveLength(2);
    expect(payload.nodes[0].status).toBe('admitted');
    expect(payload.nodes[1]).toMatchObject({
      id: pendingId,
      name: pendingId.slice(0, 8),
      status: 'pending',
    });
  });

  test('allow of an unknown name is not found', async () => {
    const { ctx: cli } = await ctx({
      'GET /api/mesh/nodes': () => ({ nodes: [] }),
      'GET /api/mesh/relay/status': () => ({ mode: 'none' }),
    });
    await expect(nodes.run(cli, ['allow', 'wait-box'])).rejects.toBeInstanceOf(CliError);
  });

  test('upgrade --all waits, filters, maps unconfirmed, exits 1', async () => {
    const peerId = 'c'.repeat(32);
    const offlineId = 'd'.repeat(32);
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/upgrade/latest': () => ({
        latestVersion: '2.0.9',
        changelog: null,
        publishedAt: null,
      }),
      'GET /api/mesh/nodes': () => ({
        nodes: [
          meshNode({ version: '2.0.8', online: true, loggedIn: true }),
          meshNode({
            id: peerId,
            name: 'peer',
            version: '2.0.8',
            online: true,
            loggedIn: true,
          }),
          meshNode({
            id: offlineId,
            name: 'off',
            version: '2.0.8',
            online: false,
            loggedIn: true,
          }),
          meshNode({
            id: 'e'.repeat(32),
            name: 'paused',
            version: '2.0.8',
            online: true,
            loggedIn: true,
            paused: true,
          }),
        ],
      }),
      'GET /api/auth/mode': () => ({ mode: 'mesh', nodeId: NODE }),
      [`POST /api/mesh/nodes/${NODE}/upgrade`]: () =>
        new Response(JSON.stringify({ code: 'NODE_UNREACHABLE' }), { status: 409 }),
      [`POST /api/mesh/nodes/${peerId}/upgrade`]: () =>
        new Response(JSON.stringify({ code: 'UPGRADE_ALREADY_LATEST' }), { status: 409 }),
    });
    const code = await nodes.run(cli, ['upgrade', '--all']);
    const payload = JSON.parse(stdout.text()) as {
      outcomes: Array<{ node: string; outcome: string }>;
    };
    expect(payload.outcomes.map((row) => row.node)).toEqual([peerId, NODE]);
    expect(payload.outcomes.find((row) => row.node === NODE)?.outcome).toBe('unconfirmed');
    expect(payload.outcomes.find((row) => row.node === peerId)?.outcome).toBe('alreadyLatest');
    expect(code).toBe(1);
  });

  test('upgrade --all includes jar-only logins even when roster.loggedIn is false', async () => {
    const peer = 'b'.repeat(32);
    let upgradeCookie = '';
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/upgrade/latest': () => ({
        latestVersion: '2.0.9',
        changelog: null,
        publishedAt: null,
      }),
      'GET /api/mesh/nodes': () => ({
        nodes: [
          meshNode({
            id: peer,
            name: 'node-sh',
            version: '2.0.8',
            online: true,
            loggedIn: false,
          }),
        ],
      }),
      'GET /api/auth/mode': () => ({ mode: 'mesh', nodeId: NODE }),
      [`POST /api/mesh/nodes/${peer}/upgrade`]: (_url, init) => {
        upgradeCookie = new Headers(init?.headers).get('cookie') ?? '';
        return new Response(JSON.stringify({ code: 'UPGRADE_ALREADY_LATEST' }), { status: 409 });
      },
    });
    cli.http.jar.set('self', 'sid-self', 0);
    cli.http.jar.set(peer, 'sid-peer', 0);
    const code = await nodes.run(cli, ['upgrade', '--all']);
    const payload = JSON.parse(stdout.text()) as {
      outcomes: Array<{ node: string; outcome: string }>;
    };
    expect(payload.outcomes).toEqual([
      expect.objectContaining({ node: peer, outcome: 'alreadyLatest' }),
    ]);
    expect(upgradeCookie).toContain('vibeterm_s_self=sid-self');
    expect(upgradeCookie).toContain(`vibeterm_s_${peer}=sid-peer`);
    expect(code).toBe(0);
  });

  test('upgrade NODE_LOGIN_REQUIRED prints login --node', async () => {
    const peer = 'b'.repeat(32);
    const { ctx: cli } = await ctx({
      'GET /api/mesh/upgrade/latest': () => ({
        latestVersion: '2.0.9',
        changelog: null,
        publishedAt: null,
      }),
      'GET /api/mesh/nodes': () => ({
        nodes: [meshNode({ id: peer, name: 'node-sh', version: '2.0.8' })],
      }),
      'GET /api/auth/mode': () => ({ mode: 'mesh', nodeId: NODE }),
      [`POST /api/mesh/nodes/${peer}/upgrade`]: () =>
        new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: peer }), {
          status: 401,
        }),
    });
    const error = (await nodes.run(cli, ['upgrade', 'node-sh']).catch((err) => err)) as AuthError;
    expect(error).toBeInstanceOf(AuthError);
    expect(error.exitCode).toBe(3);
    expect(error.hint).toBe(`run: vibeterm login --node ${peer}`);
  });

  test('upgrade --all 401 on first node still upgrades the rest (json + table)', async () => {
    const first = 'b'.repeat(32);
    const second = 'c'.repeat(32);
    const hint = `run: vibeterm login --node ${first}`;
    const posted: string[] = [];
    const routes: Parameters<typeof routeFetch>[0] = {
      'GET /api/mesh/upgrade/latest': () => ({
        latestVersion: '2.0.9',
        changelog: null,
        publishedAt: null,
      }),
      'GET /api/mesh/nodes': () => ({
        nodes: [
          meshNode({ id: first, name: 'peer-a', version: '2.0.8', online: true, loggedIn: true }),
          meshNode({ id: second, name: 'peer-b', version: '2.0.8', online: true, loggedIn: true }),
        ],
      }),
      'GET /api/auth/mode': () => ({ mode: 'mesh', nodeId: NODE }),
      [`POST /api/mesh/nodes/${first}/upgrade`]: () => {
        posted.push(first);
        return new Response(JSON.stringify({ code: 'NODE_LOGIN_REQUIRED', nodeId: first }), {
          status: 401,
        });
      },
      [`POST /api/mesh/nodes/${second}/upgrade`]: () => {
        posted.push(second);
        return new Response(JSON.stringify({ code: 'UPGRADE_ALREADY_LATEST' }), { status: 409 });
      },
    };

    const { ctx: jsonCli, stdout: jsonOut } = await ctx(routes);
    const jsonCode = await nodes.run(jsonCli, ['upgrade', '--all']);
    expect(posted).toEqual([first, second]);
    const payload = JSON.parse(jsonOut.text()) as {
      outcomes: Array<{
        node: string;
        name: string;
        outcome: string;
        error?: string;
        hint?: string;
      }>;
    };
    expect(payload.outcomes).toEqual([
      {
        node: first,
        name: 'peer-a',
        outcome: 'failed',
        error: 'NODE_LOGIN_REQUIRED',
        hint,
      },
      expect.objectContaining({ node: second, name: 'peer-b', outcome: 'alreadyLatest' }),
    ]);
    expect(jsonCode).toBe(1);

    posted.length = 0;
    const { ctx: tableCli, stdout: tableOut } = await ctx(routes, false);
    const tableCode = await nodes.run(tableCli, ['upgrade', '--all']);
    expect(posted).toEqual([first, second]);
    const table = tableOut.text();
    expect(table).toContain('peer-a');
    expect(table).toContain('peer-b');
    expect(table).toContain('failed');
    expect(table).toContain('alreadyLatest');
    expect(table).toContain('NODE_LOGIN_REQUIRED');
    expect(table).toContain(hint);
    expect(tableCode).toBe(1);
  });

  test('upgrade without --wait POSTs once', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/upgrade/latest': () => ({
        latestVersion: '2.0.9',
        changelog: null,
        publishedAt: null,
      }),
      'GET /api/mesh/nodes': () => ({ nodes: [meshNode({ version: '2.0.8' })] }),
      'GET /api/auth/mode': () => ({ mode: 'mesh', nodeId: NODE }),
      [`POST /api/mesh/nodes/${NODE}/upgrade`]: () => ({ state: 'downloading' }),
    });
    await nodes.run(cli, ['upgrade', 'office']);
    expect(JSON.parse(stdout.text()).outcomes[0].outcome).toBe('done');
  });

  test('rtc-config includes probes', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/rtc-config': () => ({ stun: [], turn: null, probes: [{ url: 'stun:x' }] }),
    });
    await nodes.run(cli, ['rtc-config']);
    expect(JSON.parse(stdout.text()).probes).toHaveLength(1);
  });

  test('enroll --password prints a relay join command', async () => {
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/relay/status': () => ({
        mode: 'relay',
        tenantId: 'ab'.repeat(16),
        relays: [{ url: 'https://relay.example', attached: true }],
      }),
    });
    await nodes.run(cli, ['enroll', '--password']);
    expect(JSON.parse(stdout.text()).joinCommand).toContain('vibeterm relay join');
    expect(JSON.parse(stdout.text()).joinCommand).toContain('--tenant');
    expect(JSON.parse(stdout.text()).joinCommand).toContain('--password');
  });

  test('enroll --password pairs the primary relay with its own tenant', async () => {
    const shTenant = 'a1'.repeat(16);
    const jpTenant = 'b2'.repeat(16);
    const { ctx: cli, stdout } = await ctx({
      'GET /api/mesh/relay/status': () => ({
        mode: 'relay',
        tenantId: jpTenant,
        relays: [
          { url: 'https://sh.example', tenantId: shTenant, priority: 0, role: 'secondary' },
          {
            url: 'https://jp.example',
            tenantId: jpTenant,
            priority: 1,
            attached: true,
            role: 'primary',
          },
        ],
      }),
    });
    await nodes.run(cli, ['enroll', '--password']);
    expect(JSON.parse(stdout.text())).toMatchObject({
      publicUrl: 'https://jp.example',
      joinCommand: `vibeterm relay join 'https://jp.example' --tenant ${jpTenant} --password`,
    });
  });

  test('enroll without a relay uplink is NODE_NOT_ON_RELAY', async () => {
    const { ctx: cli } = await ctx({
      'GET /api/mesh/relay/status': () => ({ mode: 'none' }),
    });
    const error = (await nodes.run(cli, ['enroll']).catch((err) => err)) as CliError;
    expect(error).toBeInstanceOf(CliError);
    expect(error.code).toBe('NODE_NOT_ON_RELAY');
    expect(error.exitCode).toBe(1);
  });

  test('missing subcommand is a usage error', async () => {
    const { ctx: cli } = await ctx({});
    await expect(nodes.run(cli, [])).rejects.toBeInstanceOf(UsageError);
  });
});
