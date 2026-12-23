import { describe, expect, test } from 'bun:test';
import type { StateSnapshotPayload } from '@vibeterm/shared';
import { PARKING_WINDOW_NAME } from '../tmux-client/external/constants';
import { snapshotSectionSentinel } from '../tmux-client/external/snapshot-batch';
import { runBounded } from './system-overview-exec';
import { type OverviewWindowSources, collectDeviceWindows } from './system-overview-windows';

const local = { id: 'local-1', type: 'local' as const, session: 'work' };
const remote = { id: 'ssh-1', type: 'ssh' as const, session: 'work' };

const pane = (id: string, windowId: string, active: boolean) => ({
  id,
  windowId,
  index: active ? 1 : 0,
  title: '',
  active,
  width: 80,
  height: 24,
  currentCommand: active ? 'vim' : 'bash',
  currentPath: active ? '/srv/app' : '/tmp',
});

const snapshot: StateSnapshotPayload = {
  deviceId: 'local-1',
  session: {
    id: '$1',
    name: 'work',
    windows: [
      {
        id: '@2',
        index: 2,
        name: 'bash',
        active: true,
        panes: [pane('%3', '@2', false), pane('%4', '@2', true)],
      },
      { id: '@9', index: 9, name: PARKING_WINDOW_NAME, active: false, panes: [] },
      { id: '@1', index: 1, name: 'logs', active: false, panes: [] },
    ],
  },
};

const tmuxOutput = [
  '$1|work',
  snapshotSectionSentinel(1),
  '@1|0|1|abcd,80x24,0,0,1|editor',
  `@5|1|0|abcd,80x24,0,0,5|${PARKING_WINDOW_NAME}`,
  snapshotSectionSentinel(2),
  '%1|@1|0|1|80|24|0|0|1|100|title|node|/home/alice/project',
  '',
].join('\n');

function sources(overrides: Partial<OverviewWindowSources> = {}) {
  const calls: string[][] = [];
  const value: OverviewWindowSources = {
    getSnapshot: () => null,
    customNames: () => null,
    runTmux: async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: tmuxOutput, stderr: '' };
    },
    ...overrides,
  };
  return { value, calls };
}

const failed = (stderr: string) => async () => ({ exitCode: 1, stdout: '', stderr });

describe('overview windows', () => {
  test('ignores another session that tmux matched by prefix', async () => {
    const { value } = sources();
    expect(await collectDeviceWindows({ ...local, session: 'wor' }, value)).toEqual([]);
  });

  test('uses the registry snapshot and never asks tmux then', async () => {
    const { value, calls } = sources({
      getSnapshot: () => snapshot,
      customNames: () => ({ windows: { '@2': 'deploy' }, panes: {} }),
    });
    expect(await collectDeviceWindows(local, value)).toEqual([
      {
        id: '@1',
        index: 1,
        name: 'logs',
        customName: null,
        active: false,
        paneCount: 0,
        activePaneId: null,
        title: null,
        command: null,
        path: null,
      },
      {
        id: '@2',
        index: 2,
        name: 'bash',
        customName: 'deploy',
        active: true,
        paneCount: 2,
        activePaneId: '%4',
        title: null,
        command: 'vim',
        path: '/srv/app',
      },
    ]);
    expect(calls).toEqual([]);
  });

  test('asks tmux once with read-only commands for a local device without snapshot', async () => {
    const { value, calls } = sources();
    expect(await collectDeviceWindows(local, value)).toEqual([
      {
        id: '@1',
        index: 0,
        name: 'editor',
        customName: null,
        active: true,
        paneCount: 1,
        activePaneId: '%1',
        title: 'title',
        command: 'node',
        path: '/home/alice/project',
      },
    ]);
    expect(calls).toHaveLength(1);
    const commands = calls[0]?.filter((_, i, argv) => i === 0 || argv[i - 1] === ';');
    expect(new Set(commands)).toEqual(new Set(['display-message', 'list-windows', 'list-panes']));
    expect(calls[0]).toContain('work');
  });

  test('applies custom names to the direct tmux query', async () => {
    const { value } = sources({
      customNames: () => ({ windows: { '@1': 'notes' }, panes: {} }),
    });
    expect((await collectDeviceWindows(local, value))?.[0]?.customName).toBe('notes');
  });

  test('is unknown for an SSH device without snapshot', async () => {
    const { value, calls } = sources();
    expect(await collectDeviceWindows(remote, value)).toBeNull();
    expect(calls).toEqual([]);
  });

  test('is an empty list when the session or server does not exist', async () => {
    for (const stderr of [
      "can't find session: work",
      'no server running on /tmp/tmux-1000/default',
      'error connecting to /tmp/tmux-1000/default (No such file or directory)',
    ]) {
      const { value } = sources({ runTmux: failed(stderr) });
      expect(await collectDeviceWindows(local, value)).toEqual([]);
    }
  });

  test('is unknown when tmux cannot be reached or times out', async () => {
    const denied = sources({ runTmux: failed('error connecting to /x (Permission denied)') });
    expect(await collectDeviceWindows(local, denied.value)).toBeNull();
    const timedOut = sources({ runTmux: async () => null });
    expect(await collectDeviceWindows(local, timedOut.value)).toBeNull();
  });
});

describe('bounded command', () => {
  test('returns null on timeout and on a missing binary', async () => {
    const started = Date.now();
    expect(await runBounded(['sleep', '5'], { timeoutMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await runBounded(['/nonexistent/tmux'])).toBeNull();
  });
});
