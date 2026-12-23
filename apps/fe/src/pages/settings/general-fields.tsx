// 「通用」卡里的两个联动字段：站点名称与站点访问 URL。
// 与标签壳分开成文件，一是壳被 SettingsPage 的测试整模块替换（`mock.module`）后这两个字段就
// 没法单独渲染断言，二是这两个字段的联动逻辑本来就与卡片版式无关。

import { FormField } from '@vibeterm/ui/field';
import { Input } from '@vibeterm/ui/input';
import { useTranslation } from 'react-i18next';
import { SiteUrlCandidates } from './site-url-candidates';
import type { SiteSettingsForm } from './use-site-settings-form';

export interface SettingsFieldProps {
  form: SiteSettingsForm;
}

function FieldHint({ children, testId }: { children: string; testId: string }) {
  return (
    <span className="text-xs text-muted-foreground" data-testid={testId}>
      {children}
    </span>
  );
}

/**
 * 站点名称：mesh 下它就是本节点在多节点互联里的名字，保存时走 `rename-node` 记录。
 * 中继通道不通时改不了名，字段直接禁用。
 */
export function SiteNameField({ form }: SettingsFieldProps) {
  const { t } = useTranslation();
  const { draft, updateDraft, linkage, canRenameNode } = form;
  const locked = linkage.siteNameLinkedToNode && !canRenameNode;

  return (
    <FormField
      label={t('settings.siteName')}
      hint={
        linkage.siteNameLinkedToNode ? (
          <FieldHint testId="settings-site-name-hint">
            {t(locked ? 'settings.general.nameLinkedLocked' : 'settings.general.nameLinkedHint')}
          </FieldHint>
        ) : undefined
      }
    >
      <Input
        id="site-name-input"
        value={draft.siteName}
        disabled={locked}
        onChange={(event) => updateDraft({ siteName: event.target.value })}
        placeholder={t('settings.siteNamePlaceholder')}
      />
    </FormField>
  );
}

/**
 * 访问地址：后端标为不可编辑时只读展示，PATCH 里也不带这一项；
 * 可编辑时自行填写。两种情况都把本机实际可用的入口列在下方——可编辑时
 * 点一下即填进输入框（保存另走保存按钮），只读时只标出生效的那条。
 */
export function SiteUrlField({ form }: SettingsFieldProps) {
  const { t } = useTranslation();
  const { draft, updateDraft, linkage } = form;
  const effectiveUrl = linkage.effectiveSiteUrl ?? draft.siteUrl;

  const value = linkage.siteUrlEditable ? draft.siteUrl : effectiveUrl;

  return (
    <div className="space-y-2">
      <FormField
        label={t('settings.siteUrl')}
        hint={
          <FieldHint testId="settings-site-url-hint">
            {t(
              linkage.siteUrlEditable
                ? 'settings.general.urlHint'
                : 'settings.general.urlManagedHint'
            )}
          </FieldHint>
        }
      >
        {linkage.siteUrlEditable ? (
          <Input
            id="site-url-input"
            value={draft.siteUrl}
            onChange={(event) => updateDraft({ siteUrl: event.target.value })}
            placeholder={t('settings.siteUrlPlaceholder')}
          />
        ) : (
          <Input
            id="site-url-input"
            value={effectiveUrl}
            readOnly
            className="bg-muted/50 text-muted-foreground"
            data-testid="settings-site-url-readonly"
          />
        )}
      </FormField>
      <SiteUrlCandidates
        candidates={linkage.siteAccessOrigins}
        currentValue={value}
        onSelect={linkage.siteUrlEditable ? (siteUrl) => updateDraft({ siteUrl }) : undefined}
      />
    </div>
  );
}
