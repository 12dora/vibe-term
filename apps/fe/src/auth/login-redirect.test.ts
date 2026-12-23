import { describe, expect, test } from 'bun:test';
import { createLoginRedirect, holdLoginRedirect } from './login-redirect';

interface Harness {
  navigated: string[];
  kept: number[];
  redirect: (to: string) => void;
  settle: () => void;
  setSession: (present: boolean) => void;
  setTransition: (active: boolean) => void;
}

function harness(init: { pending?: boolean; session?: boolean } = {}): Harness {
  const navigated: string[] = [];
  const kept: number[] = [];
  let pending = init.pending ?? false;
  let session = init.session ?? true;
  let transition = false;
  let release: (() => void) | null = null;
  const settled = new Promise<void>((resolve) => {
    release = resolve;
  });
  const redirect = createLoginRedirect({
    navigate: (to) => navigated.push(to),
    authTransitionActive: () => transition,
    onSessionKept: () => kept.push(1),
    replacementPending: () => pending,
    replacementSettled: () => (pending ? settled : Promise.resolve()),
    sessionPresent: () => session,
  });
  return {
    navigated,
    kept,
    redirect,
    settle: () => {
      pending = false;
      release?.();
    },
    setSession: (value) => {
      session = value;
    },
    setTransition: (value) => {
      transition = value;
    },
  };
}

/** 等所有已排队的微任务跑完。 */
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('createLoginRedirect', () => {
  test('平时直接跳登录页', () => {
    const h = harness();
    h.redirect('/login?next=%2Fdevices');
    expect(h.navigated).toEqual(['/login?next=%2Fdevices']);
  });

  test('退出 mesh 期间压住不跳', () => {
    const h = harness();
    h.setTransition(true);
    h.redirect('/login');
    expect(h.navigated).toEqual([]);
  });

  test('两阶段会话替换期间不跳；替换成功后仍然不跳', async () => {
    const h = harness({ pending: true });
    h.redirect('/login?next=%2Fsettings');
    expect(h.navigated).toEqual([]);

    h.settle();
    await flush();
    // 新会话被接受（或旧会话原样装回）：用户手上还有会话，不该被踢去登录页，
    // 但被那次 401 / 4401 拆掉的连接要重新拉起来。
    expect(h.navigated).toEqual([]);
    expect(h.kept).toEqual([1]);
  });

  test('同一段窗口里的多次跳转只判定一次；下一段窗口照常判定', async () => {
    const h = harness();
    for (let round = 1; round <= 2; round += 1) {
      const release = holdLoginRedirect();
      h.redirect('/login?next=%2Fa');
      h.redirect('/login?next=%2Fb');
      await flush();
      h.redirect('/login?next=%2Fc');
      release();
      await flush();
      expect(h.kept).toHaveLength(round);
    }
    expect(h.navigated).toEqual([]);

    const release = holdLoginRedirect();
    h.redirect('/login?next=%2Fa');
    h.redirect('/login?next=%2Fb');
    h.setSession(false);
    release();
    await flush();
    expect(h.navigated).toEqual(['/login?next=%2Fa']);
  });

  test('替换落定后手上真没会话了，才补这一跳', async () => {
    const h = harness({ pending: true });
    h.redirect('/login?next=%2Fsettings');
    h.setSession(false);
    h.settle();
    await flush();
    expect(h.navigated).toEqual(['/login?next=%2Fsettings']);
    expect(h.kept).toEqual([]);
  });

  test('挂起期间用户已进入退出 mesh 流程：补跳也要压住', async () => {
    const h = harness({ pending: true });
    h.redirect('/login');
    h.setSession(false);
    h.setTransition(true);
    h.settle();
    await flush();
    expect(h.navigated).toEqual([]);
  });
});

describe('holdLoginRedirect', () => {
  test('占住期间不跳；释放时会话还在就留在原页并重连', async () => {
    const h = harness();
    const release = holdLoginRedirect();
    h.redirect('/login');
    await flush();
    expect(h.navigated).toEqual([]);
    expect(h.kept).toEqual([]);

    release();
    await flush();
    expect(h.navigated).toEqual([]);
    expect(h.kept).toEqual([1]);
  });

  test('占住期间会话被清掉（重新登录失败 / 登出）：释放后补跳', async () => {
    const h = harness();
    const release = holdLoginRedirect();
    h.redirect('/login?next=%2Fsettings');
    h.setSession(false);
    release();
    await flush();
    expect(h.navigated).toEqual(['/login?next=%2Fsettings']);
    expect(h.kept).toEqual([]);
  });

  test('释放之后恢复原样，后来的跳转立即执行', async () => {
    const h = harness();
    holdLoginRedirect()();
    h.redirect('/login');
    expect(h.navigated).toEqual(['/login']);
  });

  test('重叠占用要全部释放；同一个释放函数重复调用不会放掉别人的', async () => {
    const h = harness({ session: false });
    const first = holdLoginRedirect();
    const second = holdLoginRedirect();
    h.redirect('/login');
    first();
    first();
    await flush();
    expect(h.navigated).toEqual([]);
    second();
    await flush();
    expect(h.navigated).toEqual(['/login']);
  });

  test('占用释放时会话替换仍在进行：等替换也落定才判定', async () => {
    const h = harness({ pending: true });
    const release = holdLoginRedirect();
    h.redirect('/login');
    release();
    await flush();
    expect(h.kept).toEqual([]);
    h.settle();
    await flush();
    expect(h.kept).toEqual([1]);
    expect(h.navigated).toEqual([]);
  });
});
