// WebSocket 消息与 payload 契约

import type { DeviceEventType, TmuxEventType, TmuxSession } from './tmux';

/** 会话或凭证失效的 WS 关闭码（节点会话、分享凭证、exec 通道共用）。 */
export const WS_CLOSE_LOGIN_REQUIRED = 4401;

export interface StateSnapshotPayload {
  deviceId: string;
  session: TmuxSession | null;
}

export interface EventTmuxPayload {
  deviceId: string;
  type: TmuxEventType;
  data: unknown;
}

export interface EventDevicePayload {
  deviceId: string;
  type: DeviceEventType;
  errorType?: string;
  message?: string;
  rawMessage?: string;
}
