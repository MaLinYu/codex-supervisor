
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const stateDir = process.env.CODEX_BRIDGE_STATE_DIR || path.join(os.homedir(), ".gemini", "cache", "codex-supervisor");

export async function panelRequest(route, ticket, body) {
  if (typeof ticket !== "string" || !ticket) throw new Error("请先授权监管面板。");
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json"), "utf8"));
  } catch {
    throw new Error("监管 Bridge 未启动，请在当前对话打开面板。");
  }
  if (!Number.isInteger(state.port) || state.port < 1 || state.port > 65535) throw new Error("Bridge 端口无效。");
  const response = await fetch("http://127.0.0.1:" + state.port + "/panel/" + route, {
    method: "POST",
    headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Bridge 请求失败。");
  if (route === "scope" && !Array.isArray(result?.threadIds)) throw new Error("面板授权响应无效。");
  return result;
}
