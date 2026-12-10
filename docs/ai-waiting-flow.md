# AI 等待状态流（实现说明）

依据《myNotion AI 等待状态流 设计与实现规范 v1.0》。只改 AI 对话的等待与执行反馈，不改其他界面。

## 事件路径

```
orchestrator ──SSE──▶ api.subscribeRunEvents ──▶ AiChatPanel ──▶ AssistantMessage ──▶ AiThinkingActivity
  progress            (seq 去重、断线续传)       liveTools / receipts             (trace 区)
  tool_start{toolCallId, detail}
  tool_result{receipt.opId}
  thinking / delta / snapshot
```

- `tool_start.toolCallId` 等于该调用回执的 `opId`（`runId:round:callId`；预取为 `runId:pre-web-*`、`runId:auto-youtube:*`）。客户端用 `src/lib/aiFlow.ts` 的 `trackToolStart` / `trackToolResult` 按 id 增删运行中的调用，重复或乱序事件不会多出节点。
- `buildFlowSteps` 把回执和运行中的调用合成时间轴：连续的同一工具合成一步（并行读取 3 个网页是一步、3 个站点标签）；键按位置（`step-N`），步骤只追加，所以“进行中 → 完成”不重新挂载、不重播入场动画。
- 早期只知道工具名（参数还在流式传输）时显示一个进行中的步骤，没有虚构的详情。
- 没有工具事件的回复（普通对话、深度思考）没有时间轴；供应商不提供可公开的思考摘要，所以“深度思考”只显示真实阶段和耗时。

## 视觉与动效

| 元素 | 实现 |
| --- | --- |
| 等待标志 | 当前助手的 AI 头像（`AgentAvatarBadge`，九款原有头像，图形与颜色不变）。运行中使用头像原有的 thinking / writing 动作，外层 6000 ms 分段轻微倾斜（±4°）；完成或失败后静止。流程内隐藏头像在其他位置使用的蓝色光环。 |
| 三点呼吸 | 3.5 px，#C67D60，1900 ms，间隔 150 ms，最多上移 2.5 px，固定 17 px 宽 |
| 时间轴 | 1 px 线，7 px 节点；当前节点呼吸，完成节点降为次级色，失败节点用文字“未完成”标明 |
| 新事件 / 旧状态 | 240 ms 上移 6 px 进入；180 ms 淡出 |
| 面板 | CSS Grid 0fr ↔ 1fr，展开 260 ms、收起 200 ms；面板常驻，收起时 `inert` |
| 文字 / 时间 | 13 px / 11 px，计时 `tabular-nums`，固定最小宽度 |
| 颜色 | #C67D60 / #282725 / #928D85 / #E5E1DB，深色主题有对应变量 |

`prefers-reduced-motion: reduce` 时关闭全部非必要动画。

## 交互规则

- 有真实工具事件时时间轴自动展开；首段正文到达后收拢为一行；完成后显示“已完成 · N 秒”，可再展开。用户手动展开或收起后，以用户选择为准，直到切换对话。
- 运行中只显示最近 5 步，更早的折叠为一行；用户展开或任务结束后显示全部。
- 计时器是独立组件，每秒只更新自己的文字；阶段标签只在 8 s、30 s 两个时刻重新计算（长等待提示）。
- 失败显示“未完成 · N 秒”，停止显示“已停止 · N 秒”，动画停止；重试 / 继续沿用消息底部原有按钮。
- 重连只在连接真的中断时出现（“正在恢复连接”），已收到的内容保留。
- 列表中的后台运行标记（对话列表、首页）改用同样的三点呼吸。

## 验证

- 单元测试：`src/lib/aiFlow.test.ts`（按 id 去重、并行调用、稳定键、失败与恢复、标签上限）。
- 组件测试：`src/lib/interactions.test.ts`（自动展开与收拢、用户选择保留、DOM 不重新挂载、头像为会话助手且不重挂载、失败 / 停止、计时器独立更新、无“0s”闪现）。
- 服务端：`server/web/nativeSearch.test.ts` 断言 `tool_start.toolCallId` 等于回执 `opId`。
- 性能：同一回放下计时器每秒的渲染从约 1.0–2.1 ms 降到约 0.46–0.73 ms（只渲染计时文字）；事件渲染因为多了时间轴，从约 1.0–1.8 ms 增加到约 1.9–3.6 ms（happy-dom + React 开发版，仅作相对比较）。真实浏览器（无头 Edge，390×844）两次真实联网任务，新旧版本帧间隔 p99 均为 16.8 ms，超过 34 ms 的帧均为 0。
- 未验证：真实 iPhone（Safari / PWA）的动效手感、键盘与安全区表现。
