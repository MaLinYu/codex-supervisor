import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { gunzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { panelRequest } from "./bridge-client.mjs";
import { buildPanelState } from "./panel/main.mjs";

const directory = path.dirname(fileURLToPath(import.meta.url));
const resource = { uri: "ui://codex-supervisor/thread.html", name: "Codex Supervisor", mimeType: "text/html;profile=mcp-app" };
const textField = { type: "string" };
const tools = [
  {
    name: "open_thread", description: "用 codex-ctl panel 返回的 ticket 打开已授权的监管会话。",
    inputSchema: { type: "object", properties: { ticket: textField }, additionalProperties: false },
    _meta: { ui: { resourceUri: resource.uri }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: resource.name }] } },
  },
  {
    name: "read_panel", description: "读取已授权的监管会话。",
    inputSchema: { type: "object", properties: { ticket: textField, threadId: textField, etag: textField }, required: ["ticket"], additionalProperties: false },
    _meta: { ui: { visibility: ["app"] } },
  },
];

function html() {
  const read = file => fs.readFileSync(path.join(directory, file), "utf8");
  const sdk = gunzipSync(fs.readFileSync(path.join(directory, "vendor/ext-apps-2.0.4.js.gz"))).toString("utf8");
  const scripts = [sdk, read("panel/app.js"), read("panel/view.js"), read("transport.js")].join("\n");
  return read("panel/index.html")
    .replace("<!-- STYLES -->", () => read("panel/styles.css"))
    .replace("<!-- SCRIPTS -->", () => scripts.replace(/<\/script/gi, "<\\/script"));
}

function textResult(text) {
  return { content: [{ type: "text", text }] };
}

export async function handle(method, params = {}) {
  if (method === "initialize") {
    const versions = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
    return {
      protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions.at(-1),
      capabilities: { tools: {}, resources: {} }, serverInfo: { name: "codex-supervisor-panel", version: "1.0.0" },
    };
  }
  if (method === "ping") return {};
  if (method === "tools/list") return { tools };
  if (method === "resources/list") return { resources: [resource] };
  if (method === "resources/templates/list") return { resourceTemplates: [] };
  if (method === "resources/read" && params.uri === resource.uri) return { contents: [{ ...resource, text: html() }] };
  if (method === "tools/call") {
    const tool = tools.find(item => item.name === params.name);
    if (tool) {
      const args = params.arguments ?? {};
      try {
        if (typeof args !== "object" || Array.isArray(args) || Object.entries(args).some(([key, value]) =>
          !Object.hasOwn(tool.inputSchema.properties, key) || typeof value !== "string")) throw new Error("面板请求参数无效。");
        if (tool.name === "open_thread") {
          if (args.ticket === undefined) return textResult("在当前对话运行 codex-ctl panel 以授权监管会话。");
          await panelRequest("scope", args.ticket, {});
          return textResult("已打开授权的监管会话。");
        }
        const scope = await panelRequest("scope", args.ticket, {});
        const state = await buildPanelState({ threadId: args.threadId ?? scope.threadId, etag: args.etag }, {
          rootIds: scope.threadIds,
          liveStatusOverride: scope.liveStatus,
        });
        return { content: [], structuredContent: state };
      } catch (error) {
        return { ...textResult(error.message), isError: true };
      }
    }
  }
  throw Object.assign(new Error("未找到此 MCP 方法或资源。"), { code: -32601 });
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", async line => {
    let request;
    try {
      request = JSON.parse(line);
      if (request.id === undefined) return;
      const result = await handle(request.method, request.params);
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }));
    } catch (error) {
      const code = request ? error.code ?? -32603 : -32700;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: request?.id ?? null, error: { code: Number.isInteger(code) ? code : -32603, message: error.message } }));
    }
  });
}
