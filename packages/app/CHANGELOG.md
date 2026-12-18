# 2.23.3

_2026-12-18_

## English

### Bug Fixes

- Fixed terminals in the home-screen app (PWA) never connecting to other nodes and ending with a connection timeout. When the app had not signed in to a node itself but a browser tab on the same device had, it kept reconnecting without signing in. It now signs in to that node automatically, and the terminal connects.
- Fixed the "Sign in to this node" button disappearing right after it appeared. When the automatic sign-in needs your input (for example a passkey), the button now stays until you sign in on that page.

---

## 中文

### 问题修复

- 修复主屏幕应用（PWA）中其他节点的终端始终连不上、最后提示连接超时的问题。应用本身尚未登录某个节点、而同一设备上的浏览器标签页已登录时，应用会反复重连却不重新登录。现在会自动登录该节点，终端随即连上。
- 修复「登录此节点」按钮出现后又立即消失的问题。自动登录需要你操作（例如通行密钥）时，按钮会一直保留，直到你在该页面完成登录。
