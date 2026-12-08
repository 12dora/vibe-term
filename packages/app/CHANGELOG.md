# 2.23.0

_2026-12-08_

## English

### Changes

- Each browser tab now keeps its own pane. Switching panes on another tab, phone or the CLI no longer moves the page you are working in, and neither does a reconnect. Creating a window or splitting a pane still takes you to the new one.
- In full-screen apps that do not use the mouse (such as codex), the scroll wheel no longer turns into arrow keys, so it no longer cycles through input history. Use PageUp/PageDown (Fn+↑/↓ on a Mac) to scroll in these apps. Apps that do use the mouse, and the normal terminal scrollback, scroll as before.

### Bug Fixes

- Latency to remote nodes is steadier. Control messages between nodes no longer wait behind terminal output, so the latency badge stops jumping, connections switch routes far less often, and typed characters echo sooner.

---

## 中文

### 变更

- 每个浏览器标签页各自保持自己的面板：在其他标签页、手机或 CLI 中切换面板，或断线重连后，当前页面都不会被带走。新建窗口或拆分面板时仍会跳到新建的那个。
- 不使用鼠标的全屏程序（如 codex）中，滚轮不再被转换成方向键，也就不会再切换输入历史。在这类程序中请用 PageUp/PageDown（Mac 上为 Fn+↑/↓）翻页；使用鼠标的程序和普通终端历史仍可正常滚动。

### 问题修复

- 访问远程节点时延迟更稳定：节点间的控制消息不再排在终端输出之后，延迟标识不再忽高忽低，线路切换明显减少，输入回显更快。
