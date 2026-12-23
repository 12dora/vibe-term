// 全局 401 → `/login` 这一跳的守卫。
//
// 会话拦截器只知道「这个请求 401 了」，判断不了此刻应不应该把整页踢去登录页。三类窗口
// 里必须压住：
//   * 退出 mesh（`isAuthTransitionActive()`）：本机会话是我们自己清掉的，在途请求的 401
//     全是预期内的，跳走会把还在等网关重启的编排一起卸载掉；
//   * 两阶段会话替换（改密后用新密码重新登录）：旧会话已被服务端撤销，这段窗口里的 401 是预期内的
//     （在途请求、仪式本身）。先把这一跳挂起，等替换落定之后再看还需不需要——那时手上真没有会话了才跳；
//   * 调用方用 `holdLoginRedirect()` 占住的窗口：改密的记录一落账服务端就断开连接，比改密请求返回、
//     也比上面的会话替换开始都早，所以要从送出记录之前压到会话接回或清掉为止。判定规则同上。

import {
  hasSessionKey,
  isSessionReplacementPending,
  whenSessionReplacementSettled,
} from './session-key-store';

export interface LoginRedirectDeps {
  navigate: (to: string) => void;
  authTransitionActive: () => boolean;
  /**
   * 挂起的那一跳最终被判定为不需要跳（替换落定后手上仍有会话）时调用。
   *
   * 触发这一跳的信号（业务端点 401、WS 4401）可能已经把这条 WS 拆了，而它不会自己回来：
   * 会话既然还在，就让宿主把连接重新拉起来，否则页面留在原地但再也收不到事件。
   */
  onSessionKept?: () => void;
  replacementPending?: () => boolean;
  replacementSettled?: () => Promise<void>;
  sessionPresent?: () => boolean;
}

let holds = 0;
let onHoldsReleased: (() => void)[] = [];

/** 占住登录页跳转，返回释放函数。可重叠，全部释放后才判定；同一个释放函数重复调用只算一次。 */
export function holdLoginRedirect(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds > 0) return;
    const waiting = onHoldsReleased;
    onHoldsReleased = [];
    for (const resume of waiting) resume();
  };
}

function whenHoldsReleased(): Promise<void> {
  if (holds === 0) return Promise.resolve();
  return new Promise((resolve) => onHoldsReleased.push(resolve));
}

/** 造一个可以直接交给 `installSessionInterceptor({ navigate })` 的跳转实现。 */
export function createLoginRedirect(deps: LoginRedirectDeps): (to: string) => void {
  const replacing = deps.replacementPending ?? isSessionReplacementPending;
  const settled = deps.replacementSettled ?? whenSessionReplacementSettled;
  const present = deps.sessionPresent ?? hasSessionKey;

  const pending = (): boolean => holds > 0 || replacing();
  // 等待期间可能又开始新的占用或替换，直到两者都结束才判定。
  const whenIdle = async (): Promise<void> => {
    while (pending()) {
      await whenHoldsReleased();
      await settled();
    }
  };

  const go = (to: string): void => {
    if (deps.authTransitionActive()) return;
    deps.navigate(to);
  };

  let parked = false;
  return (to) => {
    if (deps.authTransitionActive()) return;
    if (!pending()) {
      deps.navigate(to);
      return;
    }
    // 同一段窗口里的多次跳转合成一次判定：每判定一次都会重连，后一次会断开前一次刚建的连接。
    if (parked) return;
    parked = true;
    void whenIdle().then(() => {
      parked = false;
      // 落定后手上还有会话（新的被接受，或旧的原样装回）就不必跳；
      // 真的什么都不剩了（用户登出 / 会话被判失效）才补这一跳。
      if (present()) {
        deps.onSessionKept?.();
        return;
      }
      go(to);
    });
  };
}
