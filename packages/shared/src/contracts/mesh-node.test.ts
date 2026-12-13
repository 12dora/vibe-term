import { describe, expect, test } from 'bun:test';
import {
  DIRECT_FAILURE_CODES,
  type DirectFailureCode,
  MESH_NODE_REACH_KINDS,
  normalizeMeshNodeReach,
} from './mesh-node';

describe('DIRECT_FAILURE_CODES', () => {
  test('array is the DirectFailureCode source', () => {
    const codes: DirectFailureCode[] = [...DIRECT_FAILURE_CODES];
    expect(codes).toEqual([
      'timeout',
      'refused',
      'unreachable',
      'reset',
      'tls',
      'handshake',
      'revoked',
      'untrusted',
      'backoff',
      'no_endpoints',
      'ice_failed',
      'no_candidates',
      'dc_open_timeout',
      'dc_closed',
      'liveness_timeout',
      'signal_dropped',
      'signaling_state',
      'rtc_unavailable',
      'not_direct_capable',
      'breaker_cooling',
      'breaker_paused',
      'aborted',
      'no_srflx',
      'stun_unconfigured',
      'other',
    ]);
  });
});

describe('normalizeMeshNodeReach', () => {
  test('已知分类原样返回，其余收敛为 null', () => {
    expect([...MESH_NODE_REACH_KINDS]).toEqual(['lan', 'wan', 'relay']);
    for (const kind of MESH_NODE_REACH_KINDS) expect(normalizeMeshNodeReach(kind)).toBe(kind);
    for (const bad of ['', 'LAN', 'direct', null, undefined, 1]) {
      expect(normalizeMeshNodeReach(bad)).toBeNull();
    }
  });
});
