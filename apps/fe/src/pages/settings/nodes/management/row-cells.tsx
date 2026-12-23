// 节点表的通用单元格与「不可写」提示：正常行与待批准行共用，放这里避免两个行组件互相 import。

import { getMeshRelayState, subscribeMeshRelay } from '@/node/mesh-relay';
import { cn } from '@vibeterm/ui';
import { Button } from '@vibeterm/ui/button';
import { InfoTip } from '@vibeterm/ui/popover';
import { TriangleAlert } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { type MeshPortReach, blockedPortReaches, formatPortReach } from '../port-reach';
import type { NodeActionDeps } from './types';

type Translate = (key: string, options?: Record<string, unknown>) => string;

/**
 * 卡片里的地址：`mergeNodes` 拿不到地址时给的是字面量「—」（待批准行更是恒为「—」），
 * 不是 `null`。卡片上一个孤零零的破折号既读不出信息、还配一枚复制「—」的按钮，
 * 因此这里把「没有地址」统一判成 `null`，调用方据此整行不出。
 */
export function displayAddress(address: string | null | undefined): string | null {
  const text = address?.trim();
  return !text || text === '—' ? null : text;
}

export function Th({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <th className={cn('whitespace-nowrap px-3 py-2 text-left font-medium', className)}>
      {children}
    </th>
  );
}

export function Td({ children, className }: { children: React.ReactNode; className?: string }) {
  return <td className={cn('whitespace-nowrap px-3 py-2 align-middle', className)}>{children}</td>;
}

export function Tag({ children, title }: { children: React.ReactNode; title?: string }) {
  return (
    <span
      className="rounded border border-border px-1 py-px text-[10px] text-muted-foreground"
      title={title}
    >
      {children}
    </span>
  );
}

/** 状态列旁的「已暂停」标记，与「当前」同一套 Tag。 */
export function PausedTag() {
  const { t } = useTranslation();
  return <Tag>{t('nodes.status.paused')}</Tag>;
}

/**
 * 不可写时的提示。调用方给了原因就用它（未挂中继时说「不可达」），
 * 否则退回中继未接入那一句。
 */
export function rowBlockedHint(
  t: Translate,
  deps: Pick<NodeActionDeps, 'uplinkWritable' | 'blockedHint'>
): string {
  if (deps.blockedHint) return deps.blockedHint;
  return t('relay.tenant.notAttached');
}

/**
 * 「成员密钥未送达」标记。
 *
 * 这台节点还没拿到当前世代的 `K_meta`：它解不开元数据块，因此名字与版本一律上报不了——
 * 表里那一串 hex 就是它的 node id，改名也会被版本门挡住。名单取自中继状态（服务端真相），
 * 直接订宿主级 store，不从行的 props 里层层传。
 */
export function MetaKeyLagTag({ nodeId }: { nodeId: string }) {
  const { t } = useTranslation();
  const relay = useSyncExternalStore(subscribeMeshRelay, getMeshRelayState, getMeshRelayState);
  const lagging = relay.metaKeyLagging.some(
    (row) => row.nodeId.toLowerCase() === nodeId.toLowerCase()
  );
  if (!lagging) return null;
  return (
    <span
      className="rounded border border-warning/40 px-1 py-px text-[10px] text-warning"
      title={t('relay.tenant.metaKey.lagging.rowHint')}
      data-testid={`nodes-meta-lag-${nodeId}`}
    >
      {t('relay.tenant.metaKey.lagging.rowTag')}
    </span>
  );
}

/**
 * 名字后的端口警告图标：仅 `blocked` 才出，悬停 / 聚焦 / 点按（触屏）弹出说明。
 * `ports` 缺失或全是 unknown / open 时不渲染，避免旧网关把「没探测」显示成故障。
 */
export function PortsWarning({
  nodeId,
  ports,
}: {
  nodeId: string;
  ports?: MeshPortReach[] | null;
}) {
  const { t } = useTranslation();
  const blocked = blockedPortReaches(ports);
  if (blocked.length === 0) return null;
  const text = t('nodes.ports.blocked', { list: blocked.map(formatPortReach).join(', ') });
  // 短标签只报「端口 不可达」；详情由 InfoTip 的 aria-describedby 承担，避免读屏重复朗读。
  const label = `${t('nodes.ports.label')} ${t('nodes.ports.status.blocked')}`;
  return (
    <InfoTip content={text}>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="-my-1 text-warning hover:text-warning"
        aria-label={label}
        data-testid={`nodes-ports-warning-${nodeId}`}
      >
        <TriangleAlert className="size-3.5" aria-hidden="true" />
      </Button>
    </InfoTip>
  );
}
