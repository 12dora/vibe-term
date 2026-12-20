// Watch 规则契约

export const WATCH_REGEX_TRIGGER_TYPES = ['match', 'unchanged'] as const;
export type WatchRegexTriggerType = (typeof WATCH_REGEX_TRIGGER_TYPES)[number];

export const WATCH_TRIGGER_TYPES = [...WATCH_REGEX_TRIGGER_TYPES, 'llm'] as const;
export type WatchTriggerType = (typeof WATCH_TRIGGER_TYPES)[number];

export const WATCH_NO_MATCH_BEHAVIORS = ['reset', 'ignore'] as const;
export type WatchNoMatchBehavior = (typeof WATCH_NO_MATCH_BEHAVIORS)[number];

export const WATCH_FIRE_MODES = ['once', 'repeat'] as const;
export type WatchFireMode = (typeof WATCH_FIRE_MODES)[number];

export function isWatchRegexTriggerType(value: unknown): value is WatchRegexTriggerType {
  return (WATCH_REGEX_TRIGGER_TYPES as readonly unknown[]).includes(value);
}

export function isWatchTriggerType(value: unknown): value is WatchTriggerType {
  return (WATCH_TRIGGER_TYPES as readonly unknown[]).includes(value);
}

export function isWatchNoMatchBehavior(value: unknown): value is WatchNoMatchBehavior {
  return (WATCH_NO_MATCH_BEHAVIORS as readonly unknown[]).includes(value);
}

export function isWatchFireMode(value: unknown): value is WatchFireMode {
  return (WATCH_FIRE_MODES as readonly unknown[]).includes(value);
}

export interface WatchRuleDto {
  id: string;
  name: string;
  deviceId: string;
  paneId: string;
  enabled: boolean;
  triggerType: WatchTriggerType;
  pattern: string | null;
  patternFlags: string;
  extractGroup: number;
  conditionPrompt: string | null;
  providerId: string | null;
  modelId: string | null;
  confirmWithLlm: boolean;
  summarizeWithLlm: boolean;
  intervalSeconds: number;
  unchangedMinutes: number | null;
  noMatchBehavior: WatchNoMatchBehavior;
  fireMode: WatchFireMode;
  cooldownSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface WatchRuleStateDto {
  ruleId: string;
  lastSampledAt: string | null;
  lastValue: string | null;
  lastValueChangedAt: string | null;
  triggeredSinceChange: boolean;
  lastTriggeredAt: string | null;
  consecutiveErrors: number;
  lastError: string | null;
  modelUnavailableNotified: boolean;
}

/** 内存 ring buffer 中的近期采样点（不持久化） */
export interface WatchRuleSampleDto {
  at: string;
  value: string | null;
  hit: boolean;
}

export interface ListWatchRulesResponse {
  rules: WatchRuleDto[];
}

export interface CreateWatchRuleRequest {
  name: string;
  deviceId: string;
  paneId: string;
  enabled?: boolean;
  triggerType: WatchTriggerType;
  pattern?: string | null;
  patternFlags?: string;
  extractGroup?: number;
  conditionPrompt?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  confirmWithLlm?: boolean;
  summarizeWithLlm?: boolean;
  intervalSeconds?: number;
  unchangedMinutes?: number | null;
  noMatchBehavior?: WatchNoMatchBehavior;
  fireMode?: WatchFireMode;
  cooldownSeconds?: number;
}

export interface UpdateWatchRuleRequest {
  name?: string;
  paneId?: string;
  enabled?: boolean;
  triggerType?: WatchTriggerType;
  pattern?: string | null;
  patternFlags?: string;
  extractGroup?: number;
  conditionPrompt?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  confirmWithLlm?: boolean;
  summarizeWithLlm?: boolean;
  intervalSeconds?: number;
  unchangedMinutes?: number | null;
  noMatchBehavior?: WatchNoMatchBehavior;
  fireMode?: WatchFireMode;
  cooldownSeconds?: number;
}

export interface WatchRuleResponse {
  rule: WatchRuleDto;
  state: WatchRuleStateDto | null;
}

export interface WatchRuleStateResponse {
  state: WatchRuleStateDto | null;
  samples: WatchRuleSampleDto[];
}

export interface AssistRegexRequest {
  description: string;
  deviceId?: string;
  paneId?: string;
  providerId?: string | null;
  modelId?: string | null;
}

export interface AssistRegexResponse {
  pattern: string;
  flags: string;
  extractGroup: number;
  explanation: string;
  /** 在屏幕样本上的试跑命中（无屏幕上下文时为空数组） */
  preview: string[];
}
