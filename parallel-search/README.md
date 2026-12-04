# parallel-search

> 把免费的 Parallel MCP 部署到 Cloudflare Workers，配一个 ChatGPT 式的聊天界面，打开网页就能用的个人联网查询台。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../LICENSE)
![Platform](https://img.shields.io/badge/Platform-Cloudflare%20Workers-orange)
![Protocol](https://img.shields.io/badge/Protocol-MCP%20%2F%20JSON--RPC%202.0-blue)

无需注册 Parallel、无需 API Key。数据来自 Parallel Web Systems 对外提供的免费 MCP 服务（`https://mcp.parallel.ai/mcp`），本项目在它前面套了一层自己的 Cloudflare Worker：服务端完成 MCP 会话握手与 SSE 解析，并提供访问密码校验；前端是一个单文件聊天界面，支持联网搜索、读网页、搜图、概率判断四种查询类型。

配套教程：[《用 Cloudflare Workers 免费部署 Parallel 查询台：联网搜索、读网页、搜图与概率判断》](https://wu-blog.wushaolongx.workers.dev/#/post/cloudflare-workers-parallel-mwqkxo7ufh4op3bs)

## 目录

- [功能特性](#功能特性)
- [架构与原理](#架构与原理)
- [快速开始](#快速开始)
  - [前置条件](#前置条件)
  - [方式一：Cloudflare 控制台部署](#方式一cloudflare-控制台部署)
  - [方式二：Wrangler 命令行部署](#方式二wrangler-命令行部署)
  - [设置访问密码（必做）](#设置访问密码必做)
  - [验证部署](#验证部署)
- [使用说明](#使用说明)
- [API 接口文档](#api-接口文档)
- [项目结构](#项目结构)
- [前端说明](#前端说明)
- [安全说明](#安全说明)
- [常见问题](#常见问题)
- [已知限制](#已知限制)
- [License](#license)

## 功能特性

| 查询类型 | 对应 Parallel 工具 | 输入 | 输出 |
|---|---|---|---|
| 联网搜索 | `web_search` | 一个问题 | 带标题、链接、摘要出处的编号结果列表 |
| 读网页 | `web_fetch` | 一行一个网址（支持 PDF，单次最多 20 个） | 每个页面的正文摘录 |
| 搜图 | `image_search` | 关键词 | 图片墙，点击跳转来源页 |
| 概率判断 | `web_decisions`（`noul` 类型） | 一句判断题 | 百分比概率 + 引用来源列表 |

- **零成本**：Cloudflare Workers 免费额度足够个人使用；Parallel 免 Key 调用只限流、不计费。
- **免维护**：无服务器、无数据库、无状态。每个请求新建一次 MCP 会话，用完即弃。
- **有门禁**：所有接口都校验访问密码（Worker 机密），避免链接外泄后被蹭用、刷爆限流连累自己。
- **全设备可用**：部署完是一个网址，手机、电脑打开都能用，密码只在本机浏览器输一次。

## 架构与原理

```
浏览器（ui.html）
   │  POST /api/search | /api/fetch | /api/img | /api/decide
   │  Header: X-Access-Password
   ▼
Cloudflare Worker（worker.js）
   │  1. 校验密码（与机密 ACCESS_PASSWORD 比对）
   │  2. 与 Parallel MCP 建立会话并调用工具
   ▼
Parallel MCP（https://mcp.parallel.ai/mcp）
      web_search / web_fetch / image_search / web_decisions
```

为什么不让浏览器直连 MCP、非要中间套一层 Worker？

1. **握手流程收敛到服务端**。MCP 的 Streamable HTTP 传输是 JSON-RPC 2.0，一次完整调用包含三步：先 `initialize` 握手，拿到响应头里的 `Mcp-Session-Id`；再发 `notifications/initialized` 通知；之后才能 `tools/call`，且后续请求都要带上会话 ID。响应体是 SSE 流（`data:` 开头的逐行 JSON），需要逐行解析并按 `id` 对号。这些细节放在 Worker 里实现一次，前端就只剩下普通的 `fetch`。
2. **密码不进前端逻辑之外的地方**。前端只负责把用户输入的密码放进请求头，校验在服务端完成；密码本身是 Worker 机密，不出现在任何代码和仓库文件里。
3. **规避跨域与环境差异**。虽然该 MCP 接口目前允许跨域直连，但服务端转发不受浏览器 CORS 策略变化影响，行为更稳定。

概率判断的实现：`web_decisions` 的问题由 `state`（描述判断对象）和 `questions`（问题字典）组成。本项目固定构造一个 `type: "noul"` 的问题，表示“求这句话为真的概率”，服务端返回 0–1 的小数（字段名 `noul`）与引用列表，前端换算成百分比展示。

## 快速开始

### 前置条件

- 一个 Cloudflare 账号（免费即可），并已开通 workers.dev 子域（打开一次 Workers & Pages 页面即自动生成，地址形如 `你的子域.workers.dev`）。

### 方式一：Cloudflare 控制台部署

1. 进入 Cloudflare 控制台 → Workers & Pages → 创建 Worker，名字随意，例如 `parallel-search`。
2. 将本仓库的 `worker.js` 与 `ui-html.js` 两个文件内容放进 Worker（在线编辑器粘贴保存），部署。
3. 按下文设置 `ACCESS_PASSWORD` 机密。
4. 访问 `https://parallel-search.你的子域.workers.dev` 使用。

### 方式二：Wrangler 命令行部署

```bash
git clone https://github.com/wutongbins/parallel-search.git
cd parallel-search
npx wrangler deploy worker.js --name parallel-search --compatibility-date 2025-06-01
npx wrangler secret put ACCESS_PASSWORD   # 按提示输入你自己生成的随机密码
```

> `worker.js` 以 ES Module 方式 `import` 了同目录的 `ui-html.js`，Wrangler 会自动打包，无需额外配置。

也可以用 Cloudflare API 以多模块形式上传，元数据示例见仓库里的 `deploy-meta.json`。

### 设置访问密码（必做）

控制台路径：该 Worker → 设置 → 变量和机密 → 添加 → 类型选“机密”，名称 `ACCESS_PASSWORD`，值填一个**自己生成的随机字符串**（建议 16 位以上，用密码管理器生成）。

这一步不能省：页面地址本身是公开可达的，没有密码谁拿到链接都能调用接口；免 Key 的限流按出口计算，被他人刷爆后你自己也会被限流。

### 验证部署

不带密码调用搜索接口，应返回“密码不正确”，说明机密已生效：

```bash
curl -X POST https://parallel-search.你的子域.workers.dev/api/search \
  -H "Content-Type: application/json" \
  -d '{"objective":"测试"}'
# 期望返回：{"error":"密码不正确"}
```

带上密码则应返回真实搜索结果：

```bash
curl -X POST https://parallel-search.你的子域.workers.dev/api/search \
  -H "Content-Type: application/json" \
  -H "X-Access-Password: 你的密码" \
  -d '{"objective":"Cloudflare Workers 是什么","search_queries":["Cloudflare Workers 介绍"]}'
```

## 使用说明

1. 打开页面，先在顶部输入访问密码并保存（密码保存在浏览器 localStorage，同一浏览器下次免输）。
2. 在底部输入框输入内容，在输入框下方选择查询类型（联网搜索 / 读网页 / 搜图 / 概率判断），点“发送”或按 Enter（Shift+Enter 换行）。
3. 对话按时间顺序向下滚动：右侧蓝气泡是你提交的内容（带类型标签），左侧白卡片是结果。

各类型的输入格式：

- **联网搜索**：直接输入问题，一句即可。
- **读网页**：一行一个完整网址（含 `https://`），支持 PDF 链接，单次最多 20 个。
- **搜图**：输入关键词。
- **概率判断**：输入一句可判断真假的陈述或问句，例如“苹果会在 2027 年推出折叠屏 iPhone 吗”。结果是基于实时检索证据估算的概率，仅供参考。

## API 接口文档

所有接口均为 `POST`，请求与响应都是 JSON。除页面根路径外，所有 `/api/*` 接口都必须携带请求头：

```
X-Access-Password: <你的访问密码>
```

密码缺失或错误返回 `401 {"error":"密码不正确"}`。

### POST /api/search — 联网搜索

请求体：

```json
{ "objective": "Node.js 24 当前最新版本是多少", "search_queries": ["Node.js 24 最新版本"] }
```

`objective` 必填；`search_queries` 可省略，省略时以 `objective` 作为唯一查询词。响应为 Parallel `web_search` 的原始结果 JSON，主要字段：`search_id`、`results[]`（每项含 `url`、`title`、`publish_date`、`excerpts[]`）。

### POST /api/fetch — 读网页

请求体：

```json
{ "urls": ["https://example.com/a", "https://example.com/b.pdf"], "objective": "可选，描述关注点" }
```

`urls` 必填，单次最多 20 个。响应含 `extract_id` 与 `results[]`，每项为对应页面的正文摘录。

### POST /api/img — 搜图

请求体：

```json
{ "objective": "深圳夜景", "search_queries": ["深圳夜景"] }
```

响应 `results[]` 每项含 `image_url`（图片直链）、`source_page_url`（来源页）、`title`、`width`、`height`。

### POST /api/decide — 概率判断

请求体：

```json
{ "statement": "苹果会在 2027 年推出折叠屏 iPhone 吗" }
```

响应示例（节选）：

```json
{
  "mode": "fast",
  "answers": { "answer": { "type": "noul", "noul": 0.42 } },
  "citations": [ { "url": "https://…", "title": "…", "excerpts": [] } ]
}
```

`answers.answer.noul` 即该判断为真的概率（0–1）。

### 错误响应

| 状态码 | 含义 |
|---|---|
| 400 | 请求体不合法或缺少必填字段 |
| 401 | 访问密码缺失或不正确 |
| 404 | 接口不存在 |
| 405 | 方法不允许（接口只支持 POST） |
| 502 | 调用 Parallel MCP 失败（限流、网络或上游错误），`error` 字段含原因 |

## 项目结构

```
parallel-search/
├── worker.js          # Worker 后端：页面返回、密码校验、MCP 会话与工具调用、SSE 解析
├── ui.html            # 前端页面源码（单文件，内联 CSS/JS）
├── ui-html.js         # 由 ui.html 生成的 JS 字符串模块，worker.js 直接 import
├── deploy-meta.json   # Cloudflare API 多模块上传时的元数据示例（无绑定）
└── README.md
```

> 本文件夹是原独立仓库 parallel-search 合并进工具集 wu-tools 后的版本，内容与原仓库一致；许可证用仓库根目录的 [LICENSE](../LICENSE)（MIT）。

## 前端说明

- 纯原生 HTML/CSS/JS，无框架、无构建步骤，单文件即可运行。
- 对话流渲染：搜索与读网页渲染为编号结果列表；搜图渲染为图片网格（图片直链 + 跳来源页）；概率判断把概率以大号百分比展示，下方列引用来源，原始 JSON 放在可展开区域便于排查。
- 修改界面：编辑 `ui.html` 后，必须重新生成 `ui-html.js` 再部署：

```bash
python3 -c "import json; html=open('ui.html',encoding='utf-8').read(); open('ui-html.js','w',encoding='utf-8').write('export default '+json.dumps(html, ensure_ascii=False))"
```

## 安全说明

- 访问密码是 Worker 机密（Secret），只存在于 Cloudflare 的机密存储中，**不要**把它写进代码、仓库或前端文件。
- 页面根路径（UI 本身）公开可达是设计如此：没有密码调不动任何接口，页面代码本身不含敏感信息。
- 不要把“部署地址 + 密码”一起外传。只传地址没有危害，只传密码没有用处，两者齐了等于把查询台送人。
- 更换密码：直接在控制台把 `ACCESS_PASSWORD` 机密改成新值即可立即生效，各浏览器里保存的旧密码会随之失效（表现为接口返回 401，重新输入新密码保存即可）。

## 常见问题

**打开页面能看，但一发送就报“密码不正确”？**
顶部密码框里保存的密码与 Worker 机密 `ACCESS_PASSWORD` 不一致，或机密还没设置。检查控制台该 Worker 的机密配置，并确认浏览器里保存的是同一个值。

**查询偶尔失败或变慢？**
免 Key 调用有速率限制，短时间密集查询会被上游限流，稍等再试即可；这不会产生任何费用。

**为什么没有深度研究（web_research）？**
该工具在免 Key 模式下不可用，需要 Parallel 账号登录或付费 API Key。本项目面向免 Key 场景，未做接入；如需接入，可在 Worker 的请求中改为携带自己的 Parallel API Key。

**概率判断的结果准吗？**
它基于实时检索到的网络证据估算，适合给“会不会发生”类问题一个有出处的参考值，不是事实来源，重要决策请自行核实引用原文。

**能不能去掉密码、完全公开？**
把 Worker 机密 `ACCESS_PASSWORD` 删除即可（代码中未设置机密时跳过校验）。但公开后任何人都能消耗免 Key 限流额度，不建议。

## 已知限制

- 免 Key 限流规则与免费范围由 Parallel 决定，可能随时间调整。
- 每次请求都新建 MCP 会话（含一次握手往返），延迟比长连接略高，个人使用无感。
- 读网页的摘录长度由上游决定，超长页面不会返回全文。

## License

[MIT](../LICENSE)
