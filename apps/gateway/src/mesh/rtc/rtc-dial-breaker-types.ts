import type {
  DcRearmSource,
  RtcDialBreakerResetEvent,
  RtcDialBreakerTripEvent,
} from './rtc-dial-breaker';
import type { ProbeJitter } from './rtc-force-probe';

export type RtcDialBreakerDisableEvent = {
  peer: string;
  fails: number;
  disableAfter: number;
};

export type RtcDialBreakerRearmEvent = {
  peer: string;
  source: DcRearmSource;
  levelBefore: number;
  levelAfter: number;
};

export type RtcDialBreakerOptions = {
  now?: () => number;
  breakerMs?: number;
  failLimit?: number;
  healthyMs?: number;
  maxMs?: number;
  disableAfter?: number;
  forceProbeMs?: number;
  /** 缺省不加抖动。网关工厂使用按对端 id 散列的抖动。 */
  probeJitterMs?: ProbeJitter;
  onTrip?: (event: RtcDialBreakerTripEvent) => void;
  onReset?: (event: RtcDialBreakerResetEvent) => void;
  onDisable?: (event: RtcDialBreakerDisableEvent) => void;
  onRearm?: (event: RtcDialBreakerRearmEvent) => void;
};
