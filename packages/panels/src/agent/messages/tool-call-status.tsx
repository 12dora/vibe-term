import type { UiToolCall } from '@vibeterm/stores';
import { Button } from '@vibeterm/ui/button';
import { CheckIcon, CircleAlertIcon, Loader2Icon, XIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { asText, isRecord } from './tool-brief';

function callErrorText(call: UiToolCall): string | null {
  if (isRecord(call.output) && typeof call.output.error === 'string') {
    return call.output.error;
  }
  if (call.isError) {
    return asText(call.output);
  }
  return null;
}

interface ToolCallStatus {
  pendingApproval: boolean;
  denied: boolean;
  errorText: string | null;
  deniedReason: string;
  running: boolean;
}

export function toolCallStatus(
  call: UiToolCall,
  confirmationId: string | undefined
): ToolCallStatus {
  const pendingApproval = Boolean(confirmationId) && !call.resolved;
  const denied = call.resolved && call.denied;
  return {
    pendingApproval,
    denied,
    errorText: call.resolved && !denied ? callErrorText(call) : null,
    deniedReason: denied && typeof call.output === 'string' ? call.output : '',
    running: !call.resolved && !pendingApproval,
  };
}

/** 四态互斥：运行中 / 出错 / 被拒 / 成功；待确认（未 resolved 且非运行）不显示图标 */
export function ToolStatusIcon({ call, status }: { call: UiToolCall; status: ToolCallStatus }) {
  if (status.running) {
    return <Loader2Icon className="text-muted-foreground size-3 shrink-0 animate-spin" />;
  }
  if (!call.resolved) return null;
  if (status.errorText !== null) {
    return <CircleAlertIcon className="text-destructive size-3 shrink-0" />;
  }
  if (status.denied) {
    return <XIcon className="text-destructive size-3 shrink-0" />;
  }
  return <CheckIcon className="size-3 shrink-0 text-success" />;
}

export function ToolApproval({
  call,
  confirmationId,
  onDecide,
}: {
  call: UiToolCall;
  confirmationId: string;
  onDecide?: (confirmationId: string, approved: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div
      data-testid={`agent-tool-approval-${call.toolCallId}`}
      className="flex items-center gap-2 pt-1"
    >
      <span className="text-muted-foreground min-w-0 flex-1 text-xs">
        {t('agent.confirm.title')}
      </span>
      <Button
        data-testid="agent-confirm-approve"
        size="xs"
        variant="secondary"
        onClick={() => onDecide?.(confirmationId, true)}
      >
        <CheckIcon />
        {t('agent.confirm.approve')}
      </Button>
      <Button
        data-testid="agent-confirm-deny"
        size="xs"
        variant="destructive"
        onClick={() => onDecide?.(confirmationId, false)}
      >
        <XIcon />
        {t('agent.confirm.deny')}
      </Button>
    </div>
  );
}
