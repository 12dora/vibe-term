export type PredictiveEchoMode = 'auto' | 'on' | 'off';

const PREDICTIVE_ECHO_MODES: readonly PredictiveEchoMode[] = ['auto', 'on', 'off'];

export function normalizePredictiveEchoMode(value: unknown): PredictiveEchoMode {
  return PREDICTIVE_ECHO_MODES.includes(value as PredictiveEchoMode)
    ? (value as PredictiveEchoMode)
    : 'auto';
}
