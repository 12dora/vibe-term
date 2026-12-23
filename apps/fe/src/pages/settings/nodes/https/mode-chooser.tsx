// HTTPS 模式四选一。选中只切换下方表单，真正落库要按各表单里的保存。

import type { TlsMode } from '@vibeterm/api-client/local/tls-types';
import { Badge } from '@vibeterm/ui/badge';
import { RadioCard, RadioGroup } from '@vibeterm/ui/radio-group';
import { Cloud, Globe, ShieldCheck, ShieldOff } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

const MODES: { mode: TlsMode; icon: ReactNode }[] = [
  { mode: 'external', icon: <Globe /> },
  { mode: 'selfsigned', icon: <ShieldCheck /> },
  { mode: 'acme', icon: <Cloud /> },
  { mode: 'none', icon: <ShieldOff /> },
];

export function ModeChooser({
  selected,
  active,
  disabled,
  onSelect,
}: {
  /** 当前正在编辑的模式。 */
  selected: TlsMode;
  /** 后端当前生效的模式，用于标注「生效中」。 */
  active: TlsMode;
  disabled: boolean;
  onSelect: (mode: TlsMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <RadioGroup<TlsMode>
      className="gap-3 sm:grid-cols-2"
      value={selected}
      onValueChange={onSelect}
      disabled={disabled}
      aria-label={t('nodes.https.status.mode')}
      data-testid="https-mode-chooser"
    >
      {MODES.map(({ mode, icon }) => (
        <RadioCard
          key={mode}
          value={mode}
          data-testid={`https-mode-${mode}`}
          data-selected={selected === mode ? 'true' : 'false'}
          icon={icon}
          title={t(`nodes.https.mode.${mode}.title`)}
          badge={
            active === mode ? (
              <Badge variant="secondary">{t('nodes.https.modeActive')}</Badge>
            ) : undefined
          }
          description={t(`nodes.https.mode.${mode}.description`)}
        />
      ))}
    </RadioGroup>
  );
}
