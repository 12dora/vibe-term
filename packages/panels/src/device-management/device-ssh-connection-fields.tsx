// SSH 连接字段：主机、端口、用户名。

import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { useTranslation } from 'react-i18next';
import { type DeviceFieldsProps, SectionHeading, deviceFieldId } from './device-field-primitives';
import { isValidSshPort } from './device-form';

function SshPortField({ mode, values, attempted, onChange }: DeviceFieldsProps) {
  const { t } = useTranslation();
  const portInputId = deviceFieldId(mode, 'port');

  return (
    <FormField label={t('device.port')} required>
      <Input
        id={portInputId}
        type="number"
        value={Number.isNaN(values.port) ? '' : values.port}
        onChange={(e) => {
          const raw = e.target.value;
          onChange({ port: raw === '' ? Number.NaN : Number.parseInt(raw, 10) });
        }}
        min={1}
        max={65535}
        aria-invalid={attempted && !isValidSshPort(values.port)}
      />
    </FormField>
  );
}

export function DeviceSshConnectionFields(props: DeviceFieldsProps) {
  const { mode, values, attempted, onChange } = props;
  const { t } = useTranslation();
  const hostInputId = deviceFieldId(mode, 'host');
  const usernameInputId = deviceFieldId(mode, 'username');

  return (
    <section className="space-y-2.5">
      <SectionHeading>{t('device.sectionConnection')}</SectionHeading>
      <div className="grid gap-3 sm:grid-cols-3">
        <FormField label={t('device.host')} required className="sm:col-span-2">
          <Input
            id={hostInputId}
            type="text"
            value={values.host}
            onChange={(e) => onChange({ host: e.target.value })}
            placeholder={t('device.hostPlaceholder')}
            aria-invalid={attempted && !values.host.trim()}
          />
        </FormField>

        <SshPortField {...props} />

        <FormField label={t('device.username')} required className="sm:col-span-2">
          <Input
            id={usernameInputId}
            type="text"
            value={values.username}
            onChange={(e) => onChange({ username: e.target.value })}
            placeholder={t('device.usernamePlaceholder')}
            aria-invalid={attempted && !values.username.trim()}
          />
        </FormField>
      </div>
    </section>
  );
}
