# wu-tools

自用小工具合集：自己写的、跑在自己服务器上的小工具，都放在这一个仓库里。每个工具一个文件夹，文件夹里有自己的 README，写清怎么跑、文件各是干什么的。

## 目录

- [工具列表](#工具列表)
- [仓库结构](#仓库结构)
- [收录约定](#收录约定)

## 工具列表

| 工具 | 干什么 | 入口 |
| --- | --- | --- |
| PDF 转 TXT / EPUB | 网页上传 PDF，转纯文本或带章节目录的 EPUB：文字层提取 + 扫描页 OCR、逐页缓存断点续转、下载即删 | [pdf-to-txt-epub/](./pdf-to-txt-epub/) · [说明文档](./pdf-to-txt-epub/README.md) |
| Parallel 查询台 | 把免费的 Parallel MCP 部署到 Cloudflare Workers 的联网查询台：联网搜索、读网页、搜图、概率判断，带访问密码校验 | [parallel-search/](./parallel-search/) · [说明文档](./parallel-search/README.md) |

## 仓库结构

```
wu-tools/
├── README.md               # 本文件：工具总览
├── LICENSE
├── pdf-to-txt-epub/        # PDF 转 TXT / EPUB 工具
│   ├── README.md           # 工具说明：快速开始、文件说明、接口、设计要点
│   ├── pdf.mjs             # 主服务（HTTP + 转换管线 + OCR）
│   ├── epub.mjs            # 零依赖 EPUB 构建器
│   └── package.json
└── parallel-search/        # Parallel 查询台（Cloudflare Workers）
    ├── README.md           # 说明：部署方式、接口文档、安全说明
    ├── worker.js           # Worker 主逻辑（MCP 握手、SSE 解析、密码校验）
    ├── ui.html             # 聊天界面源码（单文件）
    ├── ui-html.js          # 由 ui.html 生成的 JS 字符串模块，worker.js 引用它
    └── deploy-meta.json    # 部署元信息（主模块与兼容日期）
```

## 收录约定

- 一个工具一个文件夹，文件夹名用小写连字符；
- 每个工具都必须有自己的 README：快速开始、文件说明、已知限制，缺一不可；
- 仓库里不放任何密钥、令牌和个人数据，配置一律用占位符或环境变量；
- 能零依赖就零依赖；必须用的依赖在各自的 `package.json` 里写明。
