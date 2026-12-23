// 单元测试接线键 DATABASE_URL：未设或继承到生产库路径时强制内存库，杜绝写入继承的生产库；
// 也避免每个测试进程都落到默认的 ./vibeterm.db、并行时互相锁库。显式给定的非生产测试路径则保留。

// 生产安装目录标记：`tmex` 是改名前的目录名，已有安装原地升级后仍在旧目录，必须继续识别。
const PROD_MARKERS = [
  'Application Support/vibeterm',
  'Application Support/tmex',
  '.local/share/vibeterm',
  '.local/share/tmex',
];

const db = process.env.DATABASE_URL;
if (!db || PROD_MARKERS.some((marker) => db.includes(marker))) {
  process.env.DATABASE_URL = ':memory:';
}

export {};
