import { describe, expect, it } from 'bun:test';
import {
  isRelayOnly,
  isRelayRoleName,
  isStandaloneRoles,
  isVibeTermRoleName,
  normalizeLegacyRoleName,
  parseVibeTermRoleName,
  parseVibeTermRoles,
  roleNameFromFlags,
  rolesFromName,
  servesGatewayApp,
} from './roles';

const STANDALONE = { node: false, relay: false };
const NODE = { node: true, relay: false };
const RELAY = { node: false, relay: true };
const RELAY_NODE = { node: true, relay: true };

describe('isVibeTermRoleName', () => {
  it('接受受支持的角色名', () => {
    expect(isVibeTermRoleName('standalone')).toBe(true);
    expect(isVibeTermRoleName('node')).toBe(true);
    expect(isVibeTermRoleName('relay')).toBe(true);
    expect(isVibeTermRoleName('relay,node')).toBe(true);
  });

  it('拒绝其它写法', () => {
    for (const raw of [
      '',
      'hub',
      'hub,node',
      'node,hub',
      'HUB,NODE',
      'hub,node,extra',
      'node,relay',
    ]) {
      expect(isVibeTermRoleName(raw)).toBe(false);
    }
  });
});

describe('isRelayRoleName', () => {
  it('仅接受 relay 与 relay,node', () => {
    expect(isRelayRoleName('relay')).toBe(true);
    expect(isRelayRoleName('relay,node')).toBe(true);
    for (const raw of ['standalone', 'node', '', 'hub,node', null, undefined, 123]) {
      expect(isRelayRoleName(raw)).toBe(false);
    }
  });
});

describe('normalizeLegacyRoleName', () => {
  it('把 leftover hub,node 映射为 node', () => {
    expect(normalizeLegacyRoleName('hub,node')).toEqual({ name: 'node', legacy: true });
    expect(normalizeLegacyRoleName('  hub,node  ')).toEqual({ name: 'node', legacy: true });
    expect(normalizeLegacyRoleName('hub, node')).toEqual({ name: 'node', legacy: true });
    expect(normalizeLegacyRoleName('hub ,node')).toEqual({ name: 'node', legacy: true });
  });

  it('其余字符串 trim 后原样返回', () => {
    expect(normalizeLegacyRoleName('node')).toEqual({ name: 'node', legacy: false });
    expect(normalizeLegacyRoleName(' relay,node ')).toEqual({ name: 'relay,node', legacy: false });
    expect(normalizeLegacyRoleName('hub')).toEqual({ name: 'hub', legacy: false });
    expect(normalizeLegacyRoleName('HUB,NODE')).toEqual({ name: 'HUB,NODE', legacy: false });
    expect(normalizeLegacyRoleName('')).toEqual({ name: '', legacy: false });
  });
});

describe('rolesFromName / roleNameFromFlags', () => {
  it('名称与标志位互转', () => {
    expect(rolesFromName('standalone')).toEqual(STANDALONE);
    expect(rolesFromName('node')).toEqual(NODE);
    expect(rolesFromName('relay')).toEqual(RELAY);
    expect(rolesFromName('relay,node')).toEqual(RELAY_NODE);

    expect(roleNameFromFlags(STANDALONE)).toBe('standalone');
    expect(roleNameFromFlags(NODE)).toBe('node');
    expect(roleNameFromFlags(RELAY)).toBe('relay');
    expect(roleNameFromFlags(RELAY_NODE)).toBe('relay,node');
  });
});

describe('isStandaloneRoles', () => {
  it('只有两个标志位全 false 才是 standalone', () => {
    expect(isStandaloneRoles(STANDALONE)).toBe(true);
    expect(isStandaloneRoles(NODE)).toBe(false);
    expect(isStandaloneRoles(RELAY)).toBe(false);
    expect(isStandaloneRoles(RELAY_NODE)).toBe(false);
  });
});

const ROLE_ERROR = 'VIBETERM_ROLES must be one of standalone | node | relay | relay,node';

describe('parseVibeTermRoles', () => {
  // 必须排在前面：告警只打一次。
  it('把 leftover hub,node 映射为 node 且只告警一次', () => {
    const warn = console.warn;
    const messages: string[] = [];
    console.warn = (...args: unknown[]) => {
      messages.push(String(args[0]));
    };
    try {
      expect(parseVibeTermRoles('hub,node')).toEqual(NODE);
      expect(parseVibeTermRoles('hub, node')).toEqual(NODE);
      expect(parseVibeTermRoleName('  hub , node  ')).toBe('node');
    } finally {
      console.warn = warn;
    }
    expect(messages).toEqual([
      '[roles] VIBETERM_ROLES=hub,node is no longer supported; running as node',
    ]);
  });

  it('未设置、空串、纯空白都是 standalone', () => {
    for (const raw of [undefined, '', '   ']) {
      expect(parseVibeTermRoles(raw)).toEqual(STANDALONE);
    }
  });

  it('接受四个合法值并去空白', () => {
    expect(parseVibeTermRoles('standalone')).toEqual(STANDALONE);
    expect(parseVibeTermRoles('node')).toEqual(NODE);
    expect(parseVibeTermRoles('relay')).toEqual(RELAY);
    expect(parseVibeTermRoles('relay,node')).toEqual(RELAY_NODE);
    expect(parseVibeTermRoles('  node  ')).toEqual(NODE);
  });

  it('拒绝其它写法', () => {
    for (const raw of [
      'hub',
      'node,hub',
      'standalone,node',
      'hub,node,node',
      'HUB,NODE',
      'hub,relay',
      'node,relay',
      'relay,hub,node',
    ]) {
      expect(() => parseVibeTermRoles(raw)).toThrow(ROLE_ERROR);
    }
  });

  it('单个角色名只有 undefined 取默认值', () => {
    expect(parseVibeTermRoleName(undefined)).toBe('standalone');
    expect(() => parseVibeTermRoleName('')).toThrow(ROLE_ERROR);
    expect(() => parseVibeTermRoleName('   ')).toThrow(ROLE_ERROR);
  });
});

describe('isRelayOnly / servesGatewayApp', () => {
  it('只有纯 relay 不承载网关应用面', () => {
    for (const roles of [STANDALONE, NODE, RELAY_NODE]) {
      expect(isRelayOnly(roles)).toBe(false);
      expect(servesGatewayApp(roles)).toBe(true);
    }
    expect(isRelayOnly(RELAY)).toBe(true);
    expect(servesGatewayApp(RELAY)).toBe(false);
  });
});
