# 2.23.2

_2026-12-18_

## English

### Bug Fixes

- Fixed the window memory badge staying high after the program in the window had exited. On Linux, the reading included file cache left behind by earlier builds, searches and git operations, which the system can reclaim at any time, so an idle window could show many gigabytes. The badge and the `MEM` column of `vibeterm sessions --memory` now show memory actually in use, and the warning colours follow the same figure. When the reclaimable cache is large, the badge tooltip lists it on a separate line.

---

## 中文

### 问题修复

- 修复窗口内程序已退出、窗口内存徽标仍显示高占用的问题。在 Linux 上，读数包含了此前构建、搜索、git 等操作留下的文件缓存，这部分内存系统随时可以回收，因此空闲窗口也可能显示数 GB。现在徽标和 `vibeterm sessions --memory` 的 `MEM` 列只显示实际占用的内存，警示颜色也按同一读数判断；可回收缓存较多时，徽标提示中另起一行列出。
