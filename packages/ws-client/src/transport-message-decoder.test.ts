import { describe, expect, test } from 'bun:test';
import { wsBorsh } from '@vibeterm/shared';
import { decodeGatewayTransportMessage, decodeNodeEventMessage } from './transport-message-decoder';
import type { GatewayTransportEvent } from './transport-types';

function collect(
  kind: number,
  payload: Uint8Array
): {
  handled: boolean;
  events: GatewayTransportEvent[];
} {
  const events: GatewayTransportEvent[] = [];
  const handled = decodeGatewayTransportMessage(kind, payload, (event) => events.push(event));
  return { handled, events };
}

describe('decodeGatewayTransportMessage', () => {
  // 这些 kind 号在 1.1.23 随 legacy 状态流一起删掉，常量已不存在，只能按裸数字断言。
  test('legacy 状态流 kind 已下线：不再登记解码器', () => {
    for (const kind of [
      0x0208, 0x0209, 0x020d, 0x020e, 0x0303, 0x0304, 0x0305, 0x0306, 0x0401, 0x0402,
    ]) {
      const { handled, events } = collect(kind, new Uint8Array(0));
      expect(handled).toBe(false);
      expect(events).toEqual([]);
    }
  });

  test('device-connected / device-disconnected', () => {
    const connected = collect(
      wsBorsh.KIND_DEVICE_CONNECTED,
      wsBorsh.encodePayload(wsBorsh.schema.DeviceConnectedSchema, { deviceId: 'dev-1' })
    );
    expect(connected.handled).toBe(true);
    expect(connected.events).toEqual([{ type: 'device-connected', deviceId: 'dev-1' }]);

    const disconnected = collect(
      wsBorsh.KIND_DEVICE_DISCONNECTED,
      wsBorsh.encodePayload(wsBorsh.schema.DeviceDisconnectedSchema, { deviceId: 'dev-1' })
    );
    expect(disconnected.events).toEqual([{ type: 'device-disconnected', deviceId: 'dev-1' }]);
  });

  test('terminal-viewport-policy', () => {
    const { handled, events } = collect(
      wsBorsh.KIND_TERM_VIEWPORT_POLICY,
      wsBorsh.encodePayload(wsBorsh.schema.TermViewportPolicySchema, {
        deviceId: 'dev-1',
        windowId: '@1',
        paneId: '%2',
        owner: false,
        cols: 160,
        rows: 48,
      })
    );
    expect(handled).toBe(true);
    expect(events).toEqual([
      {
        type: 'terminal-viewport-policy',
        kind: 'terminal-viewport-policy',
        deviceId: 'dev-1',
        windowId: '@1',
        paneId: '%2',
        owner: false,
        cols: 160,
        rows: 48,
      },
    ]);
  });

  test('device-latency 按 hop 枚举翻成 local / ssh，采样时刻降为 number', () => {
    const local = collect(
      wsBorsh.KIND_DEVICE_LATENCY,
      wsBorsh.encodePayload(wsBorsh.schema.DeviceLatencySchema, {
        deviceId: 'dev-1',
        rttMs: 3,
        rawMs: 5,
        hop: wsBorsh.DEVICE_LATENCY_HOP_LOCAL,
        sampledAt: BigInt(1_700_000_000_000),
      })
    );
    expect(local.handled).toBe(true);
    expect(local.events).toEqual([
      {
        type: 'device-latency',
        deviceId: 'dev-1',
        rttMs: 3,
        rawMs: 5,
        hop: 'local',
        sampledAt: 1_700_000_000_000,
      },
    ]);

    const ssh = collect(
      wsBorsh.KIND_DEVICE_LATENCY,
      wsBorsh.encodePayload(wsBorsh.schema.DeviceLatencySchema, {
        deviceId: 'dev-2',
        rttMs: 42,
        rawMs: 61,
        hop: wsBorsh.DEVICE_LATENCY_HOP_SSH,
        sampledAt: BigInt(0),
      })
    );
    expect(ssh.events).toEqual([
      {
        type: 'device-latency',
        deviceId: 'dev-2',
        rttMs: 42,
        rawMs: 61,
        hop: 'ssh',
        sampledAt: 0,
      },
    ]);
  });

  const WINDOW_MEMORY_V1_FIELDS = {
    deviceId: 'dev-1',
    windowId: '@3',
    current: BigInt(9_663_676_416),
    high: BigInt(8_589_934_592),
    max: BigInt(0),
    swapMax: BigInt(4_294_967_296),
    oomKills: 2,
    oomFlag: true,
    panes: 3,
    sampledAt: BigInt(1_700_000_000_000),
  };

  const WINDOW_MEMORY_EVENT_BASE = {
    type: 'window-memory' as const,
    deviceId: 'dev-1',
    windowId: '@3',
    current: 9_663_676_416,
    cache: 0,
    high: 8_589_934_592,
    max: 0,
    swapMax: 4_294_967_296,
    oomKills: 2,
    oomFlag: true,
    panes: 3,
    sampledAt: 1_700_000_000_000,
  };

  test('window-memory：u64 字节降为 number，未设限的 0 原样透出', () => {
    const { handled, events } = collect(
      wsBorsh.KIND_WINDOW_MEMORY,
      wsBorsh.encodePayload(wsBorsh.WindowMemorySchema, WINDOW_MEMORY_V1_FIELDS)
    );
    expect(handled).toBe(true);
    expect(events).toEqual([{ ...WINDOW_MEMORY_EVENT_BASE, source: 'cgroup' }]);
  });

  test('window-memory v3 保留缓存，旧版解码器仍读取原前缀', () => {
    const v2 = { ...WINDOW_MEMORY_V1_FIELDS, source: wsBorsh.WINDOW_MEMORY_SOURCE_CGROUP };
    const payload = wsBorsh.encodePayload(wsBorsh.WindowMemoryV3Schema, {
      ...v2,
      cache: 5_000_000_000n,
    });
    expect(collect(wsBorsh.KIND_WINDOW_MEMORY, payload).events).toEqual([
      { ...WINDOW_MEMORY_EVENT_BASE, source: 'cgroup', cache: 5_000_000_000 },
    ]);
    expect(wsBorsh.decodePayload(wsBorsh.WindowMemoryV2Schema, payload)).toEqual(v2);
    expect(wsBorsh.decodePayload(wsBorsh.WindowMemorySchema, payload)).toEqual(
      WINDOW_MEMORY_V1_FIELDS
    );
  });

  test('window-memory v3 的前缀与已发布 v2 载荷逐字节一致', () => {
    const fields = {
      deviceId: 'd1',
      windowId: '@7',
      current: 0x0102030405n,
      high: 0x0a0b0c0dn,
      max: 0x1112131415n,
      swapMax: 0x2122n,
      oomKills: 0x31323334,
      oomFlag: true,
      panes: 5,
      sampledAt: 0x4142434445n,
      source: wsBorsh.WINDOW_MEMORY_SOURCE_RSS,
    };
    const publishedV2Hex =
      '02000000643102000000403705040302010000000d0c0b0a0000000015141312110000002221000000000000343332310105454443424100000001';
    const v3 = wsBorsh.encodePayload(wsBorsh.WindowMemoryV3Schema, { ...fields, cache: 0x51n });
    expect(Buffer.from(v3.subarray(0, publishedV2Hex.length / 2)).toString('hex')).toBe(
      publishedV2Hex
    );
    expect(collect(wsBorsh.KIND_WINDOW_MEMORY, Buffer.from(publishedV2Hex, 'hex')).events).toEqual([
      {
        type: 'window-memory',
        deviceId: 'd1',
        windowId: '@7',
        current: 0x0102030405,
        cache: 0,
        high: 0x0a0b0c0d,
        max: 0x1112131415,
        swapMax: 0x2122,
        oomKills: 0x31323334,
        oomFlag: true,
        panes: 5,
        sampledAt: 0x4142434445,
        source: 'rss',
      },
    ]);
  });

  test('window-memory v2 载荷解出 source，v1 旧网关载荷补 cgroup，两者都不抛', () => {
    const v2Rss = collect(
      wsBorsh.KIND_WINDOW_MEMORY,
      wsBorsh.encodePayload(wsBorsh.WindowMemoryV2Schema, {
        ...WINDOW_MEMORY_V1_FIELDS,
        source: wsBorsh.WINDOW_MEMORY_SOURCE_RSS,
      })
    );
    expect(v2Rss.handled).toBe(true);
    expect(v2Rss.events).toEqual([{ ...WINDOW_MEMORY_EVENT_BASE, source: 'rss' }]);

    const v2Cgroup = collect(
      wsBorsh.KIND_WINDOW_MEMORY,
      wsBorsh.encodePayload(wsBorsh.WindowMemoryV2Schema, {
        ...WINDOW_MEMORY_V1_FIELDS,
        source: wsBorsh.WINDOW_MEMORY_SOURCE_CGROUP,
      })
    );
    expect(v2Cgroup.events).toEqual([{ ...WINDOW_MEMORY_EVENT_BASE, source: 'cgroup' }]);

    expect(() =>
      decodeGatewayTransportMessage(
        wsBorsh.KIND_WINDOW_MEMORY,
        wsBorsh.encodePayload(wsBorsh.WindowMemorySchema, WINDOW_MEMORY_V1_FIELDS),
        () => {}
      )
    ).not.toThrow();
    expect(() =>
      decodeGatewayTransportMessage(
        wsBorsh.KIND_WINDOW_MEMORY,
        wsBorsh.encodePayload(wsBorsh.WindowMemoryV2Schema, {
          ...WINDOW_MEMORY_V1_FIELDS,
          source: wsBorsh.WINDOW_MEMORY_SOURCE_RSS,
        }),
        () => {}
      )
    ).not.toThrow();
  });

  test('clipboard-write', () => {
    const { events } = collect(
      wsBorsh.KIND_CLIPBOARD_WRITE,
      wsBorsh.encodePayload(wsBorsh.schema.ClipboardWriteSchema, {
        deviceId: 'dev-1',
        paneId: '%1',
        text: 'copied',
      })
    );
    expect(events).toEqual([
      { type: 'clipboard-write', deviceId: 'dev-1', paneId: '%1', text: 'copied' },
    ]);
  });

  test('site-theme-update 映射到 light / dark', () => {
    const light = collect(
      wsBorsh.KIND_SITE_THEME_UPDATE,
      wsBorsh.encodePayload(wsBorsh.schema.SiteThemeUpdateS2CSchema, {
        theme: wsBorsh.SITE_THEME_LIGHT,
        serverTimestamp: 1n,
      })
    );
    expect(light.events).toEqual([{ type: 'site-theme-update', theme: 'light' }]);

    const dark = collect(
      wsBorsh.KIND_SITE_THEME_UPDATE,
      wsBorsh.encodePayload(wsBorsh.schema.SiteThemeUpdateS2CSchema, {
        theme: wsBorsh.SITE_THEME_DARK,
        serverTimestamp: 1n,
      })
    );
    expect(dark.events).toEqual([{ type: 'site-theme-update', theme: 'dark' }]);
  });

  test('settings-update 透出 namespace 原样', () => {
    for (const namespace of ['site', 'llm', 'tree-order']) {
      const { handled, events } = collect(
        wsBorsh.KIND_SETTINGS_UPDATE,
        wsBorsh.encodePayload(wsBorsh.schema.SettingsUpdateS2CSchema, {
          namespace,
          serverTimestamp: 1_700_000_000_000n,
        })
      );
      expect(handled).toBe(true);
      expect(events).toEqual([{ type: 'settings-update', namespace }]);
    }
  });

  test('KIND_ERROR 转成 transport-error', () => {
    const { events } = collect(
      wsBorsh.KIND_ERROR,
      wsBorsh.encodePayload(wsBorsh.schema.ErrorSchema, {
        refSeq: null,
        code: 42,
        message: 'boom',
        retryable: false,
      })
    );

    expect(events.length).toBe(1);
    const event = events[0] as Extract<GatewayTransportEvent, { type: 'transport-error' }>;
    expect(event.type).toBe('transport-error');
    expect(event.error.message).toBe('boom');
  });

  function collectTooOld(message: string) {
    return collect(
      wsBorsh.KIND_ERROR,
      wsBorsh.encodePayload(wsBorsh.schema.ErrorSchema, {
        refSeq: null,
        code: wsBorsh.ERROR_UNSUPPORTED_PROTOCOL,
        message,
        retryable: false,
      })
    );
  }

  test('canonical v1.1 门槛拒绝的 ERROR 转成 server-too-old，并带上被拒节点与版本', () => {
    const { handled, events } = collectTooOld(
      wsBorsh.formatCanonicalV11RequiredError({
        side: 'node',
        nodeId: 'a1b2c3d4e5f6',
        version: '1.1.22',
      })
    );

    expect(handled).toBe(true);
    expect(events).toEqual([
      {
        type: 'server-too-old',
        side: 'node',
        minVersion: wsBorsh.CANONICAL_V11_MIN_PEER_VERSION,
        version: '1.1.22',
        nodeId: 'a1b2c3d4e5f6',
      },
    ]);
  });

  test('本页面被拒时 side 为 client 且没有节点编号', () => {
    const { events } = collectTooOld(
      wsBorsh.formatCanonicalV11RequiredError({ side: 'client', version: '1.1.22' })
    );
    expect(events).toEqual([
      {
        type: 'server-too-old',
        side: 'client',
        minVersion: wsBorsh.CANONICAL_V11_MIN_PEER_VERSION,
        version: '1.1.22',
        nodeId: null,
      },
    ]);
  });

  test('节点编号与版本都未知时归一成 null', () => {
    const { events } = collectTooOld(
      wsBorsh.formatCanonicalV11RequiredError({ side: 'node', nodeId: null, version: null })
    );
    expect(events).toEqual([
      {
        type: 'server-too-old',
        side: 'node',
        minVersion: wsBorsh.CANONICAL_V11_MIN_PEER_VERSION,
        version: null,
        nodeId: null,
      },
    ]);
  });

  test('同码不同 message 的 ERROR 仍是 transport-error', () => {
    const { events } = collect(
      wsBorsh.KIND_ERROR,
      wsBorsh.encodePayload(wsBorsh.schema.ErrorSchema, {
        refSeq: null,
        code: wsBorsh.ERROR_UNSUPPORTED_PROTOCOL,
        message: 'Unsupported protocol version',
        retryable: false,
      })
    );
    expect(events.map((event) => event.type)).toEqual(['transport-error']);
  });

  test('未登记的 kind 被忽略且不产生事件', () => {
    const { handled, events } = collect(0xfffe, new Uint8Array([1, 2, 3]));
    expect(handled).toBe(false);
    expect(events).toEqual([]);
  });

  test('payload 损坏时向上抛出，由订阅侧处理', () => {
    expect(() =>
      decodeGatewayTransportMessage(wsBorsh.KIND_DEVICE_CONNECTED, new Uint8Array([0xff]), () => {})
    ).toThrow();
  });

  test('KIND_NODE_EVENT 带上 version / directCapable / name', () => {
    const payload = wsBorsh.encodePayload(wsBorsh.schema.NodeEventSchema, {
      nodeId: 'aa'.repeat(16),
      status: wsBorsh.NODE_EVENT_STATUS_ONLINE,
      reach: 'relay',
      inventory: '{"devices":[]}',
      version: '9.9.9',
      directCapable: true,
      name: 'studio',
      transport: null,
      rttMs: null,
      viaRelay: null,
      relayPresence: null,
    });
    expect(decodeNodeEventMessage(payload)).toEqual({
      type: 'node-event',
      nodeId: 'aa'.repeat(16),
      status: 'online',
      reach: 'relay',
      inventory: '{"devices":[]}',
      version: '9.9.9',
      directCapable: true,
      name: 'studio',
    });
  });

  test('KIND_CANONICAL_EVENT SourceGap resource_exhausted yields rebase-required', () => {
    const payload = wsBorsh.encodeCanonicalEventPayload({
      SourceGap: {
        reason: wsBorsh.SOURCE_GAP_REASON_RESOURCE_EXHAUSTED,
        scope: { Stream: {} },
      },
    });
    const { handled, events } = collect(wsBorsh.KIND_CANONICAL_EVENT, payload);
    expect(handled).toBe(true);
    expect(events).toEqual([{ type: 'rebase-required', reason: 'resource_exhausted' }]);
  });
  test('KIND_CANONICAL_EVENT never drops an unknown pane gap reason', () => {
    const epoch = new Uint8Array(16);
    const payload = wsBorsh.encodeCanonicalEventPayload({
      SourceGap: {
        reason: 255,
        scope: {
          Pane: {
            pane: { deviceId: 'dev', serverEpoch: epoch, paneId: '%1' },
            expectedPaneEpoch: epoch,
            availablePaneEpoch: epoch,
            expectedSeq: 1n,
            availableSeq: 2n,
          },
        },
      },
    });
    const { events } = collect(wsBorsh.KIND_CANONICAL_EVENT, payload);
    expect(events).toEqual([
      { type: 'rebase-required', deviceId: 'dev', paneId: '%1', reason: 'pane_gap' },
    ]);
  });
});
