import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { type AddressInfo, type Socket, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createManagedServiceControl } from './upgrade-apply';
import {
  gatewayStillAnswers,
  installStillServing,
  isPortBusy,
  waitForServiceRelease,
} from './upgrade-process';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function installDirWithPort(port: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'vibeterm-stop-'));
  tempDirs.push(dir);
  await writeFile(
    join(dir, 'app.env'),
    [`GATEWAY_PORT=${port}`, 'VIBETERM_BIND_HOST=127.0.0.1', ''].join('\n')
  );
  return dir;
}

describe('waitForServiceRelease', () => {
  test('waits until the port is actually free', async () => {
    const installDir = await installDirWithPort(19999);
    let busy = 2;
    await waitForServiceRelease({
      installDir,
      timeoutMs: 5_000,
      probes: {
        ownedAlive: () => false,
        portBusy: async () => {
          busy -= 1;
          return busy > 0;
        },
      },
    });
    expect(busy).toBe(0);
  });

  test('warns and continues when a foreign process keeps the port', async () => {
    const installDir = await installDirWithPort(19999);
    const warnings: string[] = [];
    // 端口被别人占着不该让停服流程失败：自己的进程已经退出，后面的健康检查自会暴露问题
    await waitForServiceRelease({
      installDir,
      timeoutMs: 5_000,
      portGraceMs: 200,
      log: (message) => warnings.push(message),
      probes: {
        ownedAlive: () => false,
        portBusy: async () => true,
        stillAnswers: async () => false,
      },
    });
    expect(warnings.join('\n')).toContain('still in use');
  });

  test('a listener that accepts but does not answer counts as still running', async () => {
    const sockets = new Set<Socket>();
    const silent = createServer((socket) => sockets.add(socket));
    await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
    const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('hi') });
    try {
      const { port } = silent.address() as AddressInfo;
      expect(await gatewayStillAnswers(await installDirWithPort(port), 200)).toBe(true);
      expect(await gatewayStillAnswers(await installDirWithPort(other.port ?? 0), 200)).toBe(false);
    } finally {
      for (const socket of sockets) socket.destroy();
      silent.close();
      await other.stop(true);
    }
  });

  test('recognises releases whose /healthz has no version', async () => {
    const old = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ status: 'ok' }),
    });
    try {
      expect(await gatewayStillAnswers(await installDirWithPort(old.port ?? 0))).toBe(true);
    } finally {
      await old.stop(true);
    }
  });

  test('aborts when VibeTerm itself still answers on the port', async () => {
    // 由别的服务管理器拉着、pid 文件又对不上：继续下去会换掉它正用着的数据库
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: () => Response.json({ status: 'ok', version: '1.0.0' }),
    });
    try {
      const installDir = await installDirWithPort(server.port ?? 0);
      expect(await installStillServing(installDir)).toBe(true);
      await expect(
        waitForServiceRelease({ installDir, timeoutMs: 2_000, portGraceMs: 100 })
      ).rejects.toThrow(String(server.port));
    } finally {
      await server.stop(true);
    }
  });

  test('fails while the install still owns a live pid', async () => {
    const installDir = await installDirWithPort(19999);
    await expect(
      waitForServiceRelease({
        installDir,
        timeoutMs: 300,
        probes: { ownedAlive: () => true, portBusy: async () => false },
      })
    ).rejects.toThrow(/did not stop|未在/);
  });

  test('a free port reports as not busy', async () => {
    // 端口未被占用时必须返回 false，否则每次停服务都会白等到超时
    expect(await isPortBusy(0)).toBe(false);
  });
});

describe('createManagedServiceControl stop', () => {
  test('does not return before the port is released', async () => {
    const installDir = await installDirWithPort(19999);
    const probed: boolean[] = [];
    const control = createManagedServiceControl({
      serviceName: 'vibeterm',
      legacyServiceName: 'tmex',
      installDir,
      autostart: false,
      runScriptPath: join(installDir, 'run.sh'),
      deps: { manager: 'none', run: async () => ({ code: 0, stdout: '', stderr: '' }) },
      probes: {
        ownedAlive: () => false,
        portBusy: async () => {
          probed.push(true);
          return probed.length < 3;
        },
      },
    });

    await control.stop();
    expect(probed.length).toBe(3);
  });
});

describe('managed service start re-applies linger', () => {
  async function startWith(meta: { linger?: boolean }): Promise<string[][]> {
    const installDir = await installDirWithPort(19999);
    const calls: string[][] = [];
    const control = createManagedServiceControl({
      serviceName: 'vibeterm',
      installDir,
      autostart: true,
      linger: meta.linger,
      runScriptPath: join(installDir, 'run.sh'),
      deps: {
        manager: 'systemd-user',
        homeDir: installDir,
        oomConfigDir: join(installDir, 'systemd'),
        username: 'alice',
        log: () => {},
        warn: () => {},
        run: async (command, args) => {
          calls.push([command, ...args]);
          return { code: 0, stdout: '', stderr: '' };
        },
      },
    });
    await control.start();
    return calls.filter((call) => call[0] === 'loginctl');
  }

  test('upgrade start enables linger by default (how existing nodes get fixed)', async () => {
    expect(await startWith({})).toContainEqual(['loginctl', 'enable-linger', 'alice']);
  });

  test('an install-meta opt-out is respected', async () => {
    expect(await startWith({ linger: false })).toEqual([]);
  });
});
