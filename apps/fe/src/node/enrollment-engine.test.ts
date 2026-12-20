// 宿主级 enrollment 引擎：一条监听回路 + 一条 admit 流水线。
//
// 核心不变量：无论挂了几个消费方（设置页 + 侧滑面板），同一张证书都只能签出**一条**
// `admit-node`；且任意两条 admit 的 `keyLogHead → 签名 → append` 之间不许交叠——
// 交叠就是同一个 head 上的两个 seq，对端只收得下一条，另一条永久 `seq_gap`。

import { beforeEach, describe, expect, test } from 'bun:test';
import type { AuthApi } from '@vibeterm/api-client/auth/index';
import { installWindowStorage } from '@vibeterm/stores/test-utils';

installWindowStorage();

const {
  createEnrollment,
  createNodeCertificate,
  decodeBase64url,
  decodeKeyLogRecord,
  encodeBase64url,
  generateEd25519KeyPair,
  rootKeyFromSeed,
} = await import('@vibeterm/shared/auth');
const { enrollSas } = await import('@vibeterm/shared/relay');
const { forgetSigner, rememberSigner } = await import('@/auth/credential-prompt');
const { headFromResponse } = await import('@/auth/key-log-actions');
const {
  addPendingEnrollment,
  buildRevokeNodeRecord,
  clearPendingEnrollments,
  listPendingEnrollments,
  setPendingStorage,
} = await import('./enrollment');
const { clearUnconfirmedRecords, listUnconfirmedRecordIds, submitAdmitRecord, unconfirmedRecord } =
  await import('./admit-record');
const {
  admittedNodeIdFor,
  cancelPending,
  configureEnrollmentEngineForTest,
  enrollmentEngineDebugForTest,
  getEnrollmentEngineState,
  registerAdmitContext,
  resetEnrollmentEngineForTest,
  setEnrollmentEngineStateForTest,
  withKeyLogLock,
} = await import('./enrollment-engine');
const { offerCertificate } = await import('./enrollment-watch');
const { resetMeshRelayStateForTest } = await import('./mesh-relay');
const { clearPendingMetaKeysForTest } = await import('./relay-meta-key-pending');
const { relayAdmitFollowUp } = await import(
  '@/pages/settings/nodes/relay/use-relay-admit-follow-up'
);

type AdmitContext = Parameters<typeof registerAdmitContext>[0];
type PendingEnrollment = ReturnType<typeof listPendingEnrollments>[number];
type CertificateCandidate = Parameters<typeof offerCertificate>[1];

const UID = 'user-1';
const NOW = 1_700_000_000_000;
const rootKey = rootKeyFromSeed(new Uint8Array(32).fill(0x42));

async function fixture(id: string): Promise<{
  pending: PendingEnrollment;
  candidate: CertificateCandidate;
  other: CertificateCandidate;
}> {
  const enrollment = await createEnrollment(rootKey, { uid: UID, rootEpoch: 1, now: NOW });
  const pending: PendingEnrollment = {
    hubEnrollmentId: id,
    enrollPk: encodeBase64url(enrollment.enrollPk),
    authorizationBytes: encodeBase64url(enrollment.authorizationBytes),
    authorizationSig: encodeBase64url(enrollment.authorizationSig),
    exp: NOW + 600_000,
    name: null,
    createdAt: NOW,
  };
  const certify = (): CertificateCandidate => {
    const cert = createNodeCertificate(enrollment.enrollSk, {
      uid: UID,
      edPk: generateEd25519KeyPair().publicKey,
      x25519Pk: generateEd25519KeyPair().publicKey,
      enrollPk: enrollment.enrollPk,
      now: NOW,
    });
    return {
      certificate: encodeBase64url(cert.certificateBytes),
      certSig: encodeBase64url(cert.certSig),
    };
  };
  return { pending, candidate: certify(), other: certify() };
}

interface ApiSpy {
  api: AuthApi;
  appended: { bytes: string; sig: string }[];
}

function apiSpy(result: { ok: true; hubAck: true } | { ok: false; code: string }): ApiSpy {
  const appended: { bytes: string; sig: string }[] = [];
  return {
    appended,
    api: {
      keyLogHead: () =>
        Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) }),
      appendKeyLog: (body: { bytes: string; sig: string }) => {
        appended.push(body);
        return Promise.resolve(result);
      },
    } as unknown as AuthApi,
  };
}

interface PromptSpy {
  prompt: AdmitContext['prompt'];
  requests: number;
}

function promptSpy(signer: unknown = null, delayRounds = 0): PromptSpy {
  const spy: PromptSpy = {
    requests: 0,
    prompt: {
      request: async () => {
        spy.requests += 1;
        for (let i = 0; i < delayRounds; i += 1) await flush();
        return signer;
      },
      withSigner: () => Promise.resolve(null),
      forget: () => undefined,
      dialog: null,
      passkeys: [],
    } as unknown as AdmitContext['prompt'],
  };
  return spy;
}

const ROOT_SIGNER = { kind: 'root', rootKey } as const;

/** 新机器已 redeem 的证书，按 enrollment id 索引：手动确认时从这条通道回读。 */
const redeemedByEnrollment = new Map<string, CertificateCandidate>();
const enrollmentChannel = {
  getEnrollment: (id: string) => {
    const found = redeemedByEnrollment.get(id);
    if (!found) return Promise.resolve({ status: 'pending' });
    return Promise.resolve({
      status: 'redeemed',
      certificate: found.certificate,
      cert_sig: found.certSig,
    });
  },
} as unknown as AdmitContext['enrollmentApi'];

function context(api: AuthApi, prompt = promptSpy(ROOT_SIGNER).prompt): AdmitContext {
  return {
    api,
    mode: { uid: UID, rootEpoch: 1 },
    enrollmentApi: enrollmentChannel,
    prompt,
    onDone: () => undefined,
    t: (key: string) => key,
  };
}

function recordSeq(record: { bytes: string }): bigint {
  return decodeKeyLogRecord(decodeBase64url(record.bytes)).seq;
}

// 推送源桩：`push()` 直接喂给引擎注册的监听器。
const pushHandlers = new Set<(event: { certificate: string; certSig: string }) => void>();
let starts = 0;
const events = {
  start: () => {
    starts += 1;
  },
  onEnrollRedeemed: (handler: (event: { certificate: string; certSig: string }) => void) => {
    pushHandlers.add(handler);
    return () => pushHandlers.delete(handler);
  },
} as unknown as Parameters<typeof configureEnrollmentEngineForTest>[0]['events'];

function push(candidate: CertificateCandidate): void {
  for (const handler of [...pushHandlers]) handler(candidate);
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** 多轮宏任务：一条 admit 里串着取 head、签名、append 好几段异步。 */
async function settle(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await flush();
}

/** 用户核对确认码后点「确认加入」：只发起，不等它收场（有的用例要把它停在半空）。 */
async function approve(
  ctx: ReturnType<typeof registerAdmitContext>,
  id: string,
  candidate: CertificateCandidate
): Promise<void> {
  redeemedByEnrollment.set(id, candidate);
  void ctx.confirmManually(id);
  await settle();
}

let collectCalls = 0;
let collectResult: CertificateCandidate[] = [];
/** 轮询请求的往返延迟（宏任务轮数）：用来制造「结果回来时局面已经变了」的时序。 */
let collectDelay = 0;

beforeEach(() => {
  resetEnrollmentEngineForTest();
  pushHandlers.clear();
  starts = 0;
  collectCalls = 0;
  collectResult = [];
  collectDelay = 0;
  redeemedByEnrollment.clear();
  forgetSigner();
  setPendingStorage({
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  });
  clearPendingEnrollments();
  clearUnconfirmedRecords();
  configureEnrollmentEngineForTest({
    events,
    now: () => NOW,
    intervalMs: 3_600_000,
    collect: async () => {
      collectCalls += 1;
      for (let i = 0; i < collectDelay; i += 1) await flush();
      return collectResult;
    },
  });
});

describe('单例回路', () => {
  test('两个消费方只跑一条回路；证书只亮确认码，admit 由点击的那个消费方签一条', async () => {
    const { pending, candidate } = await fixture('e-1');
    collectResult = [candidate];
    const first = apiSpy({ ok: true, hubAck: true });
    const second = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const one = registerAdmitContext(context(first.api));
    const two = registerAdmitContext(context(second.api));
    // 推送订阅与轮询各一份：第二个消费方没有再开一条。
    expect(starts).toBe(1);
    expect(pushHandlers.size).toBe(1);
    await settle();
    expect(collectCalls).toBe(1);
    // 证书到了也不替用户签：只亮出确认码，pending 留着等点击。
    expect(first.appended).toHaveLength(0);
    expect(second.appended).toHaveLength(0);
    expect(getEnrollmentEngineState().certificateSasById['e-1']).toMatch(/^\d{4}-\d{4}$/);
    expect(listPendingEnrollments()).toHaveLength(1);

    // 谁的按钮谁来签：证书只被签了一次，用的是点击那个消费方的上下文。
    await approve(one, 'e-1', candidate);
    expect(first.appended).toHaveLength(1);
    expect(second.appended).toHaveLength(0);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-1']);
    expect(listPendingEnrollments()).toHaveLength(0);

    two.release();
    one.release();
  });

  test('同一张证书连续到达两次、确认连点两次也只签一次（模块级 in-flight 锁）', async () => {
    const { pending, candidate } = await fixture('e-2');
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    push(candidate);
    push(candidate);
    await settle();
    expect(spy.appended).toHaveLength(0);

    redeemedByEnrollment.set('e-2', candidate);
    void ctx.confirmManually('e-2');
    void ctx.confirmManually('e-2');
    await settle();

    expect(spy.appended).toHaveLength(1);
    ctx.release();
  });

  test('注销后回落到上一个上下文，全部注销则停掉回路', async () => {
    const one = await fixture('e-3');
    const two = await fixture('e-4');
    const first = apiSpy({ ok: true, hubAck: true });
    const second = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(one.pending);
    const page = registerAdmitContext(context(first.api));
    const panel = registerAdmitContext(context(second.api));
    push(one.candidate);
    await settle();
    await approve(panel, 'e-3', one.candidate);
    expect(second.appended).toHaveLength(1);

    // 后注册的走了：回落到第一个上下文，回路继续跑。
    panel.release();
    expect(enrollmentEngineDebugForTest().contexts).toBe(1);
    addPendingEnrollment(two.pending);
    push(two.candidate);
    await settle();
    await approve(page, 'e-4', two.candidate);
    expect(first.appended).toHaveLength(1);
    expect(second.appended).toHaveLength(1);

    // 没有消费方了：推送订阅与轮询都撤掉。
    page.release();
    expect(enrollmentEngineDebugForTest()).toMatchObject({ contexts: 0, watching: false });
    expect(pushHandlers.size).toBe(0);
  });

  test('生效上下文没有 enrollment 通道时，轮询回落到最近一个有通道的上下文', async () => {
    const { pending, candidate } = await fixture('e-12');
    const spy = apiSpy({ ok: true, hubAck: true });
    const enrollmentApi = {
      getEnrollment: () =>
        Promise.resolve({
          status: 'redeemed',
          enroll_pk: pending.enrollPk,
          certificate: candidate.certificate,
          cert_sig: candidate.certSig,
        }),
    } as unknown as AdmitContext['enrollmentApi'];
    // 真实轮询路径：不注入 collect。
    configureEnrollmentEngineForTest({ collect: undefined });

    addPendingEnrollment(pending);
    // 先注册带 enrollment 通道的设置页，再注册还没定位到通道的面板。
    const page = registerAdmitContext({ ...context(spy.api), enrollmentApi });
    const panel = registerAdmitContext({ ...context(spy.api), enrollmentApi: null });
    await settle();

    expect(getEnrollmentEngineState().certificateSasById['e-12']).toBeDefined();
    expect(spy.appended).toHaveLength(0);
    await page.confirmManually('e-12');
    await settle();
    expect(spy.appended).toHaveLength(1);
    panel.release();
    page.release();
  });

  test('复用窗口里有根钥时，别人 redeem 的证书也不会被自动签，只亮确认码等点击', async () => {
    const { pending, candidate } = await fixture('e-5');
    rememberSigner({ kind: 'root', rootKey }, NOW);
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy(ROOT_SIGNER);

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));
    push(candidate);
    await settle();

    expect(spy.appended).toHaveLength(0);
    expect(prompt.requests).toBe(0);
    expect(getEnrollmentEngineState().certificateSasById).toEqual({
      'e-5': enrollSas(decodeBase64url(candidate.certificate)),
    });
    expect(listPendingEnrollments()).toHaveLength(1);
    expect(getEnrollmentEngineState().admittedIds).toEqual([]);
    ctx.release();
  });

  test('确认卡亮出的码与要签的证书对不上：不签，亮出新码让用户重新核对', async () => {
    const { pending, candidate, other } = await fixture('e-sas');
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    push(candidate);
    await settle();
    const shown = getEnrollmentEngineState().certificateSasById['e-sas'];

    // 点击时通道回读到的却是另一张证书。
    await approve(ctx, 'e-sas', other);
    expect(spy.appended).toHaveLength(0);
    const changed = getEnrollmentEngineState().certificateSasById['e-sas'];
    expect(changed).toBe(enrollSas(decodeBase64url(other.certificate)));
    expect(changed).not.toBe(shown);
    expect(getEnrollmentEngineState().failureById['e-sas']).toBe('nodes.enrollment.codeChanged');

    // 用户核对新码后再点一次才签。
    await approve(ctx, 'e-sas', other);
    expect(spy.appended).toHaveLength(1);
    ctx.release();
  });

  test('没亮过确认码就点确认：不签，只把码亮出来', async () => {
    const { pending, candidate } = await fixture('e-unseen');
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    await approve(ctx, 'e-unseen', candidate);

    expect(spy.appended).toHaveLength(0);
    expect(getEnrollmentEngineState().certificateSasById['e-unseen']).toBe(
      enrollSas(decodeBase64url(candidate.certificate))
    );
    ctx.release();
  });

  test('证书对不上 pending 时按 id 记下提示 key', async () => {
    const { pending, candidate } = await fixture('e-6');
    const spy = apiSpy({ ok: true, hubAck: true });
    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    // 换一份坏签名：`bad_cert_sig`
    push({ certificate: candidate.certificate, certSig: encodeBase64url(new Uint8Array(64)) });
    await settle();

    expect(getEnrollmentEngineState().invalidById['e-6']).toBe('nodes.enrollment.badCertSig');
    ctx.release();
  });

  test('admit 成功后每个活着的消费方都会被刷新，而不只是签名的那个', async () => {
    const { pending, candidate } = await fixture('e-13');
    const spy = apiSpy({ ok: true, hubAck: true });
    const done: string[] = [];

    addPendingEnrollment(pending);
    const page = registerAdmitContext({
      ...context(spy.api),
      onDone: () => done.push('page'),
    });
    const panel = registerAdmitContext({
      ...context(spy.api),
      onDone: () => done.push('panel'),
    });
    push(candidate);
    await settle();
    await approve(page, 'e-13', candidate);

    expect(done.sort()).toEqual(['page', 'panel']);
    panel.release();
    page.release();
  });

  test('槽位 mode 还是 null 的消费方不会挡住可重发的那个', async () => {
    const { pending, candidate } = await fixture('e-14');
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    await submitAdmitRecord(apiSpy({ ok: false, code: 'HUB_TIMEOUT' }).api, 'e-14', {
      bytes: 'YWJj',
      sig: 'ZGVm',
    });
    const page = registerAdmitContext(context(spy.api));
    // 面板先于 `/api/auth/mode` 返回就注册进来：它发不了请求，但不该让后台重发停摆。
    const panel = registerAdmitContext({ ...context(spy.api), mode: null });
    push(candidate);
    await settle();

    expect(spy.appended).toHaveLength(1);
    panel.release();
    page.release();
  });
});

describe('全局 key log 写锁', () => {
  test('两条不同 pending 的 admit 串行：第二条签在第一条 append 之后的头上', async () => {
    const one = await fixture('e-lock-1');
    const two = await fixture('e-lock-2');

    const order: string[] = [];
    const appended: { bytes: string; sig: string }[] = [];
    const api = {
      // head 随已 append 的条数推进；取 head 本身是异步的（真实实现要过网络）。
      keyLogHead: async () => {
        order.push('head');
        await flush();
        return {
          seq: 5 + appended.length,
          hash: encodeBase64url(new Uint8Array(32).fill(7)),
        };
      },
      appendKeyLog: (body: { bytes: string; sig: string }) => {
        order.push('append');
        appended.push(body);
        return Promise.resolve({ ok: true as const, hubAck: true });
      },
    } as unknown as AuthApi;

    addPendingEnrollment(one.pending);
    addPendingEnrollment(two.pending);
    const ctx = registerAdmitContext(context(api));
    // 两张证书几乎同时到达：取 head 的 promise 必然交叠。
    push(one.candidate);
    push(two.candidate);
    await settle();
    redeemedByEnrollment.set('e-lock-1', one.candidate);
    redeemedByEnrollment.set('e-lock-2', two.candidate);
    void ctx.confirmManually('e-lock-1');
    void ctx.confirmManually('e-lock-2');
    await settle(12);

    expect(order).toEqual(['head', 'append', 'head', 'append']);
    expect(appended).toHaveLength(2);
    expect(recordSeq(appended[0])).toBe(6n);
    // 第二条看到的是第一条 append 之后的头，而不是同一个。
    expect(recordSeq(appended[1])).toBe(7n);
    expect(getEnrollmentEngineState().admittedIds.sort()).toEqual(['e-lock-1', 'e-lock-2']);
    ctx.release();
  });
});

describe('node_id_reused 当作已加入', () => {
  test('这台早就被接纳过：pending 清掉、记进 admittedIds，node id 从字节里解出来', async () => {
    const { pending, candidate } = await fixture('e-reused');
    collectResult = [candidate];
    // 上一次「确认」其实已经落账，只是这个标签页没看到结果；再签一条就会吃这个码。
    const spy = apiSpy({ ok: false, code: 'node_id_reused' });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    await settle();
    await approve(ctx, 'e-reused', candidate);

    expect(spy.appended).toHaveLength(1);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-reused']);
    // 卡片必须消失——它留在屏幕上正是用户反复点确认的原因。
    expect(listPendingEnrollments()).toHaveLength(0);
    // 中继模式下的成员密钥补发要按 node id 发，这里必须解得出来。
    expect(admittedNodeIdFor('e-reused')).toMatch(/^[0-9a-f]{32}$/);
    ctx.release();
  });

  test('其余失败码照旧不算已加入，pending 留着', async () => {
    const { pending, candidate } = await fixture('e-badsig');
    collectResult = [candidate];
    const spy = apiSpy({ ok: false, code: 'BAD_SIGNATURE' });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    await settle();
    await approve(ctx, 'e-badsig', candidate);

    expect(getEnrollmentEngineState().admittedIds).toEqual([]);
    expect(listPendingEnrollments()).toHaveLength(1);
    ctx.release();
  });
});

describe('陈旧结果复核', () => {
  test('推送已 admit 之后，轮询带回的同一张证书被静默丢弃', async () => {
    const { pending, candidate } = await fixture('e-stale');
    collectResult = [candidate];
    // 轮询在推送 admit 全部走完之后才回来：它手里那份 pending 快照已经作废。
    collectDelay = 8;
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    // 注册即发起一次轮询；推送紧随其后，两条路径的结果都指向同一条 pending。
    push(candidate);
    await approve(ctx, 'e-stale', candidate);
    await settle(12);

    expect(spy.appended).toHaveLength(1);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-stale']);
    ctx.release();
  });

  test('已 admit 之后再点「确认加入」什么都不做，也不要凭据', async () => {
    const { pending, candidate } = await fixture('e-late');
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy(ROOT_SIGNER);

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));
    push(candidate);
    await settle();
    await approve(ctx, 'e-late', candidate);
    expect(spy.appended).toHaveLength(1);
    expect(prompt.requests).toBe(1);

    await ctx.confirmManually('e-late');
    expect(prompt.requests).toBe(1);
    expect(spy.appended).toHaveLength(1);
    ctx.release();
  });

  test('坏证书之后来了有效证书：判定失败的提示被清掉，按钮重新出现', async () => {
    const { pending, candidate } = await fixture('e-recover');
    const spy = apiSpy({ ok: true, hubAck: true });

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    push({ certificate: candidate.certificate, certSig: encodeBase64url(new Uint8Array(64)) });
    await settle();
    expect(getEnrollmentEngineState().invalidById['e-recover']).toBe('nodes.enrollment.badCertSig');

    push(candidate);
    await settle();
    expect(getEnrollmentEngineState().invalidById['e-recover']).toBeUndefined();
    expect(Object.keys(getEnrollmentEngineState().certificateSasById)).toEqual(['e-recover']);
    ctx.release();
  });
});

describe('手动确认', () => {
  test('上级未确认时原样重发同一份字节，不再要凭据、不重新签名', async () => {
    const { pending } = await fixture('e-7');
    addPendingEnrollment(pending);
    const record = { bytes: 'YWJj', sig: 'ZGVm' };
    const stash = apiSpy({ ok: false, code: 'HUB_TIMEOUT' });
    expect(await submitAdmitRecord(stash.api, 'e-7', record)).toEqual({ kind: 'unconfirmed' });
    expect(getEnrollmentEngineState().unconfirmedIds).toEqual(['e-7']);

    const prompt = promptSpy();
    const spy = apiSpy({ ok: true, hubAck: true });
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));
    await ctx.confirmManually('e-7');

    expect(prompt.requests).toBe(0);
    expect(spy.appended).toEqual([record]);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-7']);
    ctx.release();
  });

  test('没有暂存记录时向用户要凭据；用户取消则什么都不做', async () => {
    const { pending } = await fixture('e-8');
    addPendingEnrollment(pending);
    const prompt = promptSpy();
    const spy = apiSpy({ ok: true, hubAck: true });
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));
    await ctx.confirmManually('e-8');

    expect(prompt.requests).toBe(1);
    expect(spy.appended).toHaveLength(0);
    expect(listPendingEnrollments()).toHaveLength(1);
    ctx.release();
  });

  test('用的是发起按钮那个消费方的凭据对话框，而不是最后注册的那个', async () => {
    const { pending } = await fixture('e-bind');
    addPendingEnrollment(pending);
    const page = promptSpy();
    const panel = promptSpy();
    const spy = apiSpy({ ok: true, hubAck: true });
    const pageCtx = registerAdmitContext(context(spy.api, page.prompt));
    const panelCtx = registerAdmitContext(context(spy.api, panel.prompt));

    await pageCtx.confirmManually('e-bind');
    expect(page.requests).toBe(1);
    expect(panel.requests).toBe(0);

    panelCtx.release();
    pageCtx.release();
  });

  test('已经注销的消费方按钮不再生效', async () => {
    const { pending } = await fixture('e-dead');
    addPendingEnrollment(pending);
    const prompt = promptSpy();
    const spy = apiSpy({ ok: true, hubAck: true });
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));
    ctx.release();

    await ctx.confirmManually('e-dead');
    expect(prompt.requests).toBe(0);
  });

  test('取消清掉本地 pending、可重发记录与该 id 的全部投影', async () => {
    const { pending } = await fixture('e-9');
    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(apiSpy({ ok: true, hubAck: true }).api));
    await submitAdmitRecord(apiSpy({ ok: false, code: 'HUB_TIMEOUT' }).api, 'e-9', {
      bytes: 'YWJj',
      sig: 'ZGVm',
    });
    expect(listUnconfirmedRecordIds()).toEqual(['e-9']);

    cancelPending(pending);

    expect(listPendingEnrollments()).toHaveLength(0);
    expect(listUnconfirmedRecordIds()).toEqual([]);
    expect(getEnrollmentEngineState().unconfirmedIds).toEqual([]);
    expect(getEnrollmentEngineState().cancelledIds).toEqual(['e-9']);
    expect(getEnrollmentEngineState().clearedIds).toContain('e-9');
    ctx.release();
  });
});

describe('append 结果未知', () => {
  test('请求抛异常时留住已签字节，下一次只重发它，绝不按新 head 重签', async () => {
    const { pending, candidate } = await fixture('e-throw');
    let calls = 0;
    const appended: { bytes: string; sig: string }[] = [];
    const api = {
      keyLogHead: () =>
        Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) }),
      appendKeyLog: (body: { bytes: string; sig: string }) => {
        calls += 1;
        appended.push(body);
        // 第一次连接断在半路：服务端到底落没落库无从判断。
        if (calls === 1) return Promise.reject(new Error('network down'));
        return Promise.resolve({ ok: true as const, hubAck: true });
      },
    } as unknown as AuthApi;

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(api));
    push(candidate);
    await settle();
    await approve(ctx, 'e-throw', candidate);

    const stored = unconfirmedRecord('e-throw');
    expect(stored).not.toBeNull();
    expect(stored).toEqual(appended[0]);
    expect(listPendingEnrollments()).toHaveLength(1);

    // 轮询再看到同一张证书：后台只重发那份字节，不重签、不要凭据。
    push(candidate);
    await settle();
    expect(appended).toHaveLength(2);
    expect(appended[1]).toEqual(appended[0]);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-throw']);
    ctx.release();
  });
});

describe('过期清理', () => {
  test('引擎自己扫过期 pending，join 串随 clearedIds 一起消失', async () => {
    const { pending } = await fixture('e-10');
    addPendingEnrollment(pending);
    await submitAdmitRecord(apiSpy({ ok: false, code: 'HUB_TIMEOUT' }).api, 'e-10', {
      bytes: 'YWJj',
      sig: 'ZGVm',
    });
    configureEnrollmentEngineForTest({ now: () => pending.exp + 1 });
    const ctx = registerAdmitContext(context(apiSpy({ ok: true, hubAck: true }).api));

    expect(listPendingEnrollments()).toHaveLength(0);
    expect(getEnrollmentEngineState().expiredIds).toEqual(['e-10']);
    expect(getEnrollmentEngineState().clearedIds).toContain('e-10');
    // 过期同样要丢掉可重发记录，否则它会一直挂在「未确认」上。
    expect(listUnconfirmedRecordIds()).toEqual([]);
    // pending 没了，回路不该开着。
    expect(enrollmentEngineDebugForTest().watching).toBe(false);
    ctx.release();
  });

  test('推送或手动确认撞上已过期 pending 时直接转入过期终态，不再要求验证凭据', async () => {
    const { pending } = await fixture('e-exp-click');
    let now = NOW;
    configureEnrollmentEngineForTest({ now: () => now });
    addPendingEnrollment(pending);
    const prompt = promptSpy(ROOT_SIGNER);
    const ctx = registerAdmitContext(
      context(apiSpy({ ok: true, hubAck: true }).api, prompt.prompt)
    );
    // 时钟已过到期点但清扫定时器还没跑：手动点确认必须直接过期，不弹凭据框。
    now = pending.exp + 1;
    await ctx.confirmManually('e-exp-click');
    expect(prompt.requests).toBe(0);
    expect(listPendingEnrollments()).toHaveLength(0);
    expect(getEnrollmentEngineState().expiredIds).toEqual(['e-exp-click']);
    expect(getEnrollmentEngineState().progressById['e-exp-click']?.phase).toBe('expired');
    ctx.release();

    // 另一条在推送到达时已过期：同样直接转入过期终态。
    resetEnrollmentEngineForTest();
    now = NOW;
    configureEnrollmentEngineForTest({ events, now: () => now, intervalMs: 3_600_000 });
    const second = await fixture('e-exp-push');
    addPendingEnrollment(second.pending);
    const ctx2 = registerAdmitContext(context(apiSpy({ ok: true, hubAck: true }).api));
    now = second.pending.exp + 1;
    push(second.candidate);
    await settle();
    expect(listPendingEnrollments()).toHaveLength(0);
    expect(getEnrollmentEngineState().expiredIds).toEqual(['e-exp-push']);
    expect(getEnrollmentEngineState().progressById['e-exp-push']?.phase).toBe('expired');
    ctx2.release();
  });
});

describe('事务期间取消', () => {
  /** append 停在半空的 api：`settleAppend` 决定这一次到底算成功还是断线。 */
  function pendingAppendApi(): {
    api: AuthApi;
    appended: { bytes: string; sig: string }[];
    settleAppend: (result: { ok: true; hubAck: true } | Error) => void;
  } {
    const appended: { bytes: string; sig: string }[] = [];
    let finish: ((result: { ok: true; hubAck: true } | Error) => void) | null = null;
    return {
      appended,
      settleAppend: (result) => finish?.(result),
      api: {
        keyLogHead: () =>
          Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) }),
        appendKeyLog: (body: { bytes: string; sig: string }) => {
          appended.push(body);
          return new Promise((resolve, reject) => {
            finish = (result) => (result instanceof Error ? reject(result) : resolve(result));
          });
        },
      } as unknown as AuthApi,
    };
  }

  test('append 在飞时按取消：先记意向，本机确认之后按「已加入」收场', async () => {
    const { pending, candidate } = await fixture('e-cancel-ok');
    const spy = pendingAppendApi();

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    push(candidate);
    await settle();
    await approve(ctx, 'e-cancel-ok', candidate);
    expect(spy.appended).toHaveLength(1);
    expect(getEnrollmentEngineState().busyIds).toEqual(['e-cancel-ok']);

    cancelPending(pending);
    // 处置还没明朗：pending 与那份已签字节一个都不能丢。
    expect(listPendingEnrollments()).toHaveLength(1);
    expect(unconfirmedRecord('e-cancel-ok')).not.toBeNull();

    spy.settleAppend({ ok: true, hubAck: true });
    await settle();
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-cancel-ok']);
    expect(getEnrollmentEngineState().cancelledIds).toEqual([]);
    expect(getEnrollmentEngineState().busyIds).toEqual([]);
    expect(unconfirmedRecord('e-cancel-ok')).toBeNull();
    ctx.release();
  });

  test('append 在飞时按取消，请求随后抛异常：字节与 pending 都留着等重发', async () => {
    const { pending, candidate } = await fixture('e-cancel-throw');
    const spy = pendingAppendApi();

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(spy.api));
    push(candidate);
    await settle();
    await approve(ctx, 'e-cancel-throw', candidate);
    cancelPending(pending);
    spy.settleAppend(new Error('network down'));
    await settle();

    // 结果未知：删掉就再也送不进 key log 了，取消意向只能作废。
    expect(unconfirmedRecord('e-cancel-throw')).toEqual(spy.appended[0]);
    expect(listPendingEnrollments()).toHaveLength(1);
    expect(getEnrollmentEngineState().cancelledIds).toEqual([]);
    expect(getEnrollmentEngineState().unconfirmedIds).toEqual(['e-cancel-throw']);
    expect(getEnrollmentEngineState().busyIds).toEqual([]);

    // 重发路径照常接得上：同一份字节，不重新签。
    const resend = apiSpy({ ok: true, hubAck: true });
    const retry = registerAdmitContext(context(resend.api));
    await retry.confirmManually('e-cancel-throw');
    expect(resend.appended).toEqual([spy.appended[0]]);
    retry.release();
    ctx.release();
  });

  test('事务在飞但什么都没送出去：取消在事务收尾时照常兑现', async () => {
    const { pending } = await fixture('e-cancel-idle');
    addPendingEnrollment(pending);
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy({ kind: 'root', rootKey });
    const enrollmentApi = {
      getEnrollment: async () => {
        for (let i = 0; i < 4; i += 1) await flush();
        return { status: 'pending' };
      },
    } as unknown as AdmitContext['enrollmentApi'];
    const ctx = registerAdmitContext({ ...context(spy.api, prompt.prompt), enrollmentApi });

    const confirming = ctx.confirmManually('e-cancel-idle');
    await flush();
    await flush();
    // 已进临界区，卡在 enrollment 查询上：这时候的取消同样只能先记意向。
    expect(getEnrollmentEngineState().busyIds).toEqual(['e-cancel-idle']);
    cancelPending(pending);
    expect(listPendingEnrollments()).toHaveLength(1);

    await confirming;
    await settle();
    expect(listPendingEnrollments()).toHaveLength(0);
    expect(getEnrollmentEngineState().cancelledIds).toEqual(['e-cancel-idle']);
    expect(spy.appended).toHaveLength(0);
    ctx.release();
  });
});

describe('操作上下文快照', () => {
  test('手动确认只查发起槽位快照里的 enrollment 通道', async () => {
    const { pending, candidate } = await fixture('e-enroll-snap');
    addPendingEnrollment(pending);
    const calls: string[] = [];
    const apiOfPage = {
      getEnrollment: () => {
        calls.push('page');
        return Promise.resolve({
          status: 'redeemed',
          enroll_pk: pending.enrollPk,
          certificate: candidate.certificate,
          cert_sig: candidate.certSig,
        });
      },
    } as unknown as AdmitContext['enrollmentApi'];
    const apiOfPanel = {
      getEnrollment: () => {
        calls.push('panel');
        return Promise.resolve({ status: 'pending' });
      },
    } as unknown as AdmitContext['enrollmentApi'];

    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy({ kind: 'root', rootKey });
    const page = registerAdmitContext({
      ...context(spy.api, prompt.prompt),
      enrollmentApi: apiOfPage,
    });
    // 后注册的面板带着另一个 enrollment 通道：旧实现会让它抢走这次查询。
    const panel = registerAdmitContext({ ...context(spy.api), enrollmentApi: apiOfPanel });
    push(candidate);
    await settle();

    await page.confirmManually('e-enroll-snap');
    await settle();

    expect(calls).toEqual(['page']);
    expect(spy.appended).toHaveLength(1);
    panel.release();
    page.release();
  });

  test('凭据交互期间槽位换了 enrollment 通道：这次确认整条作废', async () => {
    const { pending } = await fixture('e-regen');
    addPendingEnrollment(pending);
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy({ kind: 'root', rootKey }, 3);
    const base = context(spy.api, prompt.prompt);
    const ctx = registerAdmitContext(base);

    const confirming = ctx.confirmManually('e-regen');
    await flush();
    ctx.update({
      ...base,
      enrollmentApi: {
        getEnrollment: () => Promise.resolve({ status: 'pending' }),
      } as unknown as AdmitContext['enrollmentApi'],
    });
    await confirming;
    await settle();

    expect(prompt.requests).toBe(1);
    expect(spy.appended).toHaveLength(0);
    expect(listPendingEnrollments()).toHaveLength(1);
    ctx.release();
  });

  test('重置之后回来的旧操作不再往新状态上写', async () => {
    const { pending, candidate } = await fixture('e-generation');
    let finish: (result: { ok: true; hubAck: true }) => void = () => undefined;
    const flight = new Promise<{ ok: true; hubAck: true }>((resolve) => {
      finish = resolve;
    });
    let appendCalls = 0;
    const api = {
      keyLogHead: () =>
        Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) }),
      appendKeyLog: () => {
        appendCalls += 1;
        return flight;
      },
    } as unknown as AuthApi;

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(api));
    push(candidate);
    await settle();
    await approve(ctx, 'e-generation', candidate);
    expect(appendCalls).toBe(1);

    // 请求还在飞的时候重置：回来的结果属于上一代，一个字段都不该落到新状态上。
    resetEnrollmentEngineForTest();
    finish({ ok: true, hubAck: true });
    await settle();

    expect(getEnrollmentEngineState().admittedIds).toEqual([]);
    expect(getEnrollmentEngineState().busyIds).toEqual([]);
  });
});

describe('与吊销共用一条写锁', () => {
  test('吊销与 admit 交叠时串行执行，各自签在前一条之后的头上', async () => {
    const { pending, candidate } = await fixture('e-revoke-race');
    const order: string[] = [];
    const appended: { bytes: string; sig: string }[] = [];
    const api = {
      keyLogHead: async () => {
        order.push('head');
        await flush();
        return { seq: 5 + appended.length, hash: encodeBase64url(new Uint8Array(32).fill(7)) };
      },
      appendKeyLog: (body: { bytes: string; sig: string }) => {
        order.push('append');
        appended.push(body);
        return Promise.resolve({ ok: true as const, hubAck: true });
      },
    } as unknown as AuthApi;

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext(context(api));
    // 与 `use-node-row-actions.ts` 的吊销同构：凭据对话框在锁外，锁里只有 head → 签名 → append。
    const revoking = withKeyLogLock(async () => {
      const head = headFromResponse(await api.keyLogHead());
      const record = await buildRevokeNodeRecord({
        head,
        rootEpoch: 1,
        uid: UID,
        nodeIdHex: '0a'.repeat(16),
        reason: 'lost',
        signer: { kind: 'root', rootKey },
      });
      return api.appendKeyLog({
        bytes: encodeBase64url(record.bytes),
        sig: encodeBase64url(record.sig),
      });
    });
    push(candidate);
    redeemedByEnrollment.set('e-revoke-race', candidate);
    void ctx.confirmManually('e-revoke-race');
    await revoking;
    await settle(12);

    expect(order).toEqual(['head', 'append', 'head', 'append']);
    expect(recordSeq(appended[0])).toBe(6n);
    expect(recordSeq(appended[1])).toBe(7n);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-revoke-race']);
    ctx.release();
  });
});

describe('加入进度：准入 + 下发成员密钥是一次操作', () => {
  type FollowUp = NonNullable<AdmitContext['followUp']>;
  type FollowUpResult = Awaited<ReturnType<FollowUp>>;

  /** 记下每次调用的第二步桩；`gate` 给了就停在那里，等测试放行。 */
  function followUpSpy(results: FollowUpResult[], gate?: Promise<void>) {
    const calls: { nodeId: string | null; signer: unknown }[] = [];
    const followUp: FollowUp = async (nodeId, signer) => {
      calls.push({ nodeId, signer });
      await gate;
      return results.shift() ?? { ok: true };
    };
    return { calls, followUp };
  }

  /** 记下引擎翻译过哪些 key：「节点已加入」只该出现一次，且在第二步之后。 */
  function tSpy() {
    const keys: string[] = [];
    return {
      keys,
      t: (key: string) => {
        keys.push(key);
        return key;
      },
    };
  }

  function phaseOf(id: string): string | undefined {
    return getEnrollmentEngineState().progressById[id]?.phase;
  }

  test('非中继（没有第二步）：admit 落账即完成，只有一步', async () => {
    const { pending, candidate } = await fixture('e-single');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();

    addPendingEnrollment({ ...pending, name: 'alice-laptop' });
    const ctx = registerAdmitContext({ ...context(spy.api), t: seen.t });
    push(candidate);
    await settle();
    await approve(ctx, 'e-single', candidate);

    expect(getEnrollmentEngineState().progressById['e-single']).toEqual({
      phase: 'done',
      steps: 1,
      name: 'alice-laptop',
      nodeId: null,
    });
    expect(seen.keys.filter((key) => key === 'nodes.enrollment.admitted')).toHaveLength(1);
    ctx.release();
  });

  test('中继模式：第二步落账之前不报「节点已加入」，落账之后只报一次', async () => {
    const { pending, candidate } = await fixture('e-two');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const second = followUpSpy([{ ok: true }], gate);
    let refreshed = 0;

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({
      ...context(spy.api),
      t: seen.t,
      followUp: second.followUp,
      onDone: () => {
        refreshed += 1;
      },
    });
    push(candidate);
    await settle();
    await approve(ctx, 'e-two', candidate);

    // admit 本身照常落账：pending 清掉、记进 admittedIds，只是「完成」的信号还没给。
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-two']);
    expect(listPendingEnrollments()).toHaveLength(0);
    expect(getEnrollmentEngineState().progressById['e-two']).toMatchObject({
      phase: 'distributing',
      steps: 2,
    });
    expect(seen.keys).not.toContain('nodes.enrollment.admitted');
    expect(second.calls).toEqual([{ nodeId: admittedNodeIdFor('e-two'), signer: null }]);
    const refreshedAfterAdmit = refreshed;

    open();
    await settle();
    expect(phaseOf('e-two')).toBe('done');
    expect(seen.keys.filter((key) => key === 'nodes.enrollment.admitted')).toHaveLength(1);
    expect(refreshed).toBe(refreshedAfterAdmit + 1);
    ctx.release();
  });

  test('第二步自己也要进写锁：必须等 admit 放开锁再跑，否则互相等死', async () => {
    const { pending, candidate } = await fixture('e-lock');
    const spy = apiSpy({ ok: true, hubAck: true });
    const followUp: FollowUp = () => withKeyLogLock(async () => ({ ok: true as const }));

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({ ...context(spy.api), followUp });
    push(candidate);
    await settle();
    await approve(ctx, 'e-lock', candidate);

    expect(phaseOf('e-lock')).toBe('done');
    ctx.release();
  });

  test('第二次验证被取消：节点已加入、成员密钥待补发；补发只跑第二步', async () => {
    const { pending, candidate } = await fixture('e-key');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();
    const second = followUpSpy([{ ok: false, code: 'aborted' }, { ok: true }]);
    const passkey = { kind: 'passkey', credentialId: 'cred-1' };
    let prompts = 0;
    const prompt = {
      ...promptSpy(ROOT_SIGNER).prompt,
      withSigner: (fn: (signer: unknown) => unknown) => {
        prompts += 1;
        return Promise.resolve(fn(passkey));
      },
    } as unknown as AdmitContext['prompt'];

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({
      ...context(spy.api, prompt),
      t: seen.t,
      followUp: second.followUp,
    });
    push(candidate);
    await settle();
    await approve(ctx, 'e-key', candidate);

    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-key']);
    expect(phaseOf('e-key')).toBe('keyPending');
    expect(seen.keys).toContain('nodes.enrollment.memberKeyPending');
    expect(seen.keys).not.toContain('nodes.enrollment.admitted');

    await ctx.resendMemberKey('e-key');

    expect(prompts).toBe(1);
    // 没有再签 admit-node：整个补发只是把第二步用当场拿到的签名者重跑一次。
    expect(spy.appended).toHaveLength(1);
    expect(second.calls).toHaveLength(2);
    expect(second.calls[1]).toEqual({ nodeId: admittedNodeIdFor('e-key'), signer: passkey });
    expect(phaseOf('e-key')).toBe('done');
    expect(seen.keys.filter((key) => key === 'nodes.enrollment.admitted')).toHaveLength(1);
    ctx.release();
  });

  /** 接管 `console.warn`：断言留痕，也不让预期内的告警刷屏。 */
  function captureWarn() {
    const real = console.warn;
    const calls: unknown[][] = [];
    console.warn = (...args: unknown[]) => {
      calls.push(args);
    };
    return {
      calls,
      restore: () => {
        console.warn = real;
      },
    };
  }

  function count(keys: string[], key: string): number {
    return keys.filter((row) => row === key).length;
  }

  test('补发时取消凭据框：状态退回待补发，第二步没有再跑，也不再告警', async () => {
    const { pending, candidate } = await fixture('e-key-cancel');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();
    const second = followUpSpy([{ ok: false, code: 'RELAY_OFFLINE' }]);
    const phasesAtPrompt: (string | undefined)[] = [];
    const prompt = {
      ...promptSpy(ROOT_SIGNER).prompt,
      withSigner: () => {
        // 补发真的走到了要凭据这一步，此刻行上显示的是「2/2」。
        phasesAtPrompt.push(phaseOf('e-key-cancel'));
        return Promise.resolve(null);
      },
    } as unknown as AdmitContext['prompt'];

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({
      ...context(spy.api, prompt),
      t: seen.t,
      followUp: second.followUp,
    });
    push(candidate);
    await settle();
    await approve(ctx, 'e-key-cancel', candidate);
    expect(getEnrollmentEngineState().progressById['e-key-cancel']).toMatchObject({
      phase: 'keyPending',
      keyError: 'RELAY_OFFLINE',
    });
    expect(count(seen.keys, 'nodes.enrollment.memberKeyPending')).toBe(1);

    const warn = captureWarn();
    await ctx.resendMemberKey('e-key-cancel');
    warn.restore();

    expect(phasesAtPrompt).toEqual(['distributing']);
    expect(second.calls).toHaveLength(1);
    expect(phaseOf('e-key-cancel')).toBe('keyPending');
    // 用户自己取消的：上一次的失败原因清掉，不再弹告警，控制台也不留痕。
    expect(getEnrollmentEngineState().progressById['e-key-cancel']?.keyError).toBeUndefined();
    expect(count(seen.keys, 'nodes.enrollment.memberKeyPending')).toBe(1);
    expect(warn.calls).toEqual([]);
    ctx.release();
  });

  test('设置页与面板同时挂着：第二步只跑一次，「节点已加入」只报一次', async () => {
    const { pending, candidate } = await fixture('e-two-slots');
    const spy = apiSpy({ ok: true, hubAck: true });
    const page = { seen: tSpy(), second: followUpSpy([]) };
    const panel = { seen: tSpy(), second: followUpSpy([]) };

    addPendingEnrollment(pending);
    const pageCtx = registerAdmitContext({
      ...context(spy.api),
      t: page.seen.t,
      followUp: page.second.followUp,
    });
    const panelCtx = registerAdmitContext({
      ...context(spy.api),
      t: panel.seen.t,
      followUp: panel.second.followUp,
    });
    push(candidate);
    await settle();
    await approve(pageCtx, 'e-two-slots', candidate);
    // 轮询又看到同一张证书：已经收尾的那条不会再起第二步。
    push(candidate);
    await settle();
    await panelCtx.confirmManually('e-two-slots');

    expect(spy.appended).toHaveLength(1);
    expect(page.second.calls.length + panel.second.calls.length).toBe(1);
    expect(phaseOf('e-two-slots')).toBe('done');
    const keys = [...page.seen.keys, ...panel.seen.keys];
    expect(count(keys, 'nodes.enrollment.admitted')).toBe(1);
    panelCtx.release();
    pageCtx.release();
  });

  test('passkey 手动确认的完整链路：两次断言，第二次落账后才算完成', async () => {
    const { pending, candidate } = await fixture('e-passkey');
    addPendingEnrollment(pending);
    clearPendingMetaKeysForTest();
    const seen = tSpy();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let asserts = 0;
    const part = (byte: number) => encodeBase64url(new Uint8Array([byte]));
    const passkey = {
      kind: 'passkey' as const,
      credentialId: 'cred-1',
      assert: async (_challenge: Uint8Array, credentialId: string) => {
        asserts += 1;
        // 第二次仪式停在这里：此刻 admit-node 已落账，成员密钥还没签。
        if (asserts === 2) await gate;
        return {
          id: credentialId,
          response: { clientDataJSON: part(1), authenticatorData: part(2), signature: part(3) },
        } as never;
      },
    };
    const appended: unknown[] = [];
    const api = {
      keyLogHead: () =>
        Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) }),
      appendKeyLog: (body: unknown) => {
        appended.push(body);
        return Promise.resolve({ ok: true as const, hubAck: true, relayAck: true });
      },
    } as unknown as AuthApi;
    const relayApi = {
      metaKeyPrepare: () => Promise.resolve({ payload: 'AQID', payloadHash: 'h' }),
      status: () => Promise.resolve({ mode: 'relay', relays: [], metaKeyLagging: [] }),
    } as never;
    const prompt = {
      ...promptSpy().prompt,
      // 与真的凭据框一样：拿到的签名者进复用窗口，第二步从窗口里取同一把。
      request: async () => {
        rememberSigner(passkey, Date.now());
        return passkey;
      },
    } as unknown as AdmitContext['prompt'];
    const ctx = registerAdmitContext({
      ...context(api, prompt),
      t: seen.t,
      enrollmentApi: {
        getEnrollment: () =>
          Promise.resolve({
            status: 'redeemed',
            enroll_pk: pending.enrollPk,
            certificate: candidate.certificate,
            cert_sig: candidate.certSig,
          }),
      } as unknown as AdmitContext['enrollmentApi'],
      followUp: relayAdmitFollowUp({
        api,
        relayApi,
        mode: {
          uid: UID,
          rootEpoch: 1,
          kdfParams: { salt: 'x', memory_kib: 64, iterations: 1, parallelism: 1 },
        },
        lock: withKeyLogLock,
      }),
    });

    push(candidate);
    await settle();
    const confirming = ctx.confirmManually('e-passkey');
    await settle(12);
    expect(asserts).toBe(2);
    expect(appended).toHaveLength(1);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-passkey']);
    expect(phaseOf('e-passkey')).toBe('distributing');
    expect(seen.keys).not.toContain('nodes.enrollment.admitted');

    open();
    await confirming;
    expect(asserts).toBe(2);
    expect(appended).toHaveLength(2);
    expect(phaseOf('e-passkey')).toBe('done');
    expect(count(seen.keys, 'nodes.enrollment.admitted')).toBe(1);
    ctx.release();
    resetMeshRelayStateForTest();
    clearPendingMetaKeysForTest();
  });

  /** 上一次手动确认已签、上级没确认：手上留着一份可重发的记录，轮询会自动重发它。 */
  async function unconfirmedFixture(id: string) {
    const { pending, candidate } = await fixture(id);
    addPendingEnrollment(pending);
    const stash = apiSpy({ ok: false, code: 'HUB_TIMEOUT' });
    await submitAdmitRecord(stash.api, id, { bytes: 'YWJj', sig: 'ZGVm' });
    return candidate;
  }

  test('未确认记录的后台重发不是用户手势：不起第二步，直接待补发', async () => {
    const candidate = await unconfirmedFixture('e-auto-passkey');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();
    const second = followUpSpy([]);
    const ctx = registerAdmitContext({
      ...context(spy.api),
      t: seen.t,
      followUp: second.followUp,
    });
    push(candidate);
    await settle();

    expect(spy.appended).toHaveLength(1);
    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-auto-passkey']);
    expect(second.calls).toEqual([]);
    expect(phaseOf('e-auto-passkey')).toBe('keyPending');
    expect(seen.keys).toContain('nodes.enrollment.memberKeyPending');
    expect(seen.keys).not.toContain('nodes.enrollment.admitted');
    ctx.release();
  });

  test('未确认记录的后台重发：复用窗口里是根钥也不自动签第二步', async () => {
    const candidate = await unconfirmedFixture('e-auto-root');
    rememberSigner({ kind: 'root', rootKey }, NOW);
    const spy = apiSpy({ ok: true, hubAck: true });
    const second = followUpSpy([]);
    const ctx = registerAdmitContext({ ...context(spy.api), followUp: second.followUp });
    push(candidate);
    await settle();

    expect(spy.appended).toHaveLength(1);
    expect(second.calls).toEqual([]);
    expect(phaseOf('e-auto-root')).toBe('keyPending');
    ctx.release();
  });

  test('用户点「重试」重发未确认记录：是用户手势，第二步照常跑', async () => {
    await unconfirmedFixture('e-manual-resend');
    rememberSigner({ kind: 'passkey', credentialId: 'cred-1' }, NOW);
    const spy = apiSpy({ ok: true, hubAck: true });
    const second = followUpSpy([]);
    const ctx = registerAdmitContext({ ...context(spy.api), followUp: second.followUp });

    await ctx.confirmManually('e-manual-resend');

    expect(second.calls).toHaveLength(1);
    expect(phaseOf('e-manual-resend')).toBe('done');
    ctx.release();
  });

  test('第二步抛异常：节点已加入、待补发并带上原因，原始异常留在控制台', async () => {
    const { pending, candidate } = await fixture('e-key-throw');
    const spy = apiSpy({ ok: true, hubAck: true });
    const err = new Error('socket hang up');
    const followUp: FollowUp = () => Promise.reject(err);

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({ ...context(spy.api), followUp });
    const warn = captureWarn();
    push(candidate);
    await settle();
    await approve(ctx, 'e-key-throw', candidate);
    warn.restore();

    expect(getEnrollmentEngineState().admittedIds).toEqual(['e-key-throw']);
    expect(getEnrollmentEngineState().progressById['e-key-throw']).toMatchObject({
      phase: 'keyPending',
      keyError: 'socket hang up',
    });
    expect(warn.calls).toContainEqual(['[enroll] member key step failed', err]);
    ctx.release();
  });

  test('两步之间发起的消费方卸载了：第二步照样收场，不悬在「2/2」', async () => {
    const { pending, candidate } = await fixture('e-unmount');
    const spy = apiSpy({ ok: true, hubAck: true });
    const seen = tSpy();
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const second = followUpSpy([{ ok: true }], gate);

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({
      ...context(spy.api),
      t: seen.t,
      followUp: second.followUp,
    });
    push(candidate);
    await settle();
    await approve(ctx, 'e-unmount', candidate);
    expect(phaseOf('e-unmount')).toBe('distributing');

    ctx.release();
    open();
    await settle();

    expect(phaseOf('e-unmount')).toBe('done');
    expect(count(seen.keys, 'nodes.enrollment.admitted')).toBe(1);
    // 已注销的消费方按钮不再生效。
    await ctx.resendMemberKey('e-unmount');
    expect(second.calls).toHaveLength(1);
  });

  test('中继状态还没拉到的消费方（mode 为 null）：点确认什么都不签，也不要凭据', async () => {
    const { pending } = await fixture('e-not-ready');
    addPendingEnrollment(pending);
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy({ kind: 'root', rootKey });
    const ctx = registerAdmitContext({ ...context(spy.api, prompt.prompt), mode: null });

    await ctx.confirmManually('e-not-ready');

    expect(prompt.requests).toBe(0);
    expect(spy.appended).toHaveLength(0);
    expect(phaseOf('e-not-ready')).toBeUndefined();
    ctx.release();
  });

  test('凭据框事先知道要验证几次：有第二步报 2，没有报 1', async () => {
    const seen: unknown[] = [];
    const prompt = {
      ...promptSpy().prompt,
      request: (options: unknown) => {
        seen.push(options);
        return Promise.resolve(null);
      },
    } as unknown as AdmitContext['prompt'];
    const spy = apiSpy({ ok: true, hubAck: true });
    const { pending } = await fixture('e-hint');
    addPendingEnrollment(pending);

    const relay = registerAdmitContext({
      ...context(spy.api, prompt),
      followUp: followUpSpy([]).followUp,
    });
    await relay.confirmManually('e-hint');
    relay.release();
    const plain = registerAdmitContext(context(spy.api, prompt));
    await plain.confirmManually('e-hint');
    plain.release();

    expect(seen).toEqual([
      { purpose: 'admit', reuse: true, passkeyCeremonies: 2 },
      { purpose: 'admit', reuse: true, passkeyCeremonies: 1 },
    ]);
  });

  test('确认途中抛异常（超时 / 断网）：行内留一句成句的提示，pending 留着可重试', async () => {
    const { pending, candidate } = await fixture('e-raw');
    const seen = tSpy();
    let heads = 0;
    const appended: unknown[] = [];
    const api = {
      keyLogHead: () => {
        heads += 1;
        if (heads === 1) return Promise.reject(new Error('socket hang up'));
        return Promise.resolve({ seq: 5, hash: encodeBase64url(new Uint8Array(32).fill(7)) });
      },
      appendKeyLog: (body: unknown) => {
        appended.push(body);
        return Promise.resolve({ ok: true as const, hubAck: true });
      },
    } as unknown as AuthApi;

    addPendingEnrollment(pending);
    const ctx = registerAdmitContext({ ...context(api), t: seen.t });
    push(candidate);
    await settle();
    await approve(ctx, 'e-raw', candidate);

    expect(getEnrollmentEngineState().failureById).toEqual({
      'e-raw': 'nodes.enrollment.admitFailed',
    });
    expect(seen.keys).toContain('nodes.enrollment.admitFailed');
    expect(seen.keys).not.toContain('socket hang up');
    expect(listPendingEnrollments()).toHaveLength(1);
    // 没落账的那次不留进度，行回到待确认。
    expect(phaseOf('e-raw')).toBeUndefined();

    // 用户点重试成功：失败提示随之清掉。
    await approve(ctx, 'e-raw', candidate);
    expect(appended).toHaveLength(1);
    expect(getEnrollmentEngineState().failureById).toEqual({});
    expect(phaseOf('e-raw')).toBe('done');
    ctx.release();
  });

  test('手动确认时新节点还没响应：提示留在行内', async () => {
    const { pending } = await fixture('e-nocert');
    addPendingEnrollment(pending);
    const spy = apiSpy({ ok: true, hubAck: true });
    const prompt = promptSpy({ kind: 'root', rootKey });
    const ctx = registerAdmitContext(context(spy.api, prompt.prompt));

    await ctx.confirmManually('e-nocert');

    expect(getEnrollmentEngineState().failureById).toEqual({
      'e-nocert': 'nodes.enrollment.noCertificateYet',
    });
    expect(spy.appended).toHaveLength(0);
    ctx.release();
  });

  test('证书到达时清掉「新节点尚未响应」；别的失败提示不会被轮询顺手抹掉', async () => {
    const { pending, candidate } = await fixture('e-late-cert');
    addPendingEnrollment(pending);
    const passkey = { kind: 'passkey', credentialId: 'cred-1' };
    const ctx = registerAdmitContext(
      context(apiSpy({ ok: true, hubAck: true }).api, promptSpy(passkey).prompt)
    );
    await ctx.confirmManually('e-late-cert');
    expect(getEnrollmentEngineState().failureById).toEqual({
      'e-late-cert': 'nodes.enrollment.noCertificateYet',
    });

    // 证书到了停在待确认——那句「尚未响应」必须跟着消失。
    push(candidate);
    await settle();
    expect(getEnrollmentEngineState().failureById).toEqual({});
    expect(Object.keys(getEnrollmentEngineState().certificateSasById)).toEqual(['e-late-cert']);

    setEnrollmentEngineStateForTest({
      failureById: { 'e-late-cert': 'nodes.enrollment.staleRecord' },
    });
    push(candidate);
    await settle();
    expect(getEnrollmentEngineState().failureById).toEqual({
      'e-late-cert': 'nodes.enrollment.staleRecord',
    });
    ctx.release();
  });

  test('过期的那条留下一条带名字的结果', async () => {
    const { pending } = await fixture('e-exp');
    addPendingEnrollment({ ...pending, name: 'bob-server' });
    configureEnrollmentEngineForTest({ now: () => pending.exp + 1 });
    const ctx = registerAdmitContext(context(apiSpy({ ok: true, hubAck: true }).api));

    expect(getEnrollmentEngineState().progressById['e-exp']).toEqual({
      phase: 'expired',
      steps: 1,
      name: 'bob-server',
      nodeId: null,
    });
    ctx.release();
  });
});

describe('resetEnrollmentEngineForTest', () => {
  test('撤掉回路与上下文，并把协作 store 一起归零', async () => {
    const { pending } = await fixture('e-11');
    addPendingEnrollment(pending);
    await submitAdmitRecord(apiSpy({ ok: false, code: 'HUB_TIMEOUT' }).api, 'e-11', {
      bytes: 'YWJj',
      sig: 'ZGVm',
    });
    rememberSigner({ kind: 'root', rootKey: rootKeyFromSeed(new Uint8Array(32).fill(9)) }, NOW);
    registerAdmitContext(context(apiSpy({ ok: true, hubAck: true }).api));
    expect(enrollmentEngineDebugForTest()).toMatchObject({ contexts: 1, watching: true });

    resetEnrollmentEngineForTest();
    expect(enrollmentEngineDebugForTest()).toEqual({
      contexts: 0,
      watching: false,
      sweeping: false,
    });
    expect(getEnrollmentEngineState()).toEqual({
      busyPendingId: null,
      busyIds: [],
      admittedIds: [],
      expiredIds: [],
      cancelledIds: [],
      clearedIds: [],
      unconfirmedIds: [],
      certificateSasById: {},
      invalidById: {},
      failureById: {},
      progressById: {},
    });
    expect(pushHandlers.size).toBe(0);
    expect(listPendingEnrollments()).toHaveLength(0);
    expect(listUnconfirmedRecordIds()).toEqual([]);
  });
});
