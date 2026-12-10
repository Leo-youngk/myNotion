# myNotion

个人用的 Notion 风格笔记 + AI 工作区，主打 iPhone PWA。

- 编辑器：BlockNote（`/` 命令、`@` 链接页面、拖拽、嵌套、提示块、子页面、表格、代码块、图片/文件上传）
- 编辑器内 AI：选中文字后点 **AI 改写**（电脑上点工具栏 **AI** 或 `Ctrl/⌘+J`）；空行按 **空格** 或 `/AI` 让 AI 写作。流式预览，可替换 / 插入下方 / 重试 / 追加要求
- AI 对话：可读写页面的 AI 助手（检索、读取、创建、修改页面），回复可一键插入页面；宽屏下在页面右侧打开

## 第一次使用

1. 打开网址。如果部署时设了访问码，先输入访问码（这台设备会记住一年）。
2. 点左上角的头像打开 **设置 › AI 服务**，选一个服务（比如 DeepSeek），粘贴 API Key，点 **保存并测试**。看到“已连接”就好了。
3. 回到主页，打开 **👋 开始使用** 这一页，跟着清单试一遍：
   - 点右下角 ✎ 新建页面
   - 在空行输入 `/` 插入标题、列表、待办
   - 在空行按空格，让 AI 帮你写
   - 选中文字，点 **AI 改写**
   - 点底部 **万事问 AI**，搜索、总结、整理你的笔记
4. 在 iPhone 上：Safari 打开网址 → 分享 → **添加到主屏幕**，之后就像 App 一样全屏使用。

更多手势（左边缘右滑返回、左右滑切换主页和对话、长按页面收藏 / 移动 / 删除）在 **设置 › 使用技巧** 里。

## 本地开发

```bash
npm install --legacy-peer-deps
cp .env.example .env   # 按需填写，见下面的说明
npm run dev            # http://localhost:3000
npm test && npm run lint
```

数据保存在 `.data/workspace.sqlite`（附件在 `.data/attachments/`）。旧版本的 `.data/workspace.json` 会在首次启动时自动导入并原样保留。

### 在界面里保存 API Key

在“设置 › AI 服务”里填的 Key 会加密后存在服务器上，加密用的密钥来自：

- `MYNOTION_CONFIG_KEY`（推荐，随便一串足够长的随机字符）；没设时
- `ACCESS_CODE`（访问码）

两个都没设时，界面会提示“服务器还不能保存 Key”。本机自用、不想设访问码的话，在 `.env` 里加一行 `MYNOTION_CONFIG_KEY=...` 再重启即可。注意：之后更换这个密钥（或在没设它时更换访问码），已保存的 Key 会失效，需要重新填写。

也可以直接在 `.env` 里写服务商的 Key（例如 `DEEPSEEK_API_KEY`），这类服务在设置里显示为“由服务器环境变量提供”，不能在界面里移除。

## 部署到 Cloudflare（iPhone PWA 用这个）

静态前端走 Workers Assets，API 跑在一个 Durable Object 里（SQLite 存储）。

文件解析通过内部服务绑定调用 `mynotion-parser`，不开放公共网址，不持有工作区或模型密钥。`npm run deploy` 会先发布解析服务再发布主服务。已有 SQLite 表、Durable Object 名称和数据保持兼容，无需清空或迁移历史数据。

后端使用按实体增量持久化、按需加载大字段、检索索引和有版本失效的内存缓存；AI 草稿仍只保存在浏览器本地。接口返回结构和 SSE 事件保持兼容。普通接口提供 `Server-Timing`，AI 阶段耗时写入 `ai_latency` 日志，不记录提示词、附件正文或密钥。

```bash
npm test && npm run lint
npm run benchmark:backend  # 本地模拟 1000 页 / 10000 块，不访问线上数据
npm run smoke:workers     # 本地 Workers + SQLite + 内部解析服务 + 模拟模型，不消耗模型额度
```

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
npx wrangler secret put ACCESS_CODE          # 登录访问码（公网部署必须设置）
npx wrangler secret put MYNOTION_CONFIG_KEY  # 推荐：加密界面里保存的 API Key
npx wrangler secret put DEEPSEEK_API_KEY     # 可选：也可以之后在设置里填
npm run deploy
```

iPhone 上用 Safari 打开部署地址 → 输入访问码 → 分享 → 添加到主屏幕。
