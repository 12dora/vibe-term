// 远程访问向导的两张单选卡：连接方式（隧道 / 直接连接）与隧道类型（临时 / 命名）。

import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Cloud, Server, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ConnectionPath, WizardMode } from './tunnel-model';

export function PathChooser({
  selected,
  locked,
  disabled,
  onSelect,
}: {
  selected: ConnectionPath | null;
  /** 已经建过隧道：要改走直接连接必须先「移除」，这里只展示当前路径。 */
  locked: boolean;
  disabled: boolean;
  onSelect: (path: ConnectionPath) => void;
}) {
  const { t } = useTranslation();
  return (
    <RadioGroup<ConnectionPath>
      className="grid gap-3 sm:grid-cols-2"
      value={selected}
      onValueChange={onSelect}
      disabled={disabled || locked}
      aria-label={t('settings.remoteAccess.steps.path.title')}
      data-testid="remote-access-path-chooser"
    >
      <RadioCard
        value="tunnel"
        icon={<Cloud />}
        title={t('settings.remoteAccess.path.tunnel.title')}
        description={t('settings.remoteAccess.path.tunnel.description')}
        data-testid="remote-access-path-tunnel"
      />
      <RadioCard
        value="direct"
        icon={<Server />}
        title={t('settings.remoteAccess.path.direct.title')}
        description={t('settings.remoteAccess.path.direct.description')}
        data-testid="remote-access-path-direct"
      />
    </RadioGroup>
  );
}

export function ModeChooser({
  selected,
  locked,
  disabled,
  onSelect,
}: {
  selected: WizardMode;
  /** 已经建过隧道：换类型必须先「移除」，这里只展示当前类型。 */
  locked: boolean;
  disabled: boolean;
  onSelect: (mode: WizardMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <RadioGroup<WizardMode>
      className="grid gap-3 sm:grid-cols-2"
      value={selected}
      onValueChange={onSelect}
      disabled={disabled || locked}
      aria-label={t('settings.remoteAccess.steps.mode.title')}
      data-testid="remote-access-mode-chooser"
    >
      <RadioCard
        value="quick"
        icon={<Zap />}
        title={t('settings.remoteAccess.mode.quick.title')}
        description={t('settings.remoteAccess.mode.quick.description')}
        data-testid="remote-access-mode-quick"
      />
      <RadioCard
        value="named"
        icon={<Cloud />}
        title={t('settings.remoteAccess.mode.named.title')}
        description={t('settings.remoteAccess.mode.named.description')}
        data-testid="remote-access-mode-named"
      />
    </RadioGroup>
  );
}
