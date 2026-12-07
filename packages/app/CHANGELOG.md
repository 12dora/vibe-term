# 2.22.0

_2026-12-07_

## English

### Improvements

- **Stable connection paths between nodes**: each pair of nodes now chooses its path (direct, private link or relay) with one selector based on comparable round-trip measurements, and switches only when another path is clearly and consistently faster. This replaces several overlapping mechanisms that could make a link flap between paths every few minutes under congestion. Open terminal streams move to the new path without reconnecting.
- **Smoother typing and scrolling in the browser**:
  - Keystrokes are sent ahead of pending scroll input, and the remaining fixed delays on the input and output paths were removed.
  - Predictive echo now also works inside full-screen apps (vim, Claude Code, etc.) and turns on automatically from 20 ms latency. It can be switched off in Settings (**Predict in full-screen apps**).
  - The terminal renders with WebGL2 when available (falls back to Canvas 2D), and hidden panes buffer output instead of redrawing.
  - Scrollback loads in the background once after the first screen (up to 10,000 lines / 2 MB) instead of page by page while scrolling.

### Bug Fixes

- Urgent frames (keystrokes, control messages) no longer wait behind bulk data on relay and secure-websocket links.
- Mouse reporting modes stay correct after full-screen apps exit, including output received while a pane was hidden.
- Scrollback that finishes loading while a full-screen app is open is applied when you return to the shell, without losing newer output.

Both nodes of a pair need 2.22.0 for the new path selection.

---

## 中文

### 改进

- **节点间选路更稳定**：每对节点改由一个选路器在直连、专线和中转之间选择，各路径的往返时延按同一口径比较，只有另一条路径持续明显更快时才切换。原先几套机制互相冲突，拥塞时链路可能每隔几分钟来回切换；现在切换时已打开的终端流随之迁移，不会断开重连。
- **浏览器中打字和滚动更流畅**：
  - 键盘输入优先于待发送的滚轮输入；去掉输入和输出路径上残留的固定等待。
  - 预测回显支持全屏应用（vim、Claude Code 等），延迟达到 20 ms 自动开启，可在设置中关闭（**全屏应用内预测**）。
  - 支持 WebGL2 时用 WebGL2 渲染（否则回落到 Canvas 2D）；隐藏的面板只缓存输出，不重绘。
  - 滚动历史在首屏后于后台一次取完（最多 1 万行 / 2 MB），不再边滚动边分页加载。

### 问题修复

- 中转和 ws-secure 链路上，按键和控制帧不再排在大块数据之后。
- 全屏应用退出后鼠标上报模式保持正确，面板隐藏期间收到的输出也一样。
- 全屏应用打开期间加载完成的滚动历史，回到 shell 后再落地，不会丢失之后的新输出。

两端节点都升级到 2.22.0 才能使用新的选路。
