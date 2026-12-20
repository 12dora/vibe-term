import type { UpgradeState } from '../contracts/system';

export function isUpgradeBusyState(state: string): state is Exclude<UpgradeState, 'idle'> {
  return state === 'downloading' || state === 'executing';
}
