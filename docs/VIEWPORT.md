# 视口、安全区、键盘、导航与输入框定位规范

这份规范规定每个问题由谁负责。规则 V1–V4、N1 和键盘隐藏标签栏的规则由 `src/lib/layoutRules.test.ts` 在 `npm test` 中自动检查，违反时测试失败并指出文件和行号。真机上的触摸、键盘动画和帧率仍需按 `docs/iphone-acceptance.md` 在 iPhone 上验收。

## 视口与键盘：唯一来源是 `src/lib/viewport.ts`

| 量 | 写入者 | 读取方式 |
|---|---|---|
| `--safe-top / --safe-bottom / --safe-left / --safe-right` | `index.css` 根变量 + `viewport.ts` 冷启动兜底（`--safe-*-fallback`） | CSS 变量 |
| `--app-height`（整屏高度，与键盘无关） | `index.css` 默认值、`viewport.ts`（独立 PWA 锁定高度） | CSS 变量 |
| `--viewport-height` / `--viewport-offset-top`（可见区域，键盘弹出时变小） | `viewport.ts` | CSS 变量 |
| `data-keyboard-open`（`<html>` 上的属性） | `viewport.ts` | CSS 选择器；JS 用 `useKeyboardOpen()`，只在叶子组件里用 |
| 可见视口几何 | `viewport.ts` 的 `readVisualViewport()` / `subscribeVisualViewport()` | 只通过这两个函数 |

- **V1** 组件不直接写 `env(safe-area-inset-*)`，用 `--safe-*`。（旧问题：底部标签栏直接读 `env()`，iOS 独立 PWA 冷启动时它是 0，几百毫秒后标签栏跳高。`--safe-bottom` 带冷启动兜底。）
- **V2** 组件不用 `vh / dvh / svh / lvh` 定高度。静态布局（登录页、页面封面）用 `--app-height`，可能停在键盘上方的弹层和预览用 `--viewport-height`。（旧问题：编辑器内 AI 预览、YouTube 列表、项目弹层按大视口算高度，键盘弹出后底部被遮住。）
- **V3** 只有 `viewport.ts` 读 `visualViewport` 和 `innerHeight`。测试和测试用的 DOM 替身（`*TestDom.ts`）除外。
- 键盘弹出时 `#root` 缩到可见区域，`window` 的滚动始终复位为 0（防止 iOS 把页面推到灵动岛后面）。这也撤销了 WebKit 自己把输入框滚进视野的动作，所以 `viewport.ts` 随后调用 `revealFocusedField()`：把焦点输入框（或 contenteditable 里的光标）所在的最近可滚动容器滚到可见位置。已经可见的输入框不动。

## 底部边缘

- 手机主界面最底下是标签栏，由它加 `--safe-bottom`。
- 键盘弹出时，标签栏由 CSS（`:root[data-keyboard-open] .claude-tabbar { display: none }`）在同一次样式计算里隐藏，不经过 React。（旧问题：App 在键盘打开时卸载标签栏，每次开关键盘整个外壳都重新渲染、重排两次。）

## 浮层

- **V4** 组件里的 `fixed` 定位必须带 `data-layout-fixed="原因"`，说明它为什么要脱离 `#root` 的画框（全屏预览、抽屉、模态背景、点击关闭层等）。其余弹层留在画框里，随键盘缩小后的画框移动。

## 导航

- **N1** 只有 `App.tsx` 调用 `history.pushState / replaceState / back / go`。
- 对话页打开过一次后常驻：切到笔记、项目等标签时只隐藏（`.claude-stage-pane` + `inert`），不卸载，所以正在输出的回答、阅读位置和草稿都保留。隐藏只用 `visibility` / `opacity`，不用 `transform`（会改变子元素的定位参照）。（旧问题：切换标签卸载对话面板，回来后重新加载、回到底部。）

## 输入框

- 对话输入框在单行和多行布局之间切换时，始终是同一个 `<textarea>` 元素。（旧问题：输入超过 36 个字后换成另一个 textarea，iPhone 键盘被收起，中文输入法的组字被打断。）
- 「引用此页问 AI」把页面加到当前屏幕上的对话里（`pageReference`），之后加载到的对话副本和草稿不会把它覆盖掉。（旧问题：已经打开对话时，这个操作只改了下一次新对话的范围，页面被静默丢弃。）
