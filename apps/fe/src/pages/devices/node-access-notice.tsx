// 在线却进不去的两档：还没登录、打不通。整理模式的分节与概览卡片共用同一套判定与文案。

import { NodeLoginButton } from '@/auth/NodeLoginButton';
import { NodeRetryConnectButton } from '@/auth/NodeRetryConnectButton';
import { nodeLoginFailureTextKey } from '@/auth/login-failure-text';
import type { NodeLoginGate } from '@/auth/use-node-login';
import { NodeCardNotice } from '@vibeterm/panels/device-management';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { NodeDeviceGroupEntry } from './node-group-state';

/**
 * 在线但没有该 node 会话时的那一档。
 *
 * 会话钥还在（或能从 IndexedDB 恢复）就由门闸静默登完，用户全程不用点。
 * 只有门闸判定 `blocked` 才给按钮，说明换成失败原因。
 */
function SignedOutNotice({ node, gate }: { node: NodeDeviceGroupEntry; gate: NodeLoginGate }) {
  const { t } = useTranslation();
  if (gate.status === 'pending') {
    return (
      <NodeCardNotice
        data-testid={`devices-node-signing-in-${node.runtimeNodeId}`}
        action={
          <Loader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" />
        }
      >
        {t('auth.node.loggingIn')}
      </NodeCardNotice>
    );
  }
  const hint = gate.status === 'blocked' ? nodeLoginFailureTextKey(gate.code, gate.retrying) : null;
  return (
    <NodeCardNotice
      data-testid={`devices-node-login-${node.runtimeNodeId}`}
      tone={hint ? 'error' : 'muted'}
      action={<NodeLoginButton nodeId={node.runtimeNodeId} nodeName={node.name} />}
    >
      {t(hint ?? 'devices.nodes.signInToManage')}
    </NodeCardNotice>
  );
}

/**
 * 打不通的那一档：这不是登录问题，不给登录按钮。
 * 退避还排着就等它；额度用完了才摆「重试连接」，那时自动重试已经不会再来。
 */
function UnreachableNotice({ node, gate }: { node: NodeDeviceGroupEntry; gate: NodeLoginGate }) {
  const { t } = useTranslation();
  return (
    <NodeCardNotice
      data-testid={`devices-node-unreachable-${node.runtimeNodeId}`}
      data-retrying={gate.retrying ? 'true' : 'false'}
      action={
        gate.retrying ? null : (
          <NodeRetryConnectButton nodeId={node.runtimeNodeId} nodeName={node.name} />
        )
      }
    >
      {t(nodeLoginFailureTextKey(gate.code, gate.retrying) ?? 'auth.node.unreachable')}
    </NodeCardNotice>
  );
}

export function NodeAccessNotice(props: {
  node: NodeDeviceGroupEntry;
  gate: NodeLoginGate;
  state: 'signedOut' | 'unreachable';
}) {
  return props.state === 'signedOut' ? (
    <SignedOutNotice {...props} />
  ) : (
    <UnreachableNotice {...props} />
  );
}
