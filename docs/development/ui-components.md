# 界面组件约定

本文说明界面控件从哪里来、尺寸与层级怎么定、哪些写法会被门禁拦下；面向改动 `apps/fe`、`packages/panels`、`packages/terminal-ui` 的开发者。

## 技术栈

控件统一由 `packages/ui`（`@vibeterm/ui/<组件>`）提供：行为来自 [Base UI](https://base-ui.com)，外观用 Tailwind 与 `packages/theme` 的 token。业务代码不直接引用 `@base-ui/react`，也不再手写原生控件、浮层定位和外部点击监听。

需要的控件不存在时，先在 `packages/ui` 用 Base UI 对应的原语补一个，再在业务代码里使用。终端画布、文件列表的框选与拖拽、设备树的整行按钮不属于控件，仍由各自模块实现。

## 选用

| 场景 | 组件 |
| --- | --- |
| 几个互斥选项，需要说明文字 | `RadioGroup` + `RadioCard` |
| 几个互斥的短选项 | `RadioGroup` + `RadioPill` |
| 切换视图或模式，恒有一项选中 | `SegmentedControl` |
| 切换内容面板 | `Tabs` |
| 标题、控件、说明、错误 | `FormField` |
| 提示条 | `Notice` |
| 带内容的浮层 | `Popover` |
| 图标按钮的名称 | `IconTooltip` |
| 需要在触屏上点开的说明 | `InfoTip` |
| 确认操作 | `ConfirmDialog` |

## 尺寸

- 表单控件与主要按钮用默认尺寸：桌面 32 px，触屏 40 px。
- 工具栏与表格行内用 `sm` / `icon-sm`（28 px）、`xs` / `icon-xs`（24 px），触屏上绘制尺寸不变，可点范围自动放大。
- 调用处不写 `h-8`、`h-9`、`h-10` 等固定高度，用 `size` 选择。

## 弹窗

- `DialogContent` 与 `AlertDialogContent` 自带高度上限和内部滚动，调用处不再设置。
- 请求进行中给 `Dialog` / `Sheet` 传 `busy`（`ConfirmDialog` 用 `confirmPending`），期间 Esc、点击遮罩和关闭按钮都不生效。
- 页脚先「取消」（`outline`），后主操作（`default`，破坏性操作用 `destructive`）。

## 颜色与层级

- 状态色用 `success`、`warning`、`destructive`、`muted` 系列 token，不直接写 Tailwind 色板。
- 层级只有两档：`z-floating`（浮动状态、拖拽残影）与 `z-overlay`（弹窗、菜单、浮层）。弹层之间的先后由打开顺序决定。

## 方向样式

Base UI 输出 `data-orientation="horizontal|vertical"`。`apps/fe/src/index.css` 定义了 `data-horizontal` / `data-vertical` 变体，可直接写 `data-horizontal:` 与 `group-data-horizontal/<名称>:`。

## 门禁

`bun run lint` 会执行 `scripts/ci/ui-primitives.ts`，拦下业务代码里的原生 `<button>`、`<select>`、`<textarea>`、单选 / 多选 / 滑块输入、`createPortal`、写死的控件高度与数字层级。列表整行按钮和拖拽手柄登记在该脚本的 `ROW_BUTTON_FILES`。
