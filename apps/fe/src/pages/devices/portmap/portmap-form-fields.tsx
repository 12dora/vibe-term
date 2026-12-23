// 新建映射表单的字段与提示行。表单本体只留下探测、提交条件与布局。

import { Button } from '@vibeterm/ui/button';
import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { Notice } from '@vibeterm/ui/notice';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@vibeterm/ui/select';
import { useTranslation } from 'react-i18next';

import type { DialogNodeOption } from '../dialog-nodes';
import { NodeSelect } from '../node-select';
import {
  LISTEN_HOST_ANY,
  LISTEN_HOST_LOCAL,
  type PortMapFormState,
  type ProbeBlock,
  type SubmitBlock,
  validatePortMapForm,
} from './portmap-form-state';

export const SUBMIT_BLOCK_KEYS: Record<SubmitBlock, string> = {
  incomplete: 'devices.portmap.form.incomplete',
  invalidPort: 'devices.portmap.form.portRange',
  portTaken: 'devices.portmap.form.portInUse',
  sameNode: 'devices.portmap.form.sameNode',
};

const PROBE_BLOCK_KEYS: Record<ProbeBlock, string> = {
  reserved: 'devices.portmap.form.portReserved',
  inUse: 'devices.portmap.form.portInUse',
};

function ListenHostSelect({
  value,
  onChange,
}: {
  value: string;
  onChange: (host: string) => void;
}) {
  const { t } = useTranslation();
  const label =
    value === LISTEN_HOST_ANY
      ? t('devices.portmap.form.listenHostAny')
      : t('devices.portmap.form.listenHostLocal');
  return (
    <Select
      value={value}
      onValueChange={(next: string | null) => {
        if (next) onChange(next);
      }}
    >
      <SelectTrigger className="w-full" data-testid="portmap-listen-host">
        <SelectValue>
          <span className="truncate">{label}</span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={LISTEN_HOST_LOCAL}>
          {t('devices.portmap.form.listenHostLocal')}
        </SelectItem>
        <SelectItem value={LISTEN_HOST_ANY}>{t('devices.portmap.form.listenHostAny')}</SelectItem>
      </SelectContent>
    </Select>
  );
}

interface PortMapFieldGroupProps {
  state: PortMapFormState;
  options: DialogNodeOption[];
  patch: (next: Partial<PortMapFormState>) => void;
}

function ListenFields({
  state,
  options,
  patch,
  probeBlock,
}: PortMapFieldGroupProps & { probeBlock: ProbeBlock | null }) {
  const { t } = useTranslation();
  const invalidPort = validatePortMapForm(state).listenPort !== undefined;
  const probeError = probeBlock && (
    <span data-testid="portmap-listen-probe">{t(PROBE_BLOCK_KEYS[probeBlock])}</span>
  );
  return (
    <>
      <FormField label={t('devices.portmap.form.listenNode')}>
        <NodeSelect
          value={state.listenNodeId}
          options={options}
          onChange={(nodeId) => patch({ listenNodeId: nodeId })}
          testId="portmap-listen-node"
          ariaLabel={t('devices.portmap.form.listenNode')}
        />
      </FormField>
      <FormField label={t('devices.portmap.form.listenHost')}>
        <ListenHostSelect
          value={state.listenHost}
          onChange={(host) => patch({ listenHost: host })}
        />
      </FormField>
      <FormField
        id="portmap-listen-port"
        label={t('devices.portmap.form.listenPort')}
        error={invalidPort ? t('devices.portmap.form.portRange') : probeError}
      >
        <Input
          id="portmap-listen-port"
          data-testid="portmap-listen-port"
          inputMode="numeric"
          value={state.listenPort}
          onChange={(event) => patch({ listenPort: event.target.value })}
        />
      </FormField>
      <FormField label={t('devices.portmap.form.nameOptional')}>
        <Input
          id="portmap-name"
          data-testid="portmap-name"
          value={state.name}
          onChange={(event) => patch({ name: event.target.value })}
        />
      </FormField>
    </>
  );
}

function TargetFields({
  state,
  options,
  patch,
  targetIdle,
}: PortMapFieldGroupProps & { targetIdle: boolean }) {
  const { t } = useTranslation();
  const invalidPort = validatePortMapForm(state).targetPort !== undefined;
  return (
    <>
      <FormField label={t('devices.portmap.form.targetNode')}>
        <NodeSelect
          value={state.targetNodeId}
          options={options}
          onChange={(nodeId) => patch({ targetNodeId: nodeId })}
          testId="portmap-target-node"
          ariaLabel={t('devices.portmap.form.targetNode')}
        />
      </FormField>
      <FormField label={t('devices.portmap.form.targetHost')}>
        <Input
          id="portmap-target-host"
          data-testid="portmap-target-host"
          className="font-mono"
          value={state.targetHost}
          onChange={(event) => patch({ targetHost: event.target.value })}
        />
      </FormField>
      <FormField
        id="portmap-target-port"
        label={t('devices.portmap.form.targetPort')}
        hint={
          targetIdle ? (
            <span data-testid="portmap-target-probe">{t('devices.portmap.form.targetIdle')}</span>
          ) : null
        }
        error={invalidPort ? t('devices.portmap.form.portRange') : null}
      >
        <Input
          id="portmap-target-port"
          data-testid="portmap-target-port"
          inputMode="numeric"
          value={state.targetPort}
          onChange={(event) => patch({ targetPort: event.target.value })}
        />
      </FormField>
    </>
  );
}

export interface PortMapFormFieldsProps extends PortMapFieldGroupProps {
  submitting: boolean;
  block: SubmitBlock | null;
  /** 监听端口的探测结论：占用或保留时报在该字段下。 */
  probeBlock: ProbeBlock | null;
  /** 目标端口上没有服务在监听。 */
  targetIdle: boolean;
  onSubmit: () => void;
}

export function PortMapFormFields({
  submitting,
  block,
  probeBlock,
  targetIdle,
  onSubmit,
  ...group
}: PortMapFormFieldsProps) {
  const { t } = useTranslation();
  return (
    <div className="grid grid-cols-2 items-start gap-2 lg:grid-cols-4">
      <ListenFields {...group} probeBlock={probeBlock} />
      <TargetFields {...group} targetIdle={targetIdle} />
      {/* 让出标题那一行（文字 20px + 间距 8px），按钮与同行输入框对齐 */}
      <div className="pt-7">
        <Button
          className="w-full"
          data-testid="portmap-submit"
          title={block ? t(SUBMIT_BLOCK_KEYS[block]) : undefined}
          disabled={block !== null || submitting}
          onClick={onSubmit}
        >
          {submitting ? t('devices.portmap.form.submitting') : t('devices.portmap.form.submit')}
        </Button>
      </div>
    </div>
  );
}

/** 不属于单个字段的提示：监听全部地址的风险、创建失败的原因。 */
export function PortMapFormNotices({
  state,
  errorKey,
}: {
  state: PortMapFormState;
  errorKey: string | null;
}) {
  const { t } = useTranslation();
  return (
    <>
      {state.listenHost === LISTEN_HOST_ANY && (
        <Notice tone="warning" testId="portmap-any-warning">
          {t('devices.portmap.form.listenHostAnyWarning')}
        </Notice>
      )}
      {errorKey && <Notice tone="error">{t(errorKey)}</Notice>}
    </>
  );
}
