// Parallel 查询台 — Cloudflare Worker
// GET  /            返回 UI 页面
// POST /api/search  {objective, search_queries}   -> web_search
// POST /api/fetch   {urls, objective?}            -> web_fetch
// POST /api/img     {objective, search_queries}   -> image_search
// 所有 /api/* 需要请求头 X-Access-Password 与 Worker 机密 ACCESS_PASSWORD 一致。
// 后端直连免费的 Parallel MCP（mcp.parallel.ai），免 Key；每次请求新建 MCP 会话。

import UI_HTML from "./ui-html.js";

const MCP_ENDPOINT = "https://mcp.parallel.ai/mcp";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// 一次完整的 MCP 会话：initialize -> notifications/initialized -> tools/call
async function callParallelTool(name, args) {
  let sessionId = null;
  let nextId = 1;

  async function rpc(method, params) {
    const isNotif = method.startsWith("notifications/");
    const body = { jsonrpc: "2.0", method };
    if (!isNotif) body.id = nextId++;
    if (params !== undefined) body.params = params;
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    };
    if (sessionId) headers["Mcp-Session-Id"] = sessionId;
    const res = await fetch(MCP_ENDPOINT, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const sid = res.headers.get("mcp-session-id");
    if (sid) sessionId = sid;
    if (isNotif) return null;
    const text = await res.text();
    for (const line of text.split("\n")) {
      if (!line.startsWith("data:")) continue;
      const msg = JSON.parse(line.slice(5).trim());
      if (msg.id !== body.id) continue;
      if (msg.error) throw new Error("Parallel 报错: " + JSON.stringify(msg.error));
      return msg.result;
    }
    const msg = JSON.parse(text);
    if (msg.error) throw new Error("Parallel 报错: " + JSON.stringify(msg.error));
    return msg.result;
  }

  await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "parallel-ui", version: "0.1.0" },
  });
  await rpc("notifications/initialized");
  const result = await rpc("tools/call", { name, arguments: args });
  const texts = (result.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text);
  if (result.isError) throw new Error(texts.join("\n") || name + " 调用失败");
  const joined = texts.join("\n");
  try {
    return JSON.parse(joined);
  } catch {
    return { raw: joined };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(UI_HTML, {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "POST") return json({ error: "只支持 POST" }, 405);
      if (env.ACCESS_PASSWORD) {
        const pw = request.headers.get("x-access-password") || "";
        if (pw !== env.ACCESS_PASSWORD) return json({ error: "密码不正确" }, 401);
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "请求体不是 JSON" }, 400);
      }
      try {
        if (url.pathname === "/api/search") {
          const objective = String(body.objective || "").trim();
          const queries =
            Array.isArray(body.search_queries) && body.search_queries.length
              ? body.search_queries
              : [objective];
          if (!objective) return json({ error: "缺少问题" }, 400);
          return json(await callParallelTool("web_search", { objective, search_queries: queries }));
        }
        if (url.pathname === "/api/fetch") {
          const urls = Array.isArray(body.urls) ? body.urls.filter(Boolean) : [];
          if (!urls.length) return json({ error: "缺少网址" }, 400);
          const args = { urls };
          if (body.objective) args.objective = String(body.objective);
          return json(await callParallelTool("web_fetch", args));
        }
        if (url.pathname === "/api/img") {
          const objective = String(body.objective || "").trim();
          if (!objective) return json({ error: "缺少关键词" }, 400);
          const queries =
            Array.isArray(body.search_queries) && body.search_queries.length
              ? body.search_queries
              : [objective];
          return json(await callParallelTool("image_search", { objective, search_queries: queries }));
        }
        if (url.pathname === "/api/decide") {
          const statement = String(body.statement || "").trim();
          if (!statement) return json({ error: "缺少判断题" }, 400);
          return json(
            await callParallelTool("web_decisions", {
              state: { topic: statement },
              questions: {
                answer: { type: "noul", instructions: statement },
              },
            })
          );
        }
        return json({ error: "未知接口" }, 404);
      } catch (e) {
        return json({ error: String(e && e.message ? e.message : e) }, 502);
      }
    }

    return new Response("Not Found", { status: 404 });
  },
};
