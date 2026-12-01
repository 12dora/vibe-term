export type PeerRouteRecord = {
  consecutiveSlow: number;
  firstSlowAt: number | null;
  backoffUntil: number;
  backoffMs: number;
  degraded: boolean;
  /** 未降级 DC 测量被拒后的短退避，不把节点标成 degraded。 */
  promoteBackoffUntil: number;
  /** 上一次 DC 晋升退避时长，被拒翻倍；DC 装上或 live transport 变了就清零。 */
  promoteBackoffMs: number;
  /** 上一次被拒时的 live transport。 */
  promoteBackoffTransport: string | null;
};

export function emptyRouteRecord(): PeerRouteRecord {
  return {
    consecutiveSlow: 0,
    firstSlowAt: null,
    backoffUntil: 0,
    backoffMs: 0,
    degraded: false,
    promoteBackoffUntil: 0,
    promoteBackoffMs: 0,
    promoteBackoffTransport: null,
  };
}

export function formatRouteSwitch(input: {
  peer: string;
  from: string;
  to: string;
  directMs: number | null;
  relayMs: number | null;
  /** 直连换直连时对照的是旧直连 RTT，打成 live_ms。 */
  refKey?: 'relay_ms' | 'live_ms';
}): string {
  const direct = input.directMs == null ? '-' : String(Math.round(input.directMs));
  const relay = input.relayMs == null ? '-' : String(Math.round(input.relayMs));
  const key = input.refKey ?? 'relay_ms';
  return `route_switch peer=${input.peer} from=${input.from} to=${input.to} direct_ms=${direct} ${key}=${relay}`;
}
