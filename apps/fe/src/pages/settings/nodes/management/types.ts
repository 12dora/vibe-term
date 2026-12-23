import type { CredentialPromptHandle } from '@/auth/credential-prompt';
import type { NodeRow } from '@/node/mesh-nodes';
import type { NodeUpgradeController } from '@/node/upgrade/types';
import type { AuthApi, AuthKdfParamsJson, AuthModeResponse } from '@vibeterm/api-client/auth/index';

/** 已确认带 uid / kdf 参数的 mesh 模式：管理动作都要签名，缺一不可。 */
export type ResolvedMode = AuthModeResponse & { uid: string; kdfParams: AuthKdfParamsJson };

/** 节点表与行内动作共用的依赖：签名凭据与刷新回调。 */
export interface NodeActionDeps {
  /** 上级链路当前接受管理写入（已挂上中继；未接入时 key-log 本机写入仍可用）。 */
  uplinkWritable: boolean;
  /** 不可写时的原因文案；可写时由调用方省略。 */
  blockedHint?: string;
  mode: ResolvedMode;
  api: AuthApi;
  prompt: CredentialPromptHandle;
  onChanged: () => void;
  /** 升级只依赖入口 → 目标的 peer link，与 enrollment / 吊销分开一套状态。 */
  upgrade: NodeUpgradeController;
}

/** 没有 uid / kdf 参数时不渲染管理动作；hook 不能条件调用，故给个不会被用到的占位。 */
export const PLACEHOLDER_KDF: AuthKdfParamsJson = {
  salt: '',
  memory_kib: 0,
  iterations: 0,
  parallelism: 0,
};

// ---------------------------------------------------------------------------
// 多选与远程卸载（O1）
// ---------------------------------------------------------------------------

/** 表格多选：勾选态与三个入口，状态本体在 `nodes-management.tsx` 里。 */
export interface NodeSelection {
  ids: ReadonlySet<string>;
  /** 可勾选的行数（排除入口自身与正在卸载的行）。 */
  selectableCount: number;
  toggle: (nodeId: string) => void;
  /** 表头那一个按钮：未全选时全选，已全选时清空。 */
  toggleAll: () => void;
}

/** 一台节点不能远程卸载的原因；`null` 表示可以卸。 */
export type UninstallSkipReason = 'self' | 'offline' | 'loginRequired' | 'tooOld' | 'uninstalling';

/** 卸载前的分拣结果：能卸的与被跳过的（附原因）。 */
export interface UninstallPlan {
  targets: NodeRow[];
  skipped: Array<{ row: NodeRow; reason: UninstallSkipReason }>;
}

/** 远程卸载对外的只读视图 + 触发入口。 */
export interface NodeUninstallController {
  /** 当前待确认的分拣结果；没有待确认的卸载时为 `null`。 */
  plan: UninstallPlan | null;
  /** 确认后整批正在跑。 */
  running: boolean;
  /** 已受理卸载（乐观标记）的行：服务端记录要等下一次节点刷新才到。 */
  scheduledIds: ReadonlySet<string>;
  /** 正在清除失败记录的行。 */
  clearingIds: ReadonlySet<string>;
  /** 打开确认框。 */
  request: (rows: NodeRow[]) => void;
  confirm: () => void;
  dismiss: () => void;
  /** 清除一行的卸载失败记录（`DELETE /api/mesh/nodes/:id/operation`）。 */
  clear: (row: NodeRow) => void;
}

// ---------------------------------------------------------------------------
// 吊销确认
// ---------------------------------------------------------------------------

/** 待确认的吊销：行内一台，或卡头选中的一批。 */
export interface RevokePlan {
  kind: 'single' | 'bulk';
  targets: NodeRow[];
}

/**
 * 吊销确认框的只读视图 + 两个出口。确认即关框：紧随其后的凭据对话框不能与它叠在一起。
 */
export interface RevokeController {
  plan: RevokePlan | null;
  /** 带上（可为空串的）原因确认。 */
  confirm: (reason: string) => void;
  dismiss: () => void;
}
