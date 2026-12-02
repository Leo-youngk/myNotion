# myNotion

个人用的 Notion 风格笔记 + AI 工作区，主打 iPhone PWA。

- 编辑器：BlockNote（`/` 命令、`@` 链接页面、拖拽、嵌套、提示块、子页面、表格、代码块、图片/文件上传）
- 编辑器内 AI：选中文字后点工具栏 **AI** 或 `Ctrl/⌘+J`；空行按 **空格** 或 `/AI` 让 AI 写作。流式预览，可替换 / 插入下方 / 重试 / 追加要求
- AI 对话：可读写页面的 Agent（检索、读取、创建、修改页面），回复可一键插入页面；宽屏下在页面右侧打开

## 本地开发

```bash
npm install --legacy-peer-deps
cp .env.example .env   # 至少填一个 AI 服务商，例如 OPENCODE_GO_API_KEY
npm run dev            # http://localhost:3000
npm test && npm run lint
```

数据保存在 `.data/workspace.json`（附件在 `.data/attachments/`）。

## 部署到 Cloudflare（iPhone PWA 用这个）

静态前端走 Workers Assets，API 跑在一个 Durable Object 里（SQLite 存储）。

```bash
export CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=...
npx wrangler secret put ACCESS_CODE          # 登录访问码（公网部署必须设置）
npx wrangler secret put OPENCODE_GO_API_KEY  # 或其他服务商密钥
npm run deploy
```

iPhone 上用 Safari 打开部署地址 → 输入访问码 → 分享 → 添加到主屏幕。
