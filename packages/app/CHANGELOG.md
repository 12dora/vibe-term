# 2.23.1

_2026-12-18_

## English

### Bug Fixes

- Fixed remote nodes showing "Failed to load devices" in the installed web app (PWA) while the same site worked in the browser. This happened when the app had a node's sign-in but not the matching security key, for example after adding the site to the iPhone Home Screen or after the system cleared site data. The app now signs in to that node again automatically, and the device list loads.

---

## 中文

### 问题修复

- 修复安装为应用（PWA）后，远程节点提示「加载设备列表失败」、而浏览器中正常的问题。应用持有节点的登录状态、却缺少对应的安全密钥时会出现该问题，例如在 iPhone 上添加到主屏幕后，或系统清理了网站数据后。现在应用会自动重新登录该节点，设备列表可正常加载。
