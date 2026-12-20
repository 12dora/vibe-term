// enrollment 的宿主级唯一引擎：**一条**证书监听回路 + **一条** admit 流水线。
//
// 为什么必须是单例：`admit-node` 是签在本地 key log 头上的记录。若两个 UI（设置页的节点管理
// 与「接入更多设备」侧滑面板）各自跑一套监听 + admit，同一张证书会被两处同时签出两条 seq
// 相邻的记录，对端只收得下其中一条，另一条永远 `seq_gap`——这是不可恢复的分叉
// （见 `admit-record.ts` 与 `key-log-actions.ts`）。
//
// 因此：
//   - 监听回路（`/mesh/ws` 推送 + 5s 轮询）按注册数引用计数，只跑一份；
//   - `keyLogHead → 构造签名 → append` 整段走**引擎级**的一条 FIFO 写锁（key log 的头是全局的，
//     按 enrollment 上锁挡不住两条不同 enrollment 并行读到同一个头）；
//   - 每次 await 之后都按权威 pending store 复核，陈旧结果一律静默丢弃；
//   - 每条 admit 是一次带**不可变上下文快照**的事务：只认快照里的 api / enrollment 通道 / 用户身份，
//     槽位换人或引擎重置都不会让它写进新状态；
//   - 取消在事务期间只记意向，等处置明朗再兑现，绝不在 append 未定之前扔掉可重发字节；
//   - `admit-node` 只由用户点击发起，且只签界面已亮出确认码的那张证书；后台回路只负责收证书、
//     重发已签好的字节，绝不替用户签名；
//   - 手动确认绑定发起它的那个消费方槽位，后台重发则挑一个凭据齐备的槽位。

import { forgetSigner, leaseSigner, resetSignerLeasesForTest } from '@/auth/credential-prompt';
import type { CredentialPromptHandle } from '@/auth/credential-prompt';
import { type RecordSigner, headFromResponse } from '@/auth/key-log-actions';
import type { AuthApi } from '@vibeterm/api-client/auth/index';
import { requireRootEpoch } from '@vibeterm/api-client/auth/index';
import type { KeyLogHead } from '@vibeterm/shared/auth';
import { encodeBase64url } from '@vibeterm/shared/auth';
import { enrollSas } from '@vibeterm/shared/relay';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import {
  type MemberKeyStep,
  abandonAdmit,
  awaitMemberKey,
  beginAdmit,
  completeAdmit,
  distributeMemberKey,
  failAdmit,
  markAdmitExpired,
  reportAdmitError,
  resendMemberKey,
  resetAdmitProgressForTest,
} from './admit-progress';
import {
  NODE_ID_REUSED,
  type SignedRecord,
  clearUnconfirmedRecords,
  forgetUnconfirmedRecord,
  listUnconfirmedRecordIds,
  nodeIdFromAdmitRecord,
  submitAdmitRecord,
  subscribeUnconfirmedRecords,
  unconfirmedRecord,
} from './admit-record';
import {
  type CertificateCandidate,
  type PendingEnrollment,
  buildAdmitNodeRecord,
  clearPendingEnrollments,
  isPendingExpired,
  listPendingEnrollments,
  nextPendingExpiry,
  prunePendingEnrollments,
  removePendingEnrollment,
  subscribePendingEnrollments,
} from './enrollment';
import type { EnrollmentApi } from './enrollment-api';
import {
  type EnrollmentEngineState,
  NO_CERTIFICATE_YET_KEY,
  commitEnrollmentEngine,
  commitTerminal,
  getEnrollmentEngineState,
  markCertificateInvalid,
  markCertificateReady,
  resetEnrollmentEngineState,
  subscribeEnrollmentEngine,
} from './enrollment-engine-state';
import type { AdmitContext, AdmitMode, EnrollmentEngineHandle } from './enrollment-engine-types';
import { invalidCertificateKey, uplinkNotConfirmedKey } from './enrollment-policy';
import {
  type CertificateOutcome,
  ENROLLMENT_POLL_INTERVAL_MS,
  collectRedeemedCertificates,
  offerCertificate,
  outcomesForCandidates,
} from './enrollment-watch';
import { resetKeyLogLockForTest, withKeyLogLock } from './key-log-lock';
import { type MeshEventSource, sharedMeshEvents } from './mesh-events';

export { invalidCertificateKey } from './enrollment-policy';
export { withKeyLogLock };
export {
  getEnrollmentEngineState,
  setEnrollmentEngineStateForTest,
  subscribeEnrollmentEngine,
  type EnrollmentEngineState,
} from './enrollment-engine-state';
/** 一张确认可用的证书 + 它属于的那条 pending。 */
type AdmitOutcome = Extract<CertificateOutcome, { kind: 'admit' }>;

/**
 * 引擎代次，`resetEnrollmentEngineForTest()` 会 +1。重置**不等待也不中断**已发出的请求
 * （`AuthApi` 没有 abort 通道）：飞行中的操作各自带着代次，对不上就整条作废（见 R5 #9）。
 */
let engineGeneration = 0;

// 未确认集合是 `admit-record.ts` 的模块级 store，直接镜像进来，消费方只订阅一处。
subscribeUnconfirmedRecords(() =>
  commitEnrollmentEngine({ unconfirmedIds: listUnconfirmedRecordIds() })
);

// ---------------------------------------------------------------------------
// 生效上下文
// ---------------------------------------------------------------------------

interface ContextSlot {
  value: AdmitContext | null;
  /** 槽位身份代次：api / enrollment 通道 / 用户身份换了就 +1，飞行中的操作据此作废自己。 */
  generation: number;
}

const slots: ContextSlot[] = [];

/** 槽位身份：只看会影响一条 admit 结果的字段（`prompt` / `t` 每次渲染都换新对象，不算）。 */
function sameSlotIdentity(a: AdmitContext | null, b: AdmitContext | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.api === b.api &&
    a.enrollmentApi === b.enrollmentApi &&
    a.mode?.uid === b.mode?.uid &&
    a.mode?.rootEpoch === b.mode?.rootEpoch
  );
}

function writeSlot(slot: ContextSlot, value: AdmitContext | null): void {
  if (!sameSlotIdentity(slot.value, value)) slot.generation += 1;
  slot.value = value;
}

/** 最后注册且仍有值的上下文；只用来出提示文案。 */
function activeContext(): AdmitContext | null {
  for (let i = slots.length - 1; i >= 0; i -= 1) {
    if (slots[i].value) return slots[i].value;
  }
  return null;
}

/**
 * 后台重发用的上下文：最近一个**凭据齐备**（`mode` 非空）的槽位。
 *
 * 侧滑面板可能先于 `/api/auth/mode` 返回就注册进来，此时它的 `mode` 还是 `null`；
 * 跟着「最后注册的槽位」走会让设置页那个可用上下文被一个空壳挡住（见 R4 #4）。
 */
function signingSlot(): ContextSlot | null {
  for (let i = slots.length - 1; i >= 0; i -= 1) {
    if (slots[i].value?.mode) return slots[i];
  }
  return null;
}

/**
 * 轮询用的 enrollment 通道单独取最近一个**非空**的：生效上下文可能还没接上通道，
 * 直接跟着生效上下文走会让轮询在面板打开期间失效。
 */
function activeEnrollmentApi(): EnrollmentApi | null {
  for (let i = slots.length - 1; i >= 0; i -= 1) {
    const enrollmentApi = slots[i].value?.enrollmentApi;
    if (enrollmentApi) return enrollmentApi;
  }
  return null;
}

/** admit 成功后，**每个**还活着的消费方都要刷新自己的列表，而不只是签名的那个。 */
function fanOutDone(): void {
  for (const slot of [...slots]) {
    try {
      slot.value?.onDone();
    } catch {
      // 一个消费方的刷新失败不该拖住其它消费方。
    }
  }
}

function attachSlot(slot: ContextSlot): () => void {
  slots.push(slot);
  if (slots.length === 1 && !unsubscribePendings) {
    unsubscribePendings = subscribePendingEnrollments(onPendingsChanged);
  }
  onPendingsChanged();
  return () => {
    const index = slots.indexOf(slot);
    if (index >= 0) slots.splice(index, 1);
    if (slots.length === 0) {
      unsubscribePendings?.();
      unsubscribePendings = null;
    }
    onPendingsChanged();
  };
}

/** 注册一个 admit 上下文；`release()` 注销，`update()` 换一份（换通道 / 换用户）。 */
export function registerAdmitContext(
  context: AdmitContext
): EnrollmentEngineHandle & { release: () => void; update: (next: AdmitContext) => void } {
  const slot: ContextSlot = { value: context, generation: 0 };
  const detach = attachSlot(slot);
  return {
    confirmManually: (enrollmentId: string) => confirmFromSlot(slot, enrollmentId),
    resendMemberKey: (enrollmentId: string) => resendKeyFromSlot(slot, enrollmentId),
    update: (next: AdmitContext) => writeSlot(slot, next),
    release: detach,
  };
}

/**
 * 一次 admit 操作的**不可变**上下文快照。一条 admit 跨好几段 await（凭据交互、取 head、
 * 签名、append），期间槽位可能被重新赋值、引擎可能被重置：整条操作只认这份快照，
 * enrollment 通道也只用快照里的，不再中途回头取 `activeEnrollmentApi()`（见 R5「拼接两个上下文」）。
 */
interface OperationContext {
  api: AuthApi;
  enrollmentApi: EnrollmentApi | null;
  mode: AdmitMode;
  prompt: CredentialPromptHandle;
  t: AdmitContext['t'];
  /** 签名者取用口：用到时才取，固定是用户点确认时刚拿到的那个；后台重发没有签名者。 */
  signer: () => RecordSigner | null;
  /** 由用户手势（按钮）发起；轮询 / 推送发起的为假，第二步（成员密钥）不能替用户自动签名。 */
  gesture: boolean;
  slot: ContextSlot;
  slotGeneration: number;
  engineGeneration: number;
}

function openOperation(
  slot: ContextSlot,
  signer: () => RecordSigner | null,
  gesture: boolean
): OperationContext | null {
  const value = slot.value;
  if (!value?.mode || !slots.includes(slot)) return null;
  return {
    api: value.api,
    // 槽位自己还没定位到通道时只在**这一刻**回落一次，此后整条操作都认这一个通道。
    enrollmentApi: value.enrollmentApi ?? activeEnrollmentApi(),
    mode: value.mode,
    prompt: value.prompt,
    t: value.t,
    signer,
    gesture,
    slot,
    slotGeneration: slot.generation,
    engineGeneration,
  };
}

/** 快照是否仍然有效：引擎没被重置、槽位还在、槽位身份也没换过。 */
function opAlive(op: OperationContext): boolean {
  return (
    op.engineGeneration === engineGeneration &&
    op.slot.generation === op.slotGeneration &&
    slots.includes(op.slot)
  );
}

// ---------------------------------------------------------------------------
// 监听回路
// ---------------------------------------------------------------------------

interface EngineOverrides {
  events?: MeshEventSource;
  collect?: (pendings: PendingEnrollment[]) => Promise<CertificateCandidate[]>;
  intervalMs?: number;
  now?: () => number;
}

let overrides: EngineOverrides = {};
let unsubscribePendings: (() => void) | null = null;
let unsubscribePush: (() => void) | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let sweepTimer: ReturnType<typeof setTimeout> | null = null;
let sweeping = false;
let ticking = false;

function nowMs(): number {
  return (overrides.now ?? Date.now)();
}

function onPendingsChanged(): void {
  scheduleSweep();
  syncWatch();
}

/** 权威 pending：id 与 `enrollPk` 都对得上才算同一条（id 复用也骗不过去）。 */
function livePending(id: string, enrollPk?: string): PendingEnrollment | null {
  const row = listPendingEnrollments().find((item) => item.hubEnrollmentId === id);
  if (!row) return null;
  return enrollPk === undefined || row.enrollPk === enrollPk ? row : null;
}

/**
 * 过期清理必须是**定时**的：面板一直开着时，十分钟前建的 pending 不能继续留在内存与
 * sessionStorage 里，对应的 join 串也不能继续留在 DOM（见 F4-3 评审 Major）。
 */
function scheduleSweep(): void {
  // prune 会回调 pending store 的订阅者，重入直接返回，最终排期由最外层那次决定。
  if (sweeping) return;
  sweeping = true;
  try {
    if (sweepTimer) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
    if (slots.length === 0) return;
    for (const row of prunePendingEnrollments(nowMs())) expirePending(row);
    const next = nextPendingExpiry(listPendingEnrollments());
    if (next === null) return;
    sweepTimer = setTimeout(
      () => {
        sweepTimer = null;
        scheduleSweep();
      },
      Math.max(0, next - nowMs()) + 1
    );
  } finally {
    sweeping = false;
  }
}

function syncWatch(): void {
  const wanted = slots.length > 0 && listPendingEnrollments().length > 0;
  if (wanted === (pollTimer !== null)) return;
  if (wanted) startWatch();
  else stopWatch();
}

function startWatch(): void {
  const source = overrides.events ?? sharedMeshEvents();
  source.start();
  // 推送：中继 redeem → entry → `/mesh/ws`。与轮询汇进同一个 `handleOutcome`。
  unsubscribePush = source.onEnrollRedeemed((event) => {
    void handleOutcome(
      offerCertificate(
        listPendingEnrollments(),
        { certificate: event.certificate, certSig: event.certSig },
        nowMs()
      )
    );
  });
  pollTimer = setInterval(() => void tick(), overrides.intervalMs ?? ENROLLMENT_POLL_INTERVAL_MS);
  void tick();
}

function stopWatch(): void {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
  unsubscribePush?.();
  unsubscribePush = null;
}

/**
 * 轮询兜底：逐条 pending 查 `GET /api/mesh/relay/enrollments/:id`。
 * 查的是本次 enrollment 的 id，因此 `unknown` 是真正的异常信号，照常上报。
 *
 * 结果按**拉取时**的 pending 快照判定（这样才知道证书属于谁），随后由 `handleOutcome`
 * 对权威 store 复核：期间已被推送 admit / 被取消的那条，静默丢弃（见 R4 #2）。
 */
async function tick(): Promise<void> {
  if (ticking) return;
  const pendings = listPendingEnrollments();
  if (pendings.length === 0) return;
  const enrollmentApi = activeEnrollmentApi();
  ticking = true;
  let candidates: CertificateCandidate[] = [];
  try {
    if (overrides.collect) candidates = await overrides.collect(pendings);
    else if (enrollmentApi) candidates = await collectCurrent(enrollmentApi, pendings);
  } catch {
    return;
  } finally {
    ticking = false;
  }
  // 串行处理：并行签名等于给同一个 head 造两条记录。
  for (const outcome of outcomesForCandidates(pendings, candidates, nowMs())) {
    await handleOutcome(outcome);
  }
}

// ---------------------------------------------------------------------------
// 终态清理
// ---------------------------------------------------------------------------

/**
 * admit / 过期 / 取消走**同一条**收尾：丢掉可重发记录、删本地 pending、清掉这条 id 的
 * 所有投影（证书已到 / 判定失败）。少清一样，下一条同 id 的记录就会带着上一轮的残留状态。
 */
function finishPending(
  id: string,
  outcome: 'admitted' | 'expired' | 'cancelled',
  nodeIdHex?: string | null
): void {
  forgetUnconfirmedRecord(id);
  if (livePending(id)) removePendingEnrollment(id);
  if (nodeIdHex) admittedNodeIds.set(id, nodeIdHex);
  commitTerminal(id, outcome);
}

/** 过期收尾：pending 没了，结果行还要说得出是哪一条。 */
function expirePending(row: Pick<PendingEnrollment, 'hubEnrollmentId' | 'name'>): void {
  finishPending(row.hubEnrollmentId, 'expired');
  markAdmitExpired(row.hubEnrollmentId, row.name);
}

/**
 * 已 admit 的 enrollment → 新节点的 node id（来自证书）。侧滑面板拿它把「已加入」标记
 * 与真实成员集对账；重发路径手上只有已签字节、没有证书，这种情况下没有条目。
 */
const admittedNodeIds = new Map<string, string>();

export function admittedNodeIdFor(enrollmentId: string): string | null {
  return admittedNodeIds.get(enrollmentId) ?? null;
}

// ---------------------------------------------------------------------------
// admit 流水线
// ---------------------------------------------------------------------------

/** 一条 admit 的事务状态。`cancelRequested` 只是意向，等处置明朗之后才兑现。 */
interface AdmitTransaction {
  cancelRequested: boolean;
  /** admit 落账后要接着跑的那一步；必须等写锁放开再跑——它自己也要进这条锁。 */
  afterLock: (() => Promise<void>) | null;
}

/** 同一条 pending 同时只允许一次 admit 在飞；也是 `busyIds` 的唯一来源。 */
const transactions = new Map<string, AdmitTransaction>();

function commitBusy(): void {
  const busyIds = [...transactions.keys()];
  commitEnrollmentEngine({ busyIds, busyPendingId: busyIds.at(-1) ?? null });
}

/** 开事务 → 置忙 → 跑 → 无论如何收尾。锁拿到之后的每一句都在 `try` 里，异常不会把锁焊死。 */
async function runAdmit(op: OperationContext, id: string, run: () => Promise<void>): Promise<void> {
  if (transactions.has(id)) return;
  const txn: AdmitTransaction = { cancelRequested: false, afterLock: null };
  transactions.set(id, txn);
  try {
    beginAdmit(id, livePending(id)?.name ?? null, Boolean(op.slot.value?.followUp));
    commitBusy();
    await withKeyLogLock(run);
  } catch (err) {
    reportAdmitError(opAlive(op) ? op.t : null, id, err);
  } finally {
    if (transactions.get(id) === txn) transactions.delete(id);
    // 引擎已被重置：这条操作属于上一代，不再往新状态上写任何东西。
    if (op.engineGeneration === engineGeneration) {
      abandonAdmit(id);
      commitBusy();
      if (txn.cancelRequested) applyDeferredCancel(id);
    }
  }
  // 同一次用户操作里紧接着跑，不另排定时器；浏览器若不放行第二次仪式，状态落到待补发。
  if (op.engineGeneration === engineGeneration) await txn.afterLock?.();
}

/**
 * 事务期间按下的取消，等处置明朗了才兑现：
 * - 已 admit 成功：这条 enrollment 已经成了，按已加入处理，不做回退；
 * - 还留着未确认记录（请求抛异常 / 上级没答应）：pending 与字节都留着交给重发路径对账，
 *   现在删掉就再也送不出去（见 R5 Blocker）；
 * - 其余（终态拒绝、根本没送出去）：照常取消并清干净。
 */
function applyDeferredCancel(id: string): void {
  if (getEnrollmentEngineState().admittedIds.includes(id)) return;
  if (unconfirmedRecord(id)) return;
  finishPending(id, 'cancelled');
}

/** 把一条**已签好**的 admit 记录送出去，并按 B2-6 的码处理结果。 */
async function submitAdmit(
  op: OperationContext,
  id: string,
  record: SignedRecord,
  nodeIdHex?: string
): Promise<void> {
  const current = livePending(id);
  if (!current || expired(current, op.t)) return;
  // `?hub=sync`（legacy 查询名）：确认之前本地什么都不写。
  const disposition = await submitAdmitRecord(op.api, id, record);
  // 引擎被重置 / 槽位换了人：结果照常由 `submitAdmitRecord` 记账，但不再投影到新状态。
  if (!opAlive(op)) return;
  if (disposition.kind === 'unconfirmed') {
    // 上级没确认就删 pending 会把 enroll 授权丢掉，而新 node 永远成不了 mesh 成员。
    toast.warning(op.t(uplinkNotConfirmedKey()));
    return;
  }
  if (disposition.kind === 'stale') {
    // fork / seq_gap：这份字节永远不会被接受，让用户重新签一条。
    failAdmit(op.t, id, 'nodes.enrollment.staleRecord');
    return;
  }
  // `node_id_reused` 不是失败：这台早就被接纳过（上一次确认已落账，只是本标签页没看到结果），
  // 卡片必须消失、中继的补发也要照跑，否则用户只会一次次重点「确认」。
  if (disposition.kind === 'error' && disposition.code !== NODE_ID_REUSED) {
    const key = `auth.errors.${disposition.code}`;
    failAdmit(op.t, id, key, op.t(key, { defaultValue: disposition.code }));
    return;
  }
  // 重发路径手上只有字节、没有证书对象，node id 从字节里解——丢了它就补不出 `meta-key`。
  const nodeId = nodeIdHex ?? nodeIdFromAdmitRecord(record) ?? null;
  finishPending(id, 'admitted', nodeId);
  fanOutDone();
  const step = memberKeyStep(op.slot, id);
  const txn = transactions.get(id);
  // 「节点已加入」只报一次，而且要等成员密钥也下发成功之后。
  if (!step || !txn) {
    completeAdmit(op.t, id);
    return;
  }
  awaitMemberKey(id, nodeId);
  txn.afterLock = () => distributeMemberKey(step, op.gesture);
}

function memberKeyStep(slot: ContextSlot, id: string): MemberKeyStep | null {
  const value = slot.value;
  if (!value?.followUp) return null;
  return { id, followUp: value.followUp, t: value.t, onDone: fanOutDone };
}

async function resendKeyFromSlot(slot: ContextSlot, id: string): Promise<void> {
  const step = slots.includes(slot) ? memberKeyStep(slot, id) : null;
  if (step && slot.value) await resendMemberKey(step, slot.value.prompt);
}

/**
 * 租约只罩住「取签名者 → 构造签名」这一小段：排队等锁与网络提交期间都不占着根钥，
 * 否则前置操作卡死就把一份根私钥无限期留在堆里（见 R5）。签名者也到这一刻才现取——
 * 复用窗口可能在排队期间已被清掉，那就不签，绝不用抹成 0 的 seed 签出一条废记录。
 */
async function buildRecord(
  op: OperationContext,
  pending: PendingEnrollment,
  outcome: AdmitOutcome,
  head: KeyLogHead
): Promise<SignedRecord | null> {
  const signer = op.signer();
  if (!signer) return null;
  const release = leaseSigner(signer);
  try {
    const record = await buildAdmitNodeRecord({
      head,
      rootEpoch: requireRootEpoch(op.mode),
      uid: op.mode.uid,
      pending,
      certificateBytes: outcome.certificateBytes,
      certSig: outcome.certSig,
      signer,
    });
    return { bytes: encodeBase64url(record.bytes), sig: encodeBase64url(record.sig) };
  } finally {
    release();
  }
}

async function signAdmit(
  op: OperationContext,
  pending: PendingEnrollment,
  outcome: AdmitOutcome
): Promise<void> {
  const id = pending.hubEnrollmentId;
  const head = headFromResponse(await op.api.keyLogHead());
  // 取 head 是异步的：这中间 pending 可能已被 admit / 取消，也可能已经过期。
  const live = opAlive(op) ? livePending(id, pending.enrollPk) : null;
  if (!live) return;
  if (expired(live, op.t)) return;
  const record = await buildRecord(op, live, outcome, head);
  if (!record) return;
  // 签名过程本身可能很久（passkey 仪式）：送出前再复核一次。
  if (!opAlive(op) || !livePending(id, pending.enrollPk)) return;
  await submitAdmit(op, id, record, outcome.nodeIdHex);
}

function rejectInvalid(
  t: AdmitContext['t'] | null,
  pending: PendingEnrollment,
  reason: string
): void {
  const key = invalidCertificateKey(reason);
  if (reason === 'expired') {
    expirePending(pending);
    if (t) toast.error(t(key));
  } else if (markCertificateInvalid(pending.hubEnrollmentId, key) && t) toast.error(t(key));
}

function expired(pending: PendingEnrollment, t: AdmitContext['t'] | null): boolean {
  if (!isPendingExpired(pending, nowMs())) return false;
  rejectInvalid(t, pending, 'expired');
  return true;
}

function collectCurrent(api: EnrollmentApi, rows: PendingEnrollment[]) {
  return collectRedeemedCertificates(api, rows, (row) => {
    const live = livePending(row.hubEnrollmentId, row.enrollPk);
    if (live) expirePending(live);
  });
}

/**
 * 轮询 / 推送检测出的结果。已过期或签名坏的直接告警；有效证书只亮出确认码等用户确认，
 * 绝不替用户签 `admit-node`。唯一的后台动作是重发用户早先已签好、但上级没确认的那份字节。
 */
async function handleOutcome(outcome: CertificateOutcome): Promise<void> {
  if (outcome.kind === 'unknown') {
    const context = activeContext();
    if (context) toast.error(context.t('nodes.enrollment.unknownCertificate'));
    return;
  }
  const id = outcome.pending.hubEnrollmentId;
  // 结果可能来自一次陈旧的轮询：pending 已被推送 admit / 被取消时静默丢弃，不再告警。
  const pending = livePending(id, outcome.pending.enrollPk);
  if (!pending) return;
  if (outcome.kind === 'invalid') {
    rejectInvalid(activeContext()?.t ?? null, pending, outcome.reason);
    return;
  }
  markCertificateReady(id, enrollSas(outcome.certificateBytes));
  if (transactions.has(id) || !unconfirmedRecord(id)) return;
  const slot = signingSlot();
  if (!slot) return;
  const op = openOperation(slot, () => null, false);
  if (!op) return;
  await runAdmit(op, id, () => admitInLock(op, id, outcome));
}

/** 临界区里的实际动作：先复核，再决定重发还是现签。 */
async function admitInLock(op: OperationContext, id: string, outcome: AdmitOutcome): Promise<void> {
  const live = opAlive(op) ? livePending(id, outcome.pending.enrollPk) : null;
  if (!live) return;
  const stored = unconfirmedRecord(id);
  // 手上还有未确认记录就只重发它：重签会按（可能已推进的）head 产生新 seq。
  if (stored) await submitAdmit(op, id, stored, outcome.nodeIdHex);
  else await signAdmit(op, live, outcome);
}

/**
 * 「待确认 / 重试」按钮。**绑定发起它的那个槽位**：设置页点的按钮必须用设置页的凭据对话框、
 * enrollment 通道与翻译，不能撞上侧滑面板的（见 R4 #4）。这些字段在操作一开始就冻成快照（见 R5 #4）。
 *
 * 该 pending 还留着一条未确认的记录时，**只重发这份字节**：不要凭据、不取新 head、
 * 不重签，也不占租约。B2-6 保证未确认时服务端没落库，原记录仍然接得上；而重签会按
 * （可能已推进的）本地 head 产生新 seq，一旦对端缺中间那条就永久拒绝。
 */
async function confirmFromSlot(slot: ContextSlot, id: string): Promise<void> {
  // 权威 pending 由 id 现取：调用方手里的那份可能已经是上一轮的残影。
  const pending = livePending(id);
  if (!pending) return;
  const enrollPk = pending.enrollPk;
  let signer: RecordSigner | null = null;
  const op = openOperation(slot, () => signer, true);
  if (!op || expired(pending, op.t)) return;
  if (unconfirmedRecord(id)) {
    await runAdmit(op, id, () => resendInLock(op, id, enrollPk));
    return;
  }
  try {
    // request() 会把签名者放进 5 分钟复用窗口：第二步（成员密钥）与同窗口内的下一次确认直接用它。
    const passkeyCeremonies = slot.value?.followUp ? 2 : 1;
    signer = await op.prompt.request({ purpose: 'admit', reuse: true, passkeyCeremonies });
  } catch (err) {
    reportAdmitError(op.t, id, err);
    return;
  }
  if (!signer) return;
  // 凭据交互期间可能已被别处 admit / 被取消，槽位也可能换了通道或换了用户。
  if (!opAlive(op) || !livePending(id, enrollPk)) return;
  await runAdmit(op, id, () => confirmInLock(op, id, enrollPk));
}

async function resendInLock(op: OperationContext, id: string, enrollPk: string): Promise<void> {
  if (!opAlive(op) || !livePending(id, enrollPk)) return;
  const stored = unconfirmedRecord(id);
  if (stored) await submitAdmit(op, id, stored);
}

/**
 * 只签用户看过确认码的那张证书。确认卡亮出的码与这次要签的证书对不上（还没亮过、或证书换了），
 * 就把新码亮出来并停下，由用户重新核对后再点——点击才等于「我核对过这个码」。
 */
function sasShown(op: OperationContext, id: string, outcome: AdmitOutcome): boolean {
  const sas = enrollSas(outcome.certificateBytes);
  const shown = getEnrollmentEngineState().certificateSasById[id];
  if (shown === sas) return true;
  markCertificateReady(id, sas);
  if (shown) failAdmit(op.t, id, 'nodes.enrollment.codeChanged');
  return false;
}

async function confirmInLock(op: OperationContext, id: string, enrollPk: string): Promise<void> {
  const pending = opAlive(op) ? livePending(id, enrollPk) : null;
  if (!pending) return;
  // enrollment 通道用快照里的那个，不回头取全局「最近一个」（见 R5 #4）。
  const candidates = op.enrollmentApi ? await collectCurrent(op.enrollmentApi, [pending]) : [];
  const fresh = opAlive(op) ? livePending(id, enrollPk) : null;
  if (!fresh) return;
  if (expired(fresh, op.t)) return;
  for (const candidate of candidates) {
    const outcome = offerCertificate([fresh], candidate, nowMs());
    if (outcome.kind === 'admit') {
      if (!sasShown(op, id, outcome)) return;
      await signAdmit(op, fresh, outcome);
      return;
    }
    if (outcome.kind === 'invalid') {
      rejectInvalid(op.t, fresh, outcome.reason);
      return;
    }
  }
  failAdmit(op.t, id, NO_CERTIFICATE_YET_KEY);
}

/**
 * 取消只删本地 pending（对端记录会自然过期），同时让对应的 join 串立刻消失。
 * 这条 pending 正在跑事务时**只记意向**：字节可能正在 append 途中，现在删掉，
 * 一旦请求抛异常就再也重发不出去（见 R5 Blocker）。
 */
export function cancelPending(pending: { hubEnrollmentId: string }): void {
  const id = pending.hubEnrollmentId;
  const txn = transactions.get(id);
  if (txn) {
    txn.cancelRequested = true;
    return;
  }
  finishPending(id, 'cancelled');
}

// ---------------------------------------------------------------------------
// React 绑定
// ---------------------------------------------------------------------------

/**
 * 注册一个 admit 上下文并在挂载期间维持监听回路，返回**绑定到本槽位**的动作。
 *
 * 槽位值只在提交阶段写：渲染期写会让被 React 丢弃的那次渲染污染引擎依赖。
 * 槽位身份在整个挂载期不变——注销时准确回落到上一个消费方。
 */
export function useEnrollmentEngine(context: AdmitContext): EnrollmentEngineHandle {
  const slot = useRef<ContextSlot>({ value: null, generation: 0 });
  useEffect(() => {
    writeSlot(slot.current, context);
  });
  // 只在挂载 / 卸载时接线；槽位值由上面那个提交阶段 effect 负责（它先于本 effect 跑）。
  useEffect(() => attachSlot(slot.current), []);
  const confirmManually = useCallback(
    (enrollmentId: string) => confirmFromSlot(slot.current, enrollmentId),
    []
  );
  const resendKey = useCallback(
    (enrollmentId: string) => resendKeyFromSlot(slot.current, enrollmentId),
    []
  );
  return { confirmManually, resendMemberKey: resendKey };
}

export function useEnrollmentEngineState(): EnrollmentEngineState {
  return useSyncExternalStore(
    subscribeEnrollmentEngine,
    getEnrollmentEngineState,
    getEnrollmentEngineState
  );
}

// ---------------------------------------------------------------------------
// 测试钩子
// ---------------------------------------------------------------------------

export function configureEnrollmentEngineForTest(next: EngineOverrides): void {
  overrides = { ...overrides, ...next };
}

export function enrollmentEngineDebugForTest(): {
  contexts: number;
  watching: boolean;
  sweeping: boolean;
} {
  return { contexts: slots.length, watching: pollTimer !== null, sweeping: sweepTimer !== null };
}

/**
 * 复合重置：引擎投影 + 协作 store（pending 存储、未确认记录、凭据复用窗口、租约簿记）归零。
 *
 * 先把代次 +1：还在飞的操作回来时属于上一代，既不提交状态也不发提示。重置本身不 await、
 * 不中断任何 I/O——`AuthApi` 没有 abort 通道，硬等只会把测试挂住。
 */
export function resetEnrollmentEngineForTest(): void {
  engineGeneration += 1;
  stopWatch();
  if (sweepTimer) clearTimeout(sweepTimer);
  sweepTimer = null;
  unsubscribePendings?.();
  unsubscribePendings = null;
  slots.length = 0;
  transactions.clear();
  admittedNodeIds.clear();
  resetKeyLogLockForTest();
  ticking = false;
  overrides = {};
  clearUnconfirmedRecords();
  clearPendingEnrollments();
  forgetSigner();
  resetSignerLeasesForTest();
  resetAdmitProgressForTest();
  resetEnrollmentEngineState();
}
