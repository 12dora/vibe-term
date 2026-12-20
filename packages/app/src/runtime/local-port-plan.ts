import { isDisabledPortValue, parsePort } from '../../../shared/src/env/parse';
import {
  DEFAULT_GATEWAY_PORT,
  DEFAULT_PEER_PORT,
  DEFAULT_TURN_PORT,
  DEFAULT_TURN_RELAY_PORT_RANGE,
  type PortPlanLive,
  type PortRange,
  type PortRole,
  type PortSpec,
  defaultRtcPortRange,
  formatPortList,
  isLoopbackHostname,
  parsePortRange,
  parsePublicHttpsPort,
  portPlanForRole,
} from '../../../shared/src/net';
import { isVibeTermRoleName, normalizeLegacyRoleName } from '../../../shared/src/roles';

export type PortPlanEnv = Record<string, string | undefined>;

export { parsePublicHttpsPort };

export function isGatewayExposed(bindHost: string | undefined): boolean {
  const host = bindHost?.trim();
  if (!host) return false;
  return !isLoopbackHostname(host);
}

export function portRoleFromEnv(env: PortPlanEnv): PortRole {
  const { name } = normalizeLegacyRoleName(env.VIBETERM_ROLES ?? '');
  return isVibeTermRoleName(name) ? name : 'standalone';
}

function parseTurnPortLive(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_TURN_PORT;
  if (isDisabledPortValue(raw)) return 0;
  return parsePort(raw, { fallback: DEFAULT_TURN_PORT });
}

export function portPlanLiveFromEnv(env: PortPlanEnv): PortPlanLive {
  const role = portRoleFromEnv(env);
  const rtcRange = parsePortRange(env.VIBETERM_RTC_PORT_RANGE ?? '');
  const turnRelayRange = parsePortRange(env.VIBETERM_TURN_RELAY_PORT_RANGE ?? '');
  return {
    gatewayPort: parsePort(env.GATEWAY_PORT, { fallback: DEFAULT_GATEWAY_PORT }),
    gatewayExposed: isGatewayExposed(env.VIBETERM_BIND_HOST),
    peerPort: parsePort(env.VIBETERM_PEER_PORT, { fallback: DEFAULT_PEER_PORT }),
    rtcRange: rtcRange ?? defaultRtcPortRange(role),
    turnPort: parseTurnPortLive(env.VIBETERM_TURN_PORT),
    turnRelayRange: turnRelayRange ?? { ...DEFAULT_TURN_RELAY_PORT_RANGE },
    publicHttpsPort: parsePublicHttpsPort(env.VIBETERM_RELAY_PUBLIC_URL),
  };
}

export function portPlanFromEnv(env: PortPlanEnv): PortSpec[] {
  return portPlanForRole(portRoleFromEnv(env), portPlanLiveFromEnv(env));
}

export function formatPortPlanForEnv(env: PortPlanEnv): string {
  return formatPortList(portPlanFromEnv(env));
}

export function portPlanLiveFromValues(input: {
  gatewayPort: number;
  bindHost: string;
  peerPort: number;
  rtcRange?: PortRange | null;
  turnPort?: number | 0;
  turnRelayRange?: PortRange;
  publicUrl?: string | null;
}): PortPlanLive {
  return {
    gatewayPort: input.gatewayPort,
    gatewayExposed: isGatewayExposed(input.bindHost),
    peerPort: input.peerPort,
    rtcRange: input.rtcRange ?? null,
    turnPort: input.turnPort ?? DEFAULT_TURN_PORT,
    turnRelayRange: input.turnRelayRange ?? { ...DEFAULT_TURN_RELAY_PORT_RANGE },
    publicHttpsPort: parsePublicHttpsPort(input.publicUrl),
  };
}
