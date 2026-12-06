export const PREDICTION_AUTO_ON_RTT_MS = 20;
export const PREDICTION_AUTO_OFF_RTT_MS = 12;

/** 自适应开关的滞回：≥20 ms 打开，<12 ms 关闭，中间保持；未测得 RTT 时保持 */
export function nextAutoActive(previous: boolean, rttMs: number | null): boolean {
  if (rttMs === null || !Number.isFinite(rttMs)) return previous;
  if (rttMs >= PREDICTION_AUTO_ON_RTT_MS) return true;
  if (rttMs < PREDICTION_AUTO_OFF_RTT_MS) return false;
  return previous;
}
