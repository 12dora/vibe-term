import { canonicalPeerHost } from './address-class';
import { isoNow, logLine } from './mesh-log';

export const ENDPOINT_BACKOFF_MIN_MS = 60_000;
export const ENDPOINT_BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
/** 高 RTT 下的 socket 超时只算软失败，退避封顶 5 分钟，避免一次抖动把节点钉死 6 小时。 */
export const ENDPOINT_BACKOFF_SOFT_CAP_MS = 5 * 60 * 1000;
export const ENDPOINT_BACKOFF_IDLE_MS = 24 * 60 * 60 * 1000;

export type ReachabilityFailureKind =
  | 'timeout'
  | 'open-timeout'
  | 'refused'
  | 'unreachable'
  | 'reset'
  | 'untrusted';

const SOFT_FAILURE_KINDS = new Set<string>(['timeout', 'open-timeout']);
const HARD_FAILURE_KINDS = new Set<string>(['refused', 'unreachable', 'untrusted', 'reset']);
const REACHABILITY_FAILURE_KINDS = new Set<string>([...SOFT_FAILURE_KINDS, ...HARD_FAILURE_KINDS]);

export function isTimeoutFailureKind(kind: string): kind is 'timeout' | 'open-timeout' {
  return SOFT_FAILURE_KINDS.has(kind);
}

export function isReachabilityFailureKind(kind: string): kind is ReachabilityFailureKind {
  return REACHABILITY_FAILURE_KINDS.has(kind);
}

export type PeerEndpoint = { host: string; port: number };

export type EndpointBackoffState = {
  failures: number;
  lastFailedAt: number;
  nextEligibleAt: number;
};

export type PeerEndpointBackoffOptions = {
  now?: () => number;
  log?: (msg: string, at: Date) => void;
};

export type PeerRttSource = {
  peerRtt: (nodeId: string) => number | null;
  uplinkRtt: () => number | null;
};

const DEFAULT_PEER_RTT_MS = 300;

function validRtt(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function parsePeerEndpoint(url: string): PeerEndpoint | null {
  try {
    const parsed = new URL(url);
    const host = canonicalPeerHost(parsed.hostname);
    if (!host) return null;
    const rawPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'wss:' ? 443 : 80;
    if (!Number.isInteger(rawPort) || rawPort <= 0 || rawPort > 65535) return null;
    return { host, port: rawPort };
  } catch {
    return null;
  }
}

export function formatPeerEndpointAddr(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

export function canonicalEndpointSet(urls: string[]): string {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    const parsed = parsePeerEndpoint(url);
    if (!parsed) continue;
    const key = addrKey(parsed.host, parsed.port);
    if (seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  keys.sort();
  return keys.join('\n');
}

export function canonicalEndpointKey(url: string): string | null {
  const parsed = parsePeerEndpoint(url);
  return parsed ? addrKey(parsed.host, parsed.port) : null;
}

/** 按 canonical host/port 去重，保留每个地址第一次出现的 URL（调用方应先 rank）。 */
export function dedupeRankedPeerEndpoints(urls: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const url of urls) {
    const key = canonicalEndpointKey(url) ?? url;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

function addrKey(host: string, port: number): string {
  return `${host}|${port}`;
}

function shouldLogBackoff(failures: number): boolean {
  if (failures === 1 || failures === 3) return true;
  if (failures < 6) return false;
  let n = 6;
  while (n < failures) {
    const next = n * 2;
    if (next <= n) return false;
    n = next;
  }
  return n === failures;
}

function delayMs(failures: number, kind: string): number {
  const exp = ENDPOINT_BACKOFF_MIN_MS * 2 ** Math.max(0, failures - 1);
  const cap = isTimeoutFailureKind(kind) ? ENDPOINT_BACKOFF_SOFT_CAP_MS : ENDPOINT_BACKOFF_CAP_MS;
  return Math.min(cap, exp);
}

export class PeerEndpointBackoff {
  private readonly now: () => number;
  private readonly log: (msg: string, at: Date) => void;
  private readonly nodes = new Map<string, Map<string, EndpointBackoffState>>();
  private rttSource: PeerRttSource | null = null;

  constructor(opts: PeerEndpointBackoffOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.log =
      opts.log ??
      ((msg, at) => {
        logLine('[mesh][peer]', msg, at);
      });
  }

  bindRttSource(source: PeerRttSource): void {
    this.rttSource = source;
  }

  /** 该节点已测 RTT；未拨过则用 uplink 代理，再没有就 300 ms。 */
  rttMs(nodeId: string): number {
    const peer = this.rttSource?.peerRtt(nodeId.toLowerCase()) ?? this.rttSource?.peerRtt(nodeId);
    if (validRtt(peer)) return peer;
    const uplink = this.rttSource?.uplinkRtt();
    if (validRtt(uplink)) return uplink;
    return DEFAULT_PEER_RTT_MS;
  }

  eligible(nodeId: string, url: string, now = this.now()): boolean {
    this.prune(now);
    const state = this.lookup(nodeId, url);
    if (!state) return true;
    return now >= state.nextEligibleAt;
  }

  nextEligibleAt(nodeId: string, url: string): number | null {
    return this.lookup(nodeId, url)?.nextEligibleAt ?? null;
  }

  minWaitMs(nodeId: string, urls: string[], now = this.now()): number {
    let min = Number.POSITIVE_INFINITY;
    for (const url of urls) {
      const state = this.lookup(nodeId, url);
      if (!state) continue;
      const wait = state.nextEligibleAt - now;
      if (wait < min) min = wait;
    }
    return Number.isFinite(min) ? Math.max(0, min) : 0;
  }

  noteFailure(
    nodeId: string,
    url: string,
    kind: string,
    now = this.now()
  ): EndpointBackoffState | null {
    if (!isReachabilityFailureKind(kind)) return null;
    const parsed = parsePeerEndpoint(url);
    if (!parsed) return null;
    this.prune(now);
    const id = nodeId.toLowerCase();
    let addrs = this.nodes.get(id);
    if (!addrs) {
      addrs = new Map();
      this.nodes.set(id, addrs);
    }
    const key = addrKey(parsed.host, parsed.port);
    const prev = addrs.get(key);
    const failures = (prev?.failures ?? 0) + 1;
    const nextEligibleAt = now + delayMs(failures, kind);
    const state: EndpointBackoffState = { failures, lastFailedAt: now, nextEligibleAt };
    addrs.set(key, state);
    if (shouldLogBackoff(failures)) {
      const addr = formatPeerEndpointAddr(parsed.host, parsed.port);
      this.log(
        `endpoint backoff node=${id} addr=${addr} fails=${failures} next=${isoNow(new Date(nextEligibleAt))}`,
        new Date(now)
      );
    }
    return state;
  }

  /** 同一轮 dial 内每个 canonical 地址最多计一次失败。 */
  noteFailureOnce(
    seen: Set<string>,
    nodeId: string,
    url: string,
    kind: string,
    now = this.now()
  ): EndpointBackoffState | null {
    const key = canonicalEndpointKey(url) ?? url;
    if (seen.has(key)) return null;
    const state = this.noteFailure(nodeId, url, kind, now);
    if (state) seen.add(key);
    return state;
  }

  noteSuccess(nodeId: string, url: string, now = this.now()): void {
    const parsed = parsePeerEndpoint(url);
    if (!parsed) return;
    const id = nodeId.toLowerCase();
    const addrs = this.nodes.get(id);
    if (!addrs || addrs.size === 0) return;
    const addr = formatPeerEndpointAddr(parsed.host, parsed.port);
    this.nodes.delete(id);
    this.log(`endpoint recovered node=${id} addr=${addr}`, new Date(now));
  }

  resetNode(nodeId: string): void {
    this.nodes.delete(nodeId.toLowerCase());
  }

  resetAll(): void {
    this.nodes.clear();
  }

  prune(now = this.now()): void {
    const cutoff = now - ENDPOINT_BACKOFF_IDLE_MS;
    for (const [nodeId, addrs] of this.nodes) {
      for (const [key, state] of addrs) {
        if (state.lastFailedAt <= cutoff) addrs.delete(key);
      }
      if (addrs.size === 0) this.nodes.delete(nodeId);
    }
  }

  size(): number {
    let n = 0;
    for (const addrs of this.nodes.values()) n += addrs.size;
    return n;
  }

  private lookup(nodeId: string, url: string): EndpointBackoffState | undefined {
    const parsed = parsePeerEndpoint(url);
    if (!parsed) return undefined;
    return this.nodes.get(nodeId.toLowerCase())?.get(addrKey(parsed.host, parsed.port));
  }
}
