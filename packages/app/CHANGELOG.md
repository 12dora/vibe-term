# 2.21.1

_2026-12-01_

## English

### Bug Fixes

- **Lower latency between nodes that share a private tunnel**: when two nodes can reach each other both over the public internet and over a private network (such as a WireGuard link), the connection now picks the faster path by measured round-trip time. Previously a slower public direct connection could replace a fast private one, or the link could stay on a relay for hours during peak congestion.
- **Fewer pointless reconnect attempts**: after a direct connection is turned down for being slower, the next attempt now waits longer each time (up to 30 minutes) instead of retrying every minute.

Both nodes of a pair need 2.21.1 for the full effect.

---

## 中文

### 问题修复

- **有专线的节点之间延迟更低**：两个节点既能走公网、又能走专线（如 WireGuard）互通时，现在按实测往返时延选更快的路径。以前较慢的公网直连可能顶替更快的专线连接，晚高峰拥塞时还可能长时间停在中转上。
- **减少无效重连**：直连因更慢被放弃后，下次尝试的间隔逐次加长（最长 30 分钟），不再每分钟重试。

两端节点都升级到 2.21.1 才能完全生效。
