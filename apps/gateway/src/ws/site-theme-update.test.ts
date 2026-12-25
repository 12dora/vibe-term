import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import {
  CLIENT_CAPABILITY_HELLO_SCREEN_INTENT_V1,
  CLIENT_CAPABILITY_HELLO_THEME_V1,
  wsBorsh,
} from '@vibeterm/shared';
import { ensureSiteSettingsInitialized, getSiteSettings, updateSiteSettings } from '../db';
import { runMigrations } from '../db/migrate';
import { WebSocketServer } from './index';
import { type BorshTestWs, createBorshTestWs, setupConnectionEntry } from './test-helpers';

beforeAll(() => {
  runMigrations();
  ensureSiteSettingsInitialized();
});

function createBorshWs() {
  return createBorshTestWs({ session: true });
}

// theme 更新现在还伴随 KIND_SETTINGS_UPDATE 通用事件，取最后一帧 SITE_THEME_UPDATE 解码
function lastSiteThemeUpdateS2C(sent: Uint8Array[]) {
  const frames = sent
    .map((message) => wsBorsh.decodeEnvelope(message))
    .filter((envelope) => envelope.kind === wsBorsh.KIND_SITE_THEME_UPDATE);
  expect(frames.length).toBeGreaterThan(0);
  return wsBorsh.decodePayload(
    wsBorsh.schema.SiteThemeUpdateS2CSchema,
    frames[frames.length - 1].payload
  );
}

describe('WebSocketServer site theme update', () => {
  test('broadcasts S2C to all connected clients including sender', () => {
    const server = new WebSocketServer() as any;
    const ws1 = createBorshWs();
    const ws2 = createBorshWs();

    server.connectedClients = new Set([ws1, ws2]);

    server.handleSiteThemeUpdate(ws1, { theme: wsBorsh.SITE_THEME_LIGHT });

    expect(ws1.sent.length).toBeGreaterThanOrEqual(1);
    expect(ws2.sent.length).toBeGreaterThanOrEqual(1);

    const decoded1 = lastSiteThemeUpdateS2C(ws1.sent);
    const decoded2 = lastSiteThemeUpdateS2C(ws2.sent);
    expect(decoded1.theme).toBe(wsBorsh.SITE_THEME_LIGHT);
    expect(decoded2.theme).toBe(wsBorsh.SITE_THEME_LIGHT);
    expect(typeof decoded1.serverTimestamp).toBe('bigint');
    expect(decoded1.serverTimestamp).toBe(decoded2.serverTimestamp);
  });

  test('rejects invalid theme value', () => {
    const server = new WebSocketServer() as any;
    const ws = createBorshWs();
    server.connectedClients = new Set([ws]);
    const sendErrorSpy: Array<{ code: number; msg: string }> = [];
    server.sendError = (
      _w: unknown,
      _seq: number | null,
      code: number,
      msg: string,
      _retryable: boolean
    ) => {
      sendErrorSpy.push({ code, msg });
    };

    server.handleSiteThemeUpdate(ws, { theme: 42 });
    expect(sendErrorSpy.length).toBe(1);
    expect(sendErrorSpy[0].code).toBe(wsBorsh.ERROR_PAYLOAD_DECODE_FAILED);
    expect(ws.sent.length).toBe(0);
  });

  test('writes theme to SiteSettings DB', () => {
    const server = new WebSocketServer() as any;
    const ws = createBorshWs();
    server.connectedClients = new Set([ws]);

    updateSiteSettings({ theme: 'dark' });
    server.handleSiteThemeUpdate(ws, { theme: wsBorsh.SITE_THEME_LIGHT });

    expect(getSiteSettings().theme).toBe('light');
  });

  test('last-writer-wins: two clients send concurrently, last processed wins', () => {
    const server = new WebSocketServer() as any;
    const ws1 = createBorshWs();
    const ws2 = createBorshWs();
    server.connectedClients = new Set([ws1, ws2]);

    updateSiteSettings({ theme: 'dark' });

    server.handleSiteThemeUpdate(ws1, { theme: wsBorsh.SITE_THEME_LIGHT });
    const ts1 = lastSiteThemeUpdateS2C(ws1.sent).serverTimestamp;

    server.handleSiteThemeUpdate(ws2, { theme: wsBorsh.SITE_THEME_DARK });
    const ts2 = lastSiteThemeUpdateS2C(ws2.sent).serverTimestamp;

    expect(ts2).toBeGreaterThan(ts1);
    expect(getSiteSettings().theme).toBe('dark');
  });

  test('serverTimestamp strictly increasing across consecutive updates', () => {
    const server = new WebSocketServer() as any;
    const ws = createBorshWs();
    server.connectedClients = new Set([ws]);

    server.handleSiteThemeUpdate(ws, { theme: wsBorsh.SITE_THEME_LIGHT });
    const ts1 = lastSiteThemeUpdateS2C(ws.sent).serverTimestamp;

    server.handleSiteThemeUpdate(ws, { theme: wsBorsh.SITE_THEME_DARK });
    const ts2 = lastSiteThemeUpdateS2C(ws.sent).serverTimestamp;

    expect(ts2).toBeGreaterThan(ts1);
  });

  test('triggers window-style update for all connected devices', () => {
    const server = new WebSocketServer() as any;
    const ws = createBorshWs();
    server.connectedClients = new Set([ws]);

    const setWindowStyleCalls: string[] = [];
    setupConnectionEntry(server, {
      deviceId: 'device-a',
      ws,
      runtime: {
        setWindowStyle(style: string) {
          setWindowStyleCalls.push(style);
        },
      },
    });
    setupConnectionEntry(server, {
      deviceId: 'device-b',
      ws,
      runtime: {
        setWindowStyle(style: string) {
          setWindowStyleCalls.push(style);
        },
      },
    });

    server.handleSiteThemeUpdate(ws, { theme: wsBorsh.SITE_THEME_LIGHT });

    expect(setWindowStyleCalls.length).toBe(2);
    for (const style of setWindowStyleCalls) {
      expect(style).toContain('fg=');
      expect(style).toContain('bg=');
    }
  });
});

const HELLO_THEME_KINDS = [wsBorsh.KIND_HELLO_S2C, wsBorsh.KIND_SITE_THEME_UPDATE];
const SHARE_SCOPE = { shareId: 'sh1', deviceId: 'device-a', windowId: '@1' };

function sendHello(
  server: WebSocketServer,
  ws: BorshTestWs,
  opts: {
    clientImpl?: string;
    clientVersion?: string;
    withIntent?: boolean;
    withThemeCap?: boolean;
  } = {}
) {
  const screenIntent = opts.withIntent
    ? {
        requestId: new Uint8Array(16).fill(0x21),
        deviceId: 'device-a',
        windowId: null,
        paneId: '%1',
        byteLimit: 4096,
      }
    : null;
  const clientCapabilities: string[] = [];
  if (opts.withThemeCap !== false) clientCapabilities.push(CLIENT_CAPABILITY_HELLO_THEME_V1);
  if (screenIntent) clientCapabilities.push(CLIENT_CAPABILITY_HELLO_SCREEN_INTENT_V1);
  const payload = wsBorsh.encodeHelloC2S({
    clientImpl: opts.clientImpl ?? 'vibeterm-fe',
    clientVersion: opts.clientVersion ?? '2.3.0',
    maxFrameBytes: wsBorsh.DEFAULT_MAX_FRAME_BYTES,
    supportsCompression: false,
    supportsDiffSnapshot: false,
    clientCapabilities,
    screenIntent,
  });
  return server.handleBorshMessage(ws, wsBorsh.KIND_HELLO_C2S, 1, payload);
}

const decodeKinds = (sent: Uint8Array[]) => sent.map((f) => wsBorsh.decodeEnvelope(f).kind);

describe('WebSocketServer HELLO initial site theme sync', () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanup.splice(0)) fn();
  });
  const openWs = (server: WebSocketServer, ws = createBorshTestWs(), share = false) => {
    server.handleOpen(ws, share ? { shareScope: SHARE_SCOPE } : undefined);
    cleanup.push(() => server.closeSession(ws, 1000, 'cleanup'));
    return ws;
  };

  test('sends unicast SITE_THEME_UPDATE right after HELLO_S2C and before screen intent', async () => {
    const server = new WebSocketServer();
    server.currentTheme = 'light';
    const [existingWs, reconnectingWs] = [openWs(server), openWs(server)];
    const kindsBeforeIntent: number[] = [];
    server.getOrCreateCanonicalSession(reconnectingWs).applyHelloScreenIntent = async () => {
      kindsBeforeIntent.push(...decodeKinds(reconnectingWs.sent));
    };
    await sendHello(server, reconnectingWs, { withIntent: true });
    expect(kindsBeforeIntent).toEqual(HELLO_THEME_KINDS);
    expect(decodeKinds(reconnectingWs.sent)).toEqual(HELLO_THEME_KINDS);
    const decoded = lastSiteThemeUpdateS2C(reconnectingWs.sent);
    expect(decoded.theme).toBe(wsBorsh.SITE_THEME_LIGHT);
    expect(decoded.serverTimestamp).toBeGreaterThan(0n);
    expect(existingWs.sent).toHaveLength(0);
  });

  test('sends latest theme with monotonic timestamp without disturbing existing clients', async () => {
    const server = new WebSocketServer();
    const wsA = openWs(server);
    server.handleSiteThemeUpdate(wsA, { theme: wsBorsh.SITE_THEME_LIGHT });
    server.handleSiteThemeUpdate(wsA, { theme: wsBorsh.SITE_THEME_DARK });
    const tsDark = lastSiteThemeUpdateS2C(wsA.sent).serverTimestamp;
    const wsACountBeforeHello = wsA.sent.length;
    const wsB = openWs(server);
    await sendHello(server, wsB);
    expect(decodeKinds(wsB.sent)).toEqual(HELLO_THEME_KINDS);
    const decoded = lastSiteThemeUpdateS2C(wsB.sent);
    expect(decoded.theme).toBe(wsBorsh.SITE_THEME_DARK);
    expect(decoded.serverTimestamp).toBeGreaterThan(tsDark);
    expect(wsA.sent).toHaveLength(wsACountBeforeHello);
  });

  test('sends the theme to the legacy tmex-fe web bundle as well', async () => {
    const server = new WebSocketServer();
    server.currentTheme = 'light';
    const ws = openWs(server);
    await sendHello(server, ws, { clientImpl: 'tmex-fe' });
    expect(decodeKinds(ws.sent)).toEqual(HELLO_THEME_KINDS);
  });

  test('skips unadvertised older client without hello-theme-v1 capability', async () => {
    const server = new WebSocketServer();
    server.currentTheme = 'light';
    const ws = openWs(server);
    await sendHello(server, ws, { withThemeCap: false });
    expect(decodeKinds(ws.sent)).toEqual([wsBorsh.KIND_HELLO_S2C]);
  });

  test('skips uninitialized theme, share, CLI, and non-web-frontend sessions', async () => {
    const server = new WebSocketServer();
    const cases: Array<['light' | null, string?, boolean?]> = [
      [null],
      ['light', 'vibeterm-fe', true],
      ['light', 'vibeterm-cli'],
      ['light', 'vibex-companion'],
    ];
    for (const [theme, clientImpl, share] of cases) {
      server.currentTheme = theme;
      const ws = openWs(server, createBorshTestWs(), share);
      await sendHello(server, ws, { clientImpl });
      expect(decodeKinds(ws.sent)).toEqual([wsBorsh.KIND_HELLO_S2C]);
    }
  });

  test('skips rejected and closed sessions', async () => {
    const server = new WebSocketServer();
    server.currentTheme = 'light';
    const [oldWs, malformedWs, closedBeforeWs] = [openWs(server), openWs(server), openWs(server)];
    const closedDuringWs: BorshTestWs = openWs(
      server,
      createBorshTestWs({
        send(bytes) {
          this.sent.push(bytes);
          if (wsBorsh.decodeEnvelope(bytes).kind === wsBorsh.KIND_HELLO_S2C)
            server.closeSession(closedDuringWs, 1006, 'closed');
        },
      })
    );
    await sendHello(server, oldWs, { clientVersion: '1.1.22' });
    expect(decodeKinds(oldWs.sent)).toEqual([wsBorsh.KIND_ERROR]);
    expect(oldWs.closed).toBe(true);
    await server.handleBorshMessage(malformedWs, wsBorsh.KIND_HELLO_C2S, 1, new Uint8Array([0xff]));
    expect(decodeKinds(malformedWs.sent)).toEqual([wsBorsh.KIND_ERROR]);
    server.closeSession(closedBeforeWs, 1000, 'closed');
    await sendHello(server, closedBeforeWs);
    server.sendCurrentSiteTheme(closedBeforeWs);
    expect(closedBeforeWs.sent).toHaveLength(0);
    await sendHello(server, closedDuringWs);
    expect(decodeKinds(closedDuringWs.sent)).toEqual([wsBorsh.KIND_HELLO_S2C]);
  });
});
