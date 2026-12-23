// 站点访问 URL 的候选地址单选组：可编辑（点选写草稿）、只读、无候选三种形态。
// 无 DOM 测试环境：版式用 react-dom/server 静态渲染断言。`t` 的产出在这里一概
// 不断言——同进程里别的测试文件（如 `FilePage.test.tsx`）会用 `mock.module` 把 `useTranslation`
// 换成原样返回 key 的桩，单跑与合跑的文案因此并不一致；能稳的只有结构：testId、`data-kind`、
// `aria-checked` 与候选的 accessUrl（单选项的值在它旁边的隐藏 radio 上）。

import { describe, expect, test } from 'bun:test';
import type { ShareOriginCandidate } from '@vibeterm/shared/share';
import { renderToStaticMarkup } from 'react-dom/server';
import { SiteUrlField } from './general-fields';
import { UNLINKED_SITE_SETTINGS, createDefaultSiteSettingsDraft } from './site-settings-form';
import { SiteUrlCandidates, visibleSiteUrlCandidates } from './site-url-candidates';
import type { SiteSettingsForm } from './use-site-settings-form';

function candidate(overrides: Partial<ShareOriginCandidate> = {}): ShareOriginCandidate {
  return {
    url: 'https://relay.example',
    kind: 'relay',
    label: 'relay.example',
    accessUrl: 'https://relay.example/n/abc',
    ...overrides,
  };
}

const TUNNEL = candidate({
  url: 'https://vibeterm.example',
  kind: 'tunnel',
  label: 'vibeterm.example',
  accessUrl: 'https://vibeterm.example',
});

function form(
  linkage: Partial<SiteSettingsForm['linkage']>,
  siteUrl = 'https://local.example'
): SiteSettingsForm {
  return {
    draft: { ...createDefaultSiteSettingsDraft(siteUrl) },
    updateDraft: () => undefined,
    save: () => undefined,
    isSaving: false,
    linkage: { ...UNLINKED_SITE_SETTINGS, ...linkage },
    canRenameNode: false,
    renameDialog: null,
    canSave: false,
  };
}

/** 静态 HTML 里第 index 颗候选的某个属性值。 */
function attrAt(html: string, attr: string, index: number): string | null {
  const tag = html.match(/<div[^>]*role="radio"[^>]*>/g)?.[index];
  if (tag === undefined) return null;
  return new RegExp(` ${attr}="([^"]*)"`).exec(tag)?.[1] ?? null;
}

describe('候选项', () => {
  const single = (onSelect?: (accessUrl: string) => void) =>
    renderToStaticMarkup(
      <SiteUrlCandidates candidates={[candidate()]} currentValue="" onSelect={onSelect} />
    );

  test('单选值是完整访问地址；它只进 title 与 sr-only，可见文字仍是「种类 · host」', () => {
    const html = single(() => undefined);
    expect(html).toContain('value="https://relay.example/n/abc"');
    expect(html).toContain('title="https://relay.example/n/abc"');
    expect(html).toContain('class="sr-only">https://relay.example/n/abc<');
    expect(html).toContain('· relay.example</span><span class="sr-only">');
  });

  test('只读形态整组标 aria-readonly，不置灰', () => {
    expect(single()).toContain('aria-readonly="true"');
    expect(single()).not.toContain('data-disabled=""');
    expect(single(() => undefined)).not.toContain('aria-readonly');
  });
});

describe('SiteUrlCandidates', () => {
  test('与当前值相同的候选照样列出，并标为选中；末尾斜杠与 host 大小写不算差异', () => {
    const html = renderToStaticMarkup(
      <SiteUrlCandidates
        candidates={[candidate(), TUNNEL]}
        currentValue="https://VIBETERM.example/"
        onSelect={() => undefined}
      />
    );
    expect(html.split('data-testid="settings-site-url-candidate"').length - 1).toBe(2);
    expect(attrAt(html, 'aria-checked', 0)).toBe('false');
    expect(attrAt(html, 'aria-checked', 1)).toBe('true');
  });

  test('当前值是自己敲的地址：一个都不选中', () => {
    const html = renderToStaticMarkup(
      <SiteUrlCandidates
        candidates={[candidate(), TUNNEL]}
        currentValue="https://other.example"
        onSelect={() => undefined}
      />
    );
    expect(attrAt(html, 'aria-checked', 0)).toBe('false');
    expect(attrAt(html, 'aria-checked', 1)).toBe('false');
  });

  test('当前值为空：一个都不选中', () => {
    const html = renderToStaticMarkup(
      <SiteUrlCandidates candidates={[candidate()]} currentValue="" onSelect={() => undefined} />
    );
    expect(attrAt(html, 'aria-checked', 0)).toBe('false');
  });

  test('accessUrl 撞车的自建域名胶囊被丢掉，点选其它候选不增加', () => {
    const siteDup = candidate({
      url: 'https://relay.example/n/abc',
      kind: 'site',
      label: 'relay.example',
      accessUrl: 'https://relay.example/n/abc',
    });
    const relay = candidate();
    const origins = [siteDup, relay, TUNNEL];
    const kindsOf = () => visibleSiteUrlCandidates(origins).map((item) => item.kind);

    expect(kindsOf()).toEqual(['relay', 'tunnel']);

    let current = siteDup.accessUrl;
    current = relay.accessUrl;
    expect(kindsOf()).toEqual(['relay', 'tunnel']);
    expect(visibleSiteUrlCandidates(origins).filter((item) => item.kind === 'site')).toEqual([]);
    current = TUNNEL.accessUrl;
    expect(visibleSiteUrlCandidates(origins).map((item) => item.accessUrl)).toEqual([
      relay.accessUrl,
      TUNNEL.accessUrl,
    ]);
    expect(current).toBe(TUNNEL.accessUrl);
  });
});

describe('SiteUrlField', () => {
  test('可编辑且有候选：提示 + 单选组，全部候选都在', () => {
    const html = renderToStaticMarkup(
      <SiteUrlField
        form={form({ siteAccessOrigins: [candidate(), TUNNEL] }, 'https://relay.example/n/abc')}
      />
    );

    expect(html).not.toContain('data-testid="settings-site-url-readonly"');
    expect(html).toContain('data-testid="settings-site-url-hint"');
    expect(html).toContain('data-testid="settings-site-url-candidates"');
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain('data-kind="relay"');
    expect(html).toContain('data-kind="tunnel"');
    // 种类前缀由 `originKindLabel` 拼，前半截是 key 还是中文取决于同进程里谁先跑；host 一定在。
    expect(html).toContain('· relay.example');
    // 完整地址只进 title / sr-only，可见文字不铺开长 URL。
    expect(html).toContain('title="https://relay.example/n/abc"');
    expect(html).not.toContain('truncate">https://');
    // 输入框里已是这条候选，于是它被标为选中。
    expect(attrAt(html, 'aria-checked', 0)).toBe('true');
    expect(attrAt(html, 'aria-checked', 1)).toBe('false');
  });

  test('不可编辑：只读输入 + 生效地址被标选中，整组只读', () => {
    const html = renderToStaticMarkup(
      <SiteUrlField
        form={form({
          siteUrlEditable: false,
          effectiveSiteUrl: 'https://vibeterm.example',
          siteAccessOrigins: [TUNNEL, candidate()],
        })}
      />
    );

    expect(html).toContain('data-testid="settings-site-url-readonly"');
    expect(html).toContain('data-testid="settings-site-url-hint"');
    expect(html).toContain('data-testid="settings-site-url-candidates"');
    expect(html).toContain('aria-readonly="true"');
    // 生效地址也列出来，并且是选中的那颗。
    expect(html).toContain('data-kind="tunnel"');
    expect(html).toContain('data-kind="relay"');
    expect(attrAt(html, 'aria-checked', 0)).toBe('true');
    expect(attrAt(html, 'aria-checked', 1)).toBe('false');
  });

  test('没有候选：不出列表', () => {
    const html = renderToStaticMarkup(<SiteUrlField form={form({})} />);

    expect(html).toContain('data-testid="settings-site-url-hint"');
    expect(html).not.toContain('data-testid="settings-site-url-candidates"');
  });
});
