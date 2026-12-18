// mesh 成员列表的宿主级单例 store：`/api/auth/mode` 与 `/api/mesh/nodes` 的状态、
// NODE_EVENT 的就地投影，以及冷启动的三条兜底（localStorage 首帧缓存、有界重试、恢复信号）。
//
// 为什么不用 react-query：这份列表是**入口级**的（永远打 entry 自身，不带 `/n/:id` 前缀），
// 而侧边栏/设备页可能挂在任意 node 的 QueryClient 下——放进某个 node 的缓存会在切 node 时
// 重复拉取，也拿不到跨边界的实时事件。用一个模块级 store + useSyncExternalStore 更直接。

import { isAuthTransitionActive } from '@/auth/auth-transition';
import { SELF_NODE_ID } from '@vibeterm/api-client';
import type {
  AuthApi,
  AuthModeResponse,
  MeshNode,
  MeshNodesResponse,
} from '@vibeterm/api-client/auth/index';
import { defaultAuthApi } from '@vibeterm/api-client/auth/index';
import { errorMessage } from '@vibeterm/shared';
import { createStateStore } from './create-polling-store';
import { clearDirectLinkUnavailableFor } from './direct-link-availability';
import { isMeshNodePaused } from './merge-nodes';
import type { NodeEventPayload } from './mesh-events';
import { clearMeshNodesCache, readMeshNodesCache, writeMeshNodesCache } from './mesh-nodes-cache';
import { type RetrySchedulerOptions, createRetryScheduler, onPageRecovery } from './mesh-recovery';
import { noteMeshNodesOnline } from './node-unreachable-backoff';

/** NODE_EVENT 投影到列表：只改已知 node 的在线态 / 到达路径 / inventory，不新增行。 */
export function patchNodesWithEvent(nodes: MeshNode[], event: NodeEventPayload): MeshNode[] {
  // revoked 的 node 直接从列表移除：证书已失效，任何操作都不该再指向它。
  if (event.status === 'revoked') {
    const filtered = nodes.filter((node) => node.id !== event.nodeId);
    return filtered.length === nodes.length ? nodes : filtered;
  }
  let changed = false;
  const next = nodes.map((node) => {
    if (node.id !== event.nodeId) return node;
    changed = true;
    const online = event.status === 'online';
    const transport = online ? pick(event.transport, node.transport) : null;
    const reach = online ? event.reach : null;
    // 只 REST 下发的链路现场（对端地址、建立时刻、未直连原因）：事件里没有这几段。承载与到达
    // 路径都没变才是同一条链路，可以留用；一旦换了链路，旧地址与旧时长必须清掉，否则会一直显示
    // 到下一次轮询。
    const sameLink = online && transport === (node.transport ?? null) && reach === node.reach;
    return {
      ...node,
      online,
      reach,
      transport,
      rttMs: online ? pick(event.rttMs, node.rttMs) : null,
      peerAddress: sameLink ? (node.peerAddress ?? null) : null,
      linkSinceAt: sameLink ? (node.linkSinceAt ?? null) : null,
      directFailure: sameLink ? (node.directFailure ?? null) : null,
      // 走哪台中继：事件带了就以事件为准（换链路时它本来就该跟着换），没带才看是不是同一条
      // 链路——不是就清掉，否则界面会一直指着上一条链路的中继。
      viaRelay: online ? carry(event.viaRelay, node.viaRelay, sameLink) : null,
      // 在哪几台中继上在线是对端自己的属性，与本机挑了哪条链路无关，换链路不必清。
      relayPresence: online ? (pick(event.relayPresence, node.relayPresence) ?? []) : [],
      inventory: event.inventory ?? node.inventory,
      version: event.version ?? versionOf(event.inventory) ?? node.version,
      direct_capable: event.direct_capable ?? node.direct_capable,
      name: event.name ?? node.name,
      // 事件没带 paused（老壳）时保留当前旗标，避免上下线把暂停机冲回侧栏。
      paused: pick(event.paused, isMeshNodePaused(node) ? true : undefined) === true,
    } as MeshNode;
  });
  return changed ? next : nodes;
}

/** 事件里没带这一段（老 node 的帧）时保留上一次列表里的值，别把已知信息清成未知。 */
function pick<T>(fromEvent: T | undefined, previous: T | undefined): T | null {
  if (fromEvent !== undefined) return fromEvent;
  return previous ?? null;
}

/** 同 `pick`，但只在还是同一条链路时才留用上一份：换了链路，旧值就是错的。 */
function carry<T>(fromEvent: T | undefined, previous: T | undefined, sameLink: boolean): T | null {
  if (fromEvent !== undefined) return fromEvent;
  return sameLink ? (previous ?? null) : null;
}

function versionOf(inventory: unknown): string | null {
  if (!inventory || typeof inventory !== 'object') return null;
  const value = (inventory as { version?: unknown }).version;
  return typeof value === 'string' ? value : null;
}

// ---------------------------------------------------------------------------
// 宿主级 store
// ---------------------------------------------------------------------------

export interface MeshNodesState {
  nodes: MeshNode[];
  /** entry 自身的 nodeId（来自 `/api/auth/mode`），未知为 `null`。 */
  entryNodeId: string | null;
  /** `/api/auth/mode` 的结果；standalone 时 `mode==='none'`，此时不发任何 `/api/mesh/*` 请求。 */
  mode: AuthModeResponse | null;
  modeLoaded: boolean;
  loading: boolean;
  error: string | null;
  loadedAt: number | null;
  /** 当前 `nodes` 来自 localStorage 兜底缓存，还没被任何一次 REST 换过。 */
  stale: boolean;
  /**
   * 已 admit、但上级还没把状态块解开的成员数（名字仍是 raw id、inventory 为空）。
   * 旧网关不下发这一段，此时为 `null`＝不知道，判就绪要退回中继侧的成员数交叉验证。
   */
  pendingMembers: number | null;
  /** 待同步成员的 id：已经在 `nodes` 里的那几行就地画占位，其余才另补占位分组。 */
  pendingMemberIds: string[] | null;
  /** 本机见过的最高成员列表版本；旧网关不下发为 `null`。 */
  listVersion: number | null;
  /**
   * 上一次成功的 `/api/auth/mode` 是不是 mesh（来自缓存）。只用来在 `modeLoaded` 之前
   * 决定要不要渲染聚合视图 / 起 `/api/mesh/nodes`，**不**替代 `mode` 本身——鉴权相关的
   * 字段（通行密钥二次验证、本机登录状态）绝不能从盘上恢复。
   */
  cachedMesh: boolean;
}

const EMPTY_STATE: MeshNodesState = {
  nodes: [],
  entryNodeId: null,
  mode: null,
  modeLoaded: false,
  loading: false,
  error: null,
  loadedAt: null,
  stale: false,
  pendingMembers: null,
  pendingMemberIds: null,
  listVersion: null,
  cachedMesh: false,
};

// 本页认定「必须在本页重新登录」的 node。列表里的 `loggedIn` 只反映 Cookie 在不在，
// 别的标签页登录、Cookie 来回出现都不代表本页能签名；只有本页登录成功（`markLoggedIn`）
// 或身份重置才解除。
const needsPageLogin = new Set<string>();
// 最近一份列表里服务端给的原始登录态：落盘只写它，本页的覆盖不进缓存。
const sourceLoggedIn = new Map<string, boolean>();

export function clearMeshLoginOverrides(): void {
  needsPageLogin.clear();
}

function applyPageLogin(nodes: MeshNode[]): MeshNode[] {
  sourceLoggedIn.clear();
  return nodes.map((node) => {
    sourceLoggedIn.set(node.id, node.loggedIn);
    return node.loggedIn && needsPageLogin.has(node.id) ? { ...node, loggedIn: false } : node;
  });
}

const store = createStateStore<MeshNodesState>(EMPTY_STATE, () => {
  modePromise = null;
  inFlight = null;
  trailingRequested = false;
  modeRetry.reset();
  nodesRetry.reset();
  clearMeshLoginOverrides();
  sourceLoggedIn.clear();
  clearMeshNodesCache();
});
const setState = store.set;

export const getMeshNodesState = store.get;
export const subscribeMeshNodes = store.subscribe;

/** 仅测试使用：直接注入一份状态。 */
export const setMeshNodesStateForTest = store.set;

export const resetMeshNodesStateForTest = store.reset;

let modeRetry = createRetryScheduler();
let nodesRetry = createRetryScheduler();

/** 仅测试使用：把恢复重试的定时器换成可控的一份（并清掉在途的）。 */
export function setRetrySchedulersForTest(options: RetrySchedulerOptions = {}): void {
  modeRetry.reset();
  nodesRetry.reset();
  modeRetry = createRetryScheduler(options);
  nodesRetry = createRetryScheduler(options);
  modeSettled = false;
}

/** 模块加载时把上次的列表读回来当第一帧；REST 落地即整份换掉。 */
export function hydrateMeshNodesFromCache(): boolean {
  const cached = readMeshNodesCache();
  if (!cached) return false;
  setState({
    nodes: applyPageLogin(cached.nodes),
    entryNodeId: cached.entryNodeId,
    cachedMesh: cached.mesh,
    stale: true,
  });
  return true;
}

hydrateMeshNodesFromCache();

function persistMeshNodes(): void {
  const snapshot = store.get();
  if (snapshot.mode !== null && snapshot.mode.mode !== 'mesh') return;
  writeMeshNodesCache({
    mesh: true,
    entryNodeId: snapshot.entryNodeId,
    nodes: snapshot.nodes.map((node) => {
      const loggedIn = sourceLoggedIn.get(node.id);
      return loggedIn === undefined || loggedIn === node.loggedIn ? node : { ...node, loggedIn };
    }),
    savedAt: Date.now(),
  });
}

let modePromise: Promise<void> | null = null;
/** 至少成功拉到过一次 `/api/auth/mode`；没有的话恢复信号要重试。 */
let modeSettled = false;

function applyAuthMode(mode: AuthModeResponse): void {
  const previous = store.get();
  const entryNodeId = mode.nodeId || null;
  // entry 换人（或退回 standalone）：缓存里那份属于上一个身份，整份丢掉。
  const entryChanged = previous.entryNodeId !== entryNodeId;
  const stale = previous.stale && (mode.mode !== 'mesh' || entryChanged);
  if (stale || mode.mode !== 'mesh' || (previous.entryNodeId && entryChanged)) {
    clearMeshLoginOverrides();
  }
  if (stale || mode.mode !== 'mesh') clearMeshNodesCache();
  setState({
    mode,
    modeLoaded: true,
    entryNodeId,
    cachedMesh: mode.mode === 'mesh',
    ...(stale ? { nodes: [], stale: false } : {}),
  });
}

/**
 * `/api/auth/mode` 全宿主只拉一次（standalone 判定与 entry nodeId 都从这里来）。
 *
 * 失败**不再**被 promise 永久记住：清掉在飞的 promise 并按 1 / 3 / 10 秒重试三次，
 * 页面重新可见 / 网络恢复时再重来一轮。移动端切回前台的第一秒射频还没起来，
 * 一次失败就把整页钉在「未知」形态上是这条链路最贵的一个坑。
 */
export function ensureAuthMode(api: AuthApi = defaultAuthApi): Promise<void> {
  if (modePromise) return modePromise;
  modePromise = api
    .getMode()
    .then((mode) => {
      modeSettled = true;
      modeRetry.reset();
      applyAuthMode(mode);
    })
    .catch(() => {
      // 拉不到就按「未知」处理：既不渲染 mesh UI，也不退化成 standalone 之外的形态。
      modePromise = null;
      setState({ modeLoaded: true });
      modeRetry.schedule(() => void ensureAuthMode(api));
    });
  return modePromise;
}

/**
 * 「页面重新可见 / 网络恢复」时把还没落地的那两条入口请求立刻重来一轮（并把退避倒回起点）。
 * 已经拿到结果的不动：这里不是又一个轮询器。
 */
export function retryUnsettledOnRecovery(api: AuthApi = defaultAuthApi): void {
  if (!modeSettled) {
    modeRetry.reset();
    void ensureAuthMode(api);
  }
  const { loadedAt, mode, cachedMesh } = store.get();
  if (loadedAt !== null) return;
  if (mode !== null && mode.mode !== 'mesh') return;
  if (mode === null && !cachedMesh) return;
  nodesRetry.reset();
  void refreshMeshNodes(api);
}

onPageRecovery(() => retryUnsettledOnRecovery());

export interface SharedAuthMode {
  mode: AuthModeResponse | null;
  loaded: boolean;
  /**
   * mesh 模式（非 standalone）。`/api/auth/mode` 还没落地时退回上次缓存的判定，
   * 冷启动第一帧就能渲染聚合视图并让 `/api/mesh/nodes` 与它并发发出去。
   */
  meshEnabled: boolean;
  entryNodeId: string | null;
}

/** 未加载完成时按缓存判定，加载完成后一律以真实 mode 为准。 */
export function meshEnabledOf(state: MeshNodesState): boolean {
  if (state.mode !== null) return state.mode.mode === 'mesh';
  return !state.modeLoaded && state.cachedMesh;
}

/**
 * 这条 NODE_EVENT 是否让同步进度失效，需要补一次 REST。
 *
 * `pendingMembers` / `pendingMemberIds` 只有 REST 算得出来，而列表应用后网关只推 NODE_EVENT，
 * 兜底轮询要五分钟：不补拉的话界面会一直停在加载态。四种情形必须补：
 *  - **首拉还在飞**：此刻同步进度还是「不知道」，而在飞的那次响应可能早于事件发出，带着
 *    过期的成员集与计数落地（吊销的成员会被它重新加回来）。任何成员事件都排一次尾随请求，
 *    `ensureFreshMeshNodes` 会把这一串合并成一次；
 *  - 待同步成员的库存被补上（状态块解开了）；
 *  - 待同步成员被别处吊销（revoke 事件不带库存，计数只会一直挂着）；
 *  - 待同步成员掉线：网关不再把掉线的成员算作同步中，本地计数只能靠回源纠正。
 *
 * 其余情况一律不触发：解不开状态块的成员每次上下线都补拉会变成新的定时器。
 */
export function shouldRefreshPendingMembers(
  state: Pick<MeshNodesState, 'nodes' | 'pendingMembers' | 'pendingMemberIds' | 'loadedAt'>,
  event: NodeEventPayload,
  firstFetchInFlight: boolean
): boolean {
  // 首拉在飞时先于其余判据处理：这一刻的 `pendingMembers` 还没有任何参考价值。
  if (state.loadedAt === null) return firstFetchInFlight;
  const pending = state.pendingMembers !== null && state.pendingMembers > 0;
  if (!pending) return false;
  const row = state.nodes.find((node) => node.id === event.nodeId);
  if (event.status === 'revoked') return row !== undefined;
  if (event.status === 'offline') return state.pendingMemberIds?.includes(event.nodeId) === true;
  if (event.inventory == null) return false;
  return row !== undefined && row.inventory == null;
}

export function applyMeshNodeEvent(event: NodeEventPayload, api: AuthApi = defaultAuthApi): void {
  const snapshot = store.get();
  const next = patchNodesWithEvent(snapshot.nodes, event);
  if (next !== snapshot.nodes) {
    setState({ nodes: next });
    noteMeshNodesOnline(snapshot.nodes, next);
    // pause/resume 广播带 paused：立刻落盘，刷新第一帧才不会把暂停机闪进侧栏。
    if (event.paused !== undefined) persistMeshNodes();
  }
  if (shouldRefreshPendingMembers(snapshot, event, inFlight !== null)) ensureFreshMeshNodes(api);
}

/** 乐观更新暂停旗标；列表里没有这一行时什么都不做。 */
export function setNodePaused(nodeId: string, paused: boolean): boolean {
  const snapshot = store.get();
  let changed = false;
  const next = snapshot.nodes.map((node) => {
    if (node.id !== nodeId || isMeshNodePaused(node) === paused) return node;
    changed = true;
    return { ...node, paused } as MeshNode;
  });
  if (!changed) return false;
  setState({ nodes: next });
  persistMeshNodes();
  return true;
}

let inFlight: Promise<void> | null = null;
let trailingRequested = false;

/** 只实现了 `listNodes` 的接线（旧调用方、单测的假 api）拿不到同步进度，按「不知道」处理。 */
async function listNodesDetailed(api: AuthApi): Promise<MeshNodesResponse> {
  if (typeof api.listNodesDetailed !== 'function') return { nodes: await api.listNodes() };
  return api.listNodesDetailed();
}

export async function refreshMeshNodes(api: AuthApi = defaultAuthApi): Promise<void> {
  // 退出 mesh 期间本机会话已被清空，再拉 `/api/mesh/nodes` 只会稳定拿 401：
  // 白发一轮请求不说，还会把拦截器反复喊起来。
  if (isAuthTransitionActive()) return;
  if (inFlight) return inFlight;
  setState({ loading: true });
  inFlight = (async () => {
    try {
      const previousNodes = store.get().nodes;
      const list = await listNodesDetailed(api);
      nodesRetry.reset();
      // 某台 node 从离线转成在线：链路刚回来，它的请求退避到此为止。
      noteMeshNodesOnline(previousNodes, list.nodes);
      setState({
        nodes: applyPageLogin(list.nodes),
        pendingMembers: list.pendingMembers ?? null,
        pendingMemberIds: list.pendingMemberIds ?? null,
        listVersion: list.listVersion ?? null,
        loading: false,
        error: null,
        loadedAt: Date.now(),
        stale: false,
      });
      persistMeshNodes();
    } catch (err) {
      setState({ loading: false, error: errorMessage(err) });
      // 首拉失败此前要等 5 分钟的兜底轮询才有下一次：冷启动那一下失败就等于整页没有节点。
      if (store.get().loadedAt === null) nodesRetry.schedule(() => void refreshMeshNodes(api));
    } finally {
      inFlight = null;
      if (trailingRequested) {
        trailingRequested = false;
        void refreshMeshNodes(api);
      }
    }
  })();
  return inFlight;
}

/**
 * 「一定要拿到比现在更新的一份列表」。
 *
 * 与 `refreshMeshNodes` 的区别只在**在途**那一刻：后者会直接复用在飞的请求，而事件驱动的
 * 补拉不能这么做——事件说明数据刚变了，在飞的那次请求可能早于变化就发出去了，复用它只会
 * 拿回一份仍然缺新成员的旧响应。这里改成排一次尾随请求，等在飞的落地后再发一次；
 * 期间重复触发只合并成同一次尾随。
 */
export function ensureFreshMeshNodes(api: AuthApi = defaultAuthApi): void {
  if (isAuthTransitionActive()) return;
  if (inFlight) {
    trailingRequested = true;
    return;
  }
  void refreshMeshNodes(api);
}

/** 返回列表是否真的被改动过（调用方据此决定要不要回源）。 */
function setLoggedIn(nodeId: string, loggedIn: boolean): boolean {
  const snapshot = store.get();
  const target = nodeId === SELF_NODE_ID ? snapshot.entryNodeId : nodeId;
  if (!target) return false;
  if (loggedIn) needsPageLogin.delete(target);
  else needsPageLogin.add(target);
  let changed = false;
  const next = snapshot.nodes.map((node) => {
    if (node.id !== target || node.loggedIn === loggedIn) return node;
    changed = true;
    return { ...node, loggedIn };
  });
  if (changed) setState({ nodes: next });
  return changed;
}

/**
 * 某台 node 登录成功后就地把它标成已登录，不必等下一次 `/api/mesh/nodes` 轮询。
 * `self` 按 entry 自身的 nodeId 解析；列表里暂时没有这一行也解除本页的重登要求。
 */
export function markLoggedIn(nodeId: string): boolean {
  // 会话换新了：直连协商上一次的 401 有可能只是「会话过期」被中转盖了自己的 nodeId，
  // 那条负结论的成因已经不复存在，别再拿它把直连按住半小时。
  clearDirectLinkUnavailableFor(nodeId);
  return setLoggedIn(nodeId, true);
}

/**
 * 本页的一次真实登录尝试失败后调用（会话自愈、WS 4401 重登、节点升级补登录），单次 401 / 4401
 * 不足以判定。此后无论列表里的 Cookie 状态如何，本页都保留登录入口，直到本页登录成功或身份重置；
 * 误标时门闸的静默登录会自行解除。
 */
export function markLoggedOut(nodeId: string): boolean {
  return setLoggedIn(nodeId, false);
}

export function setEntryNodeId(nodeId: string | null): void {
  const previous = store.get().entryNodeId;
  if (previous === nodeId) return;
  if (previous) clearMeshLoginOverrides();
  setState({ entryNodeId: nodeId });
}
