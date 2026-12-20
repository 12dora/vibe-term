// 顶栏「整理」「新建分组」「恢复默认布局」的命令与状态注册表。
//
// 与 `add-device-targets` 同一个理由：顶栏（PageActions）与页面主体（DevicesPage）挂在
// 两棵互不相连的子树里，没法用 context 把树的 ref / 数据层递上去。页面主体挂载时登记一组
// 回调，顶栏与主体用 useSyncExternalStore 共享命令与临时「整理」开关。

import { useSyncExternalStore } from 'react';

export interface DevicesPageCommands {
  newFolder: () => void;
  resetLayout: () => void;
  /** 任一布局变更在飞：顶栏的恢复默认布局按钮禁用 */
  layoutBusy: boolean;
}

let current: DevicesPageCommands | null = null;
const listeners = new Set<() => void>();

let organizing = false;

function publish(): void {
  for (const listener of listeners) listener();
}

/** 登记页面主体的命令，返回注销函数。 */
export function registerDevicesPageCommands(commands: DevicesPageCommands): () => void {
  current = commands;
  publish();
  return () => {
    if (current !== commands) return;
    current = null;
    publish();
  };
}

export function getDevicesPageCommands(): DevicesPageCommands | null {
  return current;
}

export function subscribeDevicesPageCommands(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

export function getDevicesOrganizing(): boolean {
  return organizing;
}

export function setDevicesOrganizing(next: boolean): void {
  if (organizing === next) return;
  organizing = next;
  publish();
}

export function toggleDevicesOrganizing(): void {
  setDevicesOrganizing(!organizing);
}

export function resetDevicesPageCommandsForTest(): void {
  current = null;
  listeners.clear();
  organizing = false;
}

export function useDevicesPageCommands(): DevicesPageCommands | null {
  return useSyncExternalStore(
    subscribeDevicesPageCommands,
    getDevicesPageCommands,
    getDevicesPageCommands
  );
}

export function useDevicesOrganizing(): boolean {
  return useSyncExternalStore(
    subscribeDevicesPageCommands,
    getDevicesOrganizing,
    getDevicesOrganizing
  );
}
