import { Notice, type NoticeTone } from '@vibeterm/ui/notice';

export function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border bg-background p-4">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-sm font-semibold">{title}</h2>
        {description ? <p className="text-xs text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

const FEEDBACK_TONE = {
  error: 'error',
  ok: 'success',
  notice: 'info',
} as const satisfies Record<string, NoticeTone>;

/** 动作结果：把 `ok` / `notice` / `error` 对到提示条的调子与统一的 testid。 */
export function Feedback({ tone, text }: { tone: keyof typeof FEEDBACK_TONE; text: string }) {
  return (
    <Notice tone={FEEDBACK_TONE[tone]} testId={`security-${tone}`}>
      {text}
    </Notice>
  );
}
