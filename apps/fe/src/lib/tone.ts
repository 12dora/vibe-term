// 状态色：badge / 灯 / 芯片 / 正文共用同一档位。
// 各表面的 Tailwind 保持原样（同档不同表面的 class 本来就不一样），调用方只换档不换色值。

export type Tone = 'ok' | 'warn' | 'muted' | 'blocked' | 'info';

export const TONE_CLASS = {
  badge: {
    ok: 'border-success/40 text-success',
    warn: 'border-warning/40 text-warning',
    muted: 'border-border text-muted-foreground',
  },
  dot: {
    ok: 'bg-success-fill',
    blocked: 'bg-destructive',
    muted: 'bg-muted-foreground/40',
  },
  chip: {
    blocked: 'border-destructive/40 text-destructive',
    warn: 'border-warning/40 text-warning',
  },
  text: {
    ok: 'text-success',
    warn: 'text-warning',
    muted: 'text-muted-foreground',
    blocked: 'text-destructive',
    info: 'text-muted-foreground',
  },
} as const;
