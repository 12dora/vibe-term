# 2.28.0

_2026-12-24_

## English

### New

- Upgrade a machine straight from its card on the Devices page, follow the progress there, or upgrade all of them with one button.
- VibeTerm on a Mac can now start when the machine starts, before anyone logs in. Turn it on with `vibeterm autostart boot`.

### Improvements

- The two-step verification code is now asked for in a dialog after you click Sign in. A wrong code can be corrected right there.
- If a machine cannot download an update itself, the update is now sent to it from the machine you are connected to.

### Fixes

- An upgrade now stops safely when the old version is still running, and your running service and data stay as they were.
- An upgrade that fails half way brings the previous version back up on its own.
- Changing your password no longer sends you to the sign-in page.
- A failed sign-in to another machine no longer signs you out of the current one.

---

## 中文

### 新增

- 可以直接在「设备」页的卡片上升级机器并查看进度，也可以一键升级全部。
- Mac 上的 VibeTerm 支持开机即启动，无需先登录桌面。执行 `vibeterm autostart boot` 开启。

### 改进

- 两步验证码改为点击「登录」后在弹框中输入，输错可当场重输。
- 机器自己下载不了更新时，改由当前连接的机器把更新发送过去。

### 修复

- 旧版本仍在运行时，升级会安全中止，正在运行的服务和数据保持原样。
- 升级中途失败时，会自动恢复并启动原来的版本。
- 修改密码后不再跳到登录页。
- 登录其他机器失败时，不再退出当前机器的登录。
