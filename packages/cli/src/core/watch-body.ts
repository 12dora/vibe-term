// Watch 规则创建 / 编辑请求体。

import { WATCH_FIRE_MODES, WATCH_NO_MATCH_BEHAVIORS, WATCH_TRIGGER_TYPES } from '@vibeterm/shared';
import type { FlagValues } from './args';
import { flagBool, flagNumber, flagString } from './args';
import { mergeBody, parseOnOff, resolveJsonBody } from './cmd';
import { UsageError } from './errors';

function setString(
  body: Record<string, unknown>,
  flags: FlagValues,
  flag: string,
  key: string
): void {
  const value = flagString(flags, flag);
  if (value) body[key] = value;
}

function setNumber(
  body: Record<string, unknown>,
  flags: FlagValues,
  flag: string,
  key: string
): void {
  const value = flagNumber(flags, flag);
  if (value !== undefined) body[key] = value;
}

function enumFlag<T extends string>(
  flags: FlagValues,
  flag: string,
  allowed: readonly T[]
): T | undefined {
  const value = flagString(flags, flag);
  if (!value) return undefined;
  if (!allowed.includes(value as T)) {
    throw new UsageError(`--${flag} must be ${allowed.join('|')}`);
  }
  return value as T;
}

function applyWatchFlags(flags: FlagValues): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  setString(body, flags, 'name', 'name');
  setString(body, flags, 'device', 'deviceId');
  setString(body, flags, 'pane', 'paneId');
  const trigger = enumFlag(flags, 'trigger-type', WATCH_TRIGGER_TYPES);
  if (trigger) body.triggerType = trigger;
  setString(body, flags, 'pattern', 'pattern');
  setString(body, flags, 'flags', 'patternFlags');
  if (flagBool(flags, 'enabled')) body.enabled = true;
  if (flagBool(flags, 'disabled')) body.enabled = false;
  setNumber(body, flags, 'interval', 'intervalSeconds');
  setNumber(body, flags, 'cooldown', 'cooldownSeconds');
  const fireMode = enumFlag(flags, 'fire-mode', WATCH_FIRE_MODES);
  if (fireMode) body.fireMode = fireMode;
  setNumber(body, flags, 'unchanged-minutes', 'unchangedMinutes');
  const noMatch = enumFlag(flags, 'no-match', WATCH_NO_MATCH_BEHAVIORS);
  if (noMatch) body.noMatchBehavior = noMatch;
  setString(body, flags, 'prompt', 'conditionPrompt');
  setNumber(body, flags, 'extract-group', 'extractGroup');
  setOnOff(body, flags, 'confirm-with-llm', 'confirmWithLlm');
  setOnOff(body, flags, 'summarize-with-llm', 'summarizeWithLlm');
  const providerId = flagString(flags, 'provider-id');
  if (providerId !== undefined) body.providerId = providerId || null;
  const modelId = flagString(flags, 'model-id');
  if (modelId !== undefined) body.modelId = modelId.trim() || null;
  // 与 GUI applyProviderId(null) 一致：清空提供商时旧模型一起清，避免留下「默认提供商 + 别家模型」
  if (body.providerId === null && modelId === undefined) body.modelId = null;
  return body;
}

function setOnOff(
  body: Record<string, unknown>,
  flags: FlagValues,
  flag: string,
  key: string
): void {
  const value = flagString(flags, flag);
  if (value !== undefined) body[key] = parseOnOff(value);
}

function requireWatchFields(
  merged: Record<string, unknown>,
  required: { name?: boolean; device?: boolean; pane?: boolean; trigger?: boolean }
): void {
  if (required.name && typeof merged.name !== 'string') throw new UsageError('missing --name');
  if (required.device && typeof merged.deviceId !== 'string')
    throw new UsageError('missing --device');
  if (required.pane && typeof merged.paneId !== 'string') throw new UsageError('missing --pane');
  if (required.trigger && typeof merged.triggerType !== 'string') {
    throw new UsageError(`missing --trigger-type ${WATCH_TRIGGER_TYPES.join('|')}`);
  }
}

export async function watchRuleBody(
  flags: FlagValues,
  required: { name?: boolean; device?: boolean; pane?: boolean; trigger?: boolean }
): Promise<Record<string, unknown>> {
  const extra = await resolveJsonBody(flagString(flags, 'body'));
  const merged = mergeBody(applyWatchFlags(flags), extra);
  requireWatchFields(merged, required);
  return merged;
}

export { parseOnOff };
