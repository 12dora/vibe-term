// standalone 实例的设置向导：两条互斥路径——加入已有中继、把本机变成中继。
//
// 两条路径都会写 env 并重启网关，因此向导只在 `role === 'standalone'` 下出现；
// 一旦成功，本页所在的 SPA 会在重启完成后整页跳到 `/login`（纯中继除外：那一档没有网页）。

import { type ApiClient, defaultApiClient } from '@vibeterm/api-client';
import type { LocalStatusResponse, SetupRelayRole } from '@vibeterm/api-client/local/types';
import { Reveal } from '@vibeterm/ui/motion';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Radio, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SetupIntent } from '../membership/intent';
import { BecomeRelayForm } from './become-relay-form';
import { JoinRelayForm } from './join-relay-form';
import { useSetupCommitted } from './setup-transition';

export type SetupPath = SetupIntent;

export interface SetupWizardProps {
  localStatus: LocalStatusResponse | null;
  client?: ApiClient;
  /** 预选路径；默认不选，先让用户读完两条路径的说明。 */
  initialPath?: SetupPath | null;
  /** 「本机作为中继」表单的预选角色（跨重启记号带来的）。 */
  initialRelayRole?: SetupRelayRole;
  origin?: string | null;
  hostname?: string | null;
  onRestarted?: () => void;
}

export function SetupWizard({
  localStatus,
  client = defaultApiClient,
  initialPath = null,
  initialRelayRole,
  origin,
  hostname,
  onRestarted,
}: SetupWizardProps) {
  const { t } = useTranslation();
  const [path, setPath] = useState<SetupPath | null>(initialPath);
  const committed = useSetupCommitted();

  if (!localStatus) {
    return (
      <p className="p-2 text-xs text-muted-foreground" data-testid="setup-wizard-loading">
        {t('common.loading')}
      </p>
    );
  }

  if (localStatus.role !== 'standalone') return null;

  return (
    <div className="space-y-4" data-testid="setup-wizard">
      <div className="space-y-3">
        <p className="text-xs text-muted-foreground">{t('nodes.setup.intro')}</p>
        <p className="text-xs text-muted-foreground">{t('nodes.setup.introDetail')}</p>
        <RadioGroup<SetupPath>
          className="gap-3 sm:grid-cols-2"
          value={path}
          onValueChange={setPath}
          disabled={committed}
          aria-label={t('nodes.setup.title')}
        >
          <RadioCard
            value="join-relay"
            data-testid="setup-path-join-relay"
            data-selected={path === 'join-relay' ? 'true' : 'false'}
            icon={<Waypoints />}
            title={t('nodes.setup.path.joinRelay.title')}
            description={t('nodes.setup.path.joinRelay.description')}
          />
          <RadioCard
            value="become-relay"
            data-testid="setup-path-become-relay"
            data-selected={path === 'become-relay' ? 'true' : 'false'}
            icon={<Radio />}
            title={t('nodes.setup.path.becomeRelay.title')}
            description={t('nodes.setup.path.becomeRelay.description')}
          />
        </RadioGroup>
      </div>

      {path && (
        <Reveal key={path}>
          {path === 'join-relay' ? (
            <JoinRelayForm
              localStatus={localStatus}
              client={client}
              hostname={hostname}
              {...(onRestarted ? { onRestarted } : {})}
            />
          ) : (
            <BecomeRelayForm
              key={initialRelayRole ?? 'relay,node'}
              localStatus={localStatus}
              client={client}
              origin={origin}
              {...(initialRelayRole ? { initialRole: initialRelayRole } : {})}
              {...(onRestarted ? { onRestarted } : {})}
            />
          )}
        </Reveal>
      )}
    </div>
  );
}
