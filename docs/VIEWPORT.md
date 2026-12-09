# 视口、安全区、键盘、导航与输入框定位规范

这份规范规定每个问题由谁负责。规则 V1–V6、N1–N4 由 `src/lib/layoutRules.test.ts` 在 `npm test` 中自动检查，违反时测试失败并指出文件和行号。真机上的触摸、键盘动画和帧率仍需在 iPhone 上验收。

## 视口与键盘：唯一来源是 `src/lib/viewport.ts`

| 量 | 写入者 | 读取方式 |
|---|---|---|
| `--safe-top / --safe-bottom / --safe-left / --safe-right` | `index.css` 根变量 + `viewport.ts` 冷启动兜底 | CSS 变量 |
| `--app-height`（整屏高度，键盘无关） | `index.html` 内联脚本、`viewport.ts` | CSS 变量 |
| `--viewport-height`（可见高度，键盘弹出时变小） | `viewport.ts` | CSS 变量 |
| `data-keyboard-open` | `viewport.ts` | CSS 选择器；JS 用 `useKeyboardOpen()`，只在叶子组件里用 |
| 可见视口几何 | `viewport.ts` 的 `readVisualViewport()` / `subscribeVisualViewport()` | 仅这两个函数 |

- **V1** 组件不直接写 `env(safe-area-inset-*)`，用 `--safe-*`。（旧问题：底部标签栏直接读 `env()`，冷启动时为 0，几百毫秒后跳高。）
- **V2** 组件不用 `vh / dvh / svh / lvh` 定高度。整屏比例用 `--app-height`，需要避开键盘的用 `--viewport-height`。（旧问题：编辑器内 AI 预览、YouTube 列表按大视口算高度，键盘弹出后被遮住。）
- **V3** 只有 `viewport.ts` 读 `visualViewport` 和 `innerHeight`。
- 键盘弹出时，`viewport.ts` 缩小 `#root`，然后调用 `revealFocusedField()`，把焦点输入框（或 contenteditable 的光标）滚进可见区域。滚动的是最近的可滚动容器，不是 `window`，`window` 始终保持在 0。

## 底部边缘：每个屏幕只有一个元素负责安全区

- 手机主界面最底下是标签栏，由它加 `--safe-bottom`。标签栏上方的内容（对话输入框、笔记和项目的 `+` 按钮、对话列表输入条）使用 `--chrome-safe-bottom`：在标签栏上方为 0，没有标签栏时（iPad、横屏、页面层）等于真实安全区。
- 键盘弹出时，标签栏由 CSS（`:root[data-keyboard-open] .claude-tabbar`）在同一次样式计算里隐藏，不经过 React 重新渲染。（旧问题：标签栏由 React 卸载再挂载，每次开关键盘都重排两次。）
- 叠在输入框上方的提示（toast）位置 = 标签栏高度 + 输入框高度，由 `ResizeObserver` 写入 `--tabbar-h` 和 `--chat-dock-h`。（旧问题：toast 按旧版 48pt 底栏定位，盖住了输入框。）

## 浮层

- **V4** 底部弹层、菜单、对话框挂到 `#root` 内，用 `absolute` 定位，随键盘缩小后的画框移动。确需 `fixed` 的元素要带 `data-layout-fixed="原因"`。（旧问题：项目的指令、文件弹层是 `fixed`，又处在会做 transform 的主舞台里：被舞台裁切，还停在键盘下面。）
- 弹层的最大高度用父容器百分比（如 `max-h-[92%]`），不用视口单位。

## 导航：唯一的历史记录写入者是 `App.tsx`

- **N1** 只有 `App.tsx` 调用 `history.pushState / replaceState / back / go`。
- **N2** 基础层（depth 0）的 URL 由 `src/lib/routes.ts` 的 `basePathFor()` 根据已提交的状态计算，只由 App 里一个 layout effect 写入。回调里不再各自写 URL。（旧问题：回调用尚未提交的旧状态拼 URL，刷新后回到上一个对话或标签。）
- **N3** 所有主视图都能从 URL 恢复：`/`、`/chat/:id`、`/chats`、`/projects`、`/project/:id`、`/notes`。浮层（页面、搜索、设置）是压在其上的 history 记录。
- **N4** App 自己发起的 `back()/go()` 记在 `pendingTraversals` 里，在 popstate 到达时结算。连续两次返回、或返回途中又切换视图，不会因为 `history.state` 尚未更新而写错记录。
- 主视图（对话、对话列表、项目、笔记）首次打开后保持挂载，切走时只隐藏（`inert` + `visibility: hidden`）。切换标签不会中断正在流式输出的回答，也不丢滚动位置和输入框内容。
- 发给对话面板的一次性指令（列表里直接发送、快捷规则、引用此页）是带 ID 的命令，面板处理后回执清除，发送时用 `cmd-<id>` 作为请求 ID。重复投递也只会被服务端识别为同一个请求。（旧问题：指令存在 App 状态里不清除，每次面板重新挂载都再发一次，产生重复的付费调用。）

## 输入框

- 对话输入框在单行和多行布局之间切换时，始终是同一个 `<textarea>` 元素。（旧问题：输入超过 36 个字后换成另一个 textarea，iPhone 键盘被收起，中文输入法的组字被打断。）
- 新对话的草稿按所属位置分开存储：`chat-draft:new:<项目ID 或 global>`、`chat-draft:thread:<对话ID>`。切换对话、页面隐藏或卸载时立即保存。发送被服务端接受后，无论此时用户在哪个页面，都会删除那份草稿。
