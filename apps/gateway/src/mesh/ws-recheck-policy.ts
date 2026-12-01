import { logLine } from './mesh-log';

/**
 * live 为 DC 时回头复测 ws-secure：DC 走公网、ws-secure 走专线时，DC 晚高峰变慢不会自己让位。
 * 只在 auto、未降级、未暂停、live DC 稳定（≥ 3 个样本、存活 ≥ 60 s）且 RTT ≥ 50 ms 时拨 ws-secure 候选；
 * 候选 3 个 ping 都明显更快（shouldPromoteDirect）才替换。被拒后每对端退避 5 min 翻倍封顶 30 min。
 */
export const WS_RECHECK_MIN_DC_MS = 50;
export const WS_RECHECK_MIN_SAMPLES = 3;
export const WS_RECHECK_MIN_LINK_AGE_MS = 60_000;
export const WS_RECHECK_BACKOFF_START_MS = 5 * 60 * 1000;
export const WS_RECHECK_BACKOFF_CAP_MS = 30 * 60 * 1000;

let disabledLogged = false;

export function wsRecheckEnabled(): boolean {
  const enabled = process.env.VIBETERM_WS_RECHECK?.trim().toLowerCase() !== 'off';
  if (!enabled && !disabledLogged) {
    disabledLogged = true;
    logLine('[mesh][peer]', 'ws recheck disabled by VIBETERM_WS_RECHECK=off');
  }
  return enabled;
}

export function nextWsRecheckBackoffMs(prevMs: number | null | undefined): number {
  if (prevMs == null || prevMs <= 0) return WS_RECHECK_BACKOFF_START_MS;
  return Math.min(prevMs * 2, WS_RECHECK_BACKOFF_CAP_MS);
}

export type WsRecheckInput = {
  mode: string;
  degraded: boolean;
  paused: boolean;
  transport: string;
  retiring: boolean;
  rttMs: number | null;
  samples: number;
  linkAgeMs: number;
  hasWsEndpoints: boolean;
  isInitiator: boolean;
  busy: boolean;
  now: number;
  nextAt: number;
};

export type WsRecheckDecision = { recheck: true } | { recheck: false; reason: string };

function routeReason(input: WsRecheckInput): string | null {
  if (input.mode !== 'auto') return 'mode';
  if (input.degraded) return 'degraded';
  if (input.paused) return 'paused';
  if (input.transport !== 'dc' || input.retiring) return 'transport';
  return null;
}

function liveReason(input: WsRecheckInput): string | null {
  if (input.rttMs == null || !Number.isFinite(input.rttMs)) return 'no-rtt';
  if (input.samples < WS_RECHECK_MIN_SAMPLES) return 'samples';
  if (input.linkAgeMs < WS_RECHECK_MIN_LINK_AGE_MS) return 'age';
  if (input.rttMs < WS_RECHECK_MIN_DC_MS) return 'fast-dc';
  return null;
}

function dialReason(input: WsRecheckInput): string | null {
  if (!input.hasWsEndpoints) return 'no-endpoints';
  if (!input.isInitiator) return 'answerer';
  if (input.busy) return 'inflight';
  if (input.now < input.nextAt) return 'backoff';
  return null;
}

export function decideWsRecheck(input: WsRecheckInput): WsRecheckDecision {
  const blocked = routeReason(input) ?? liveReason(input) ?? dialReason(input);
  return blocked ? { recheck: false, reason: blocked } : { recheck: true };
}

export function resetWsRecheckEnvLogForTest(): void {
  disabledLogged = false;
}
