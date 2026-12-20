import { getLlmProviderById } from '../db/llm';
import { t } from '../i18n';
import type { FieldParseResult } from './config-field';

export function parseProviderIdField(raw: unknown): FieldParseResult<string | null> {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || !getLlmProviderById(raw)) {
    return { ok: false, error: t('apiError.llmProviderNotFound') };
  }
  return { ok: true, value: raw };
}
