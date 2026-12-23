// 「全部 / 在线 / 离线」三档过滤：设备页与中继成员列表共用同一组取值与顺序。

export const ONLINE_FILTERS = ['all', 'online', 'offline'] as const;

export type OnlineFilter = (typeof ONLINE_FILTERS)[number];
