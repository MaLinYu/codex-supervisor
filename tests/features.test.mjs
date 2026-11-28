import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createPanelAccess } from "../skills/codex-supervisor/scripts/panel-access.mjs";
import { readUsage } from "../lib/usage.mjs";
import { createUpdateChecker, pluginVersion, repositoryUrl } from "../lib/update.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-panel-test-"));
const stateDir = path.join(temp, "state");
const configDir = path.join(temp, "config");
const settingsFile = path.join(configDir, "codex-supervisor", "settings.json");
const rpcLog = path.join(temp, "rpc.jsonl");
process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
process.env.CODEX_HOME = path.join(temp, "codex");
process.env.AGY_CONFIG_DIR = configDir;
const nativeFetch = globalThis.fetch;
let latestTag = "v1.5.9";
globalThis.fetch = (url, options) => String(url).startsWith("https://api.github.com/") ?
  Promise.resolve(Response.json([{ tag_name: latestTag }])) : nativeFetch(url, options);
const { handle } = await import("../mcp/server.mjs");
const tool = (name, args = {}) => handle("tools/call", { name, arguments: args });
async function result(name, args) {
  const output = await tool(name, args);
  assert.equal(output.isError, undefined, output.content[0]?.text);
  return output.structuredContent;
}
const rpcCalls = method => fs.readFileSync(rpcLog, "utf8").trim().split("\n").map(line => JSON.parse(line))
  .filter(call => call.method === method).map(call => call.params);
after(() => {
  globalThis.fetch = nativeFetch;
  fs.rmSync(temp, { recursive: true, force: true });
});

test("panel ticket is limited to one owner and its anchor generation", () => {
  const owners = new Map([
    ["thread-a", { ownerConversationId: "a", ownerGen: 1 }],
    ["thread-b", { ownerConversationId: "b", ownerGen: 2 }],
  ]);
  let now = 100;
  const access = createPanelAccess(owners, () => now);
  const ticket = access.issue("a", "thread-a");
  assert.deepEqual(access.scope(ticket).threadIds, ["thread-a"]);
  assert.throws(() => access.issue("b", "thread-a"), { statusCode: 403 });
  assert.throws(() => access.scope(ticket, "thread-b"), { statusCode: 403 });
  owners.set("thread-a", { ownerConversationId: "a", ownerGen: 3 });
  assert.throws(() => access.scope(ticket), { statusCode: 403 });
  const fresh = access.issue("a", "thread-a");
  now += 8 * 60 * 60 * 1000;
  assert.throws(() => access.scope(fresh), { statusCode: 403 });
});

test("MCP advertises one panel and an anonymous open does not disclose a thread", async () => {
  const { tools } = await handle("tools/list");
  assert.equal(tools.filter(item => item._meta?.["com.google.antigravity/ui"]).length, 1);
  assert.equal((await tool("open_thread")).structuredContent, undefined);
  for (const args of [{ conversationId: "a" }, { threadId: "thread-a" }, { callId: "123" }]) {
    assert.equal((await tool("open_thread", args)).isError, true);
  }
  assert.equal((await tool("read_panel")).isError, true);
  const { contents } = await handle("resources/read", { uri: "ui://codex-supervisor/thread.html" });
  assert.match(contents[0].text, /COLLAPSE_TRIGGER_PX = COLLAPSE_MAX_PX \+ 56/);
  assert.match(contents[0].text, /app\.connect\(/);
  assert.equal(fs.existsSync(path.join(root, "sidecars")), false);
});

test("an old response cannot render after a view reset", async () => {
  const elements = new Map();
  const document = {
    hidden: false, addEventListener() {},
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, {});
      return elements.get(id);
    },
  };
  const seen = [], pending = [];
  const context = vm.createContext({
    document, window: { addEventListener() {} }, AbortController,
    chatRenderer: () => state => seen.push(state.activeThreadId),
    panelControls: () => ({ update() {}, loadModels() {}, reset() {} }),
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/view.js"), "utf8"), context);
  const panel = context.startPanel((_, args, signal) => new Promise(resolve => pending.push({ args, signal, resolve })));
  panel.reset("old");
  document.getElementById("usage-periods").textContent = "Old usage";
  panel.reset("new");
  assert.equal(document.getElementById("usage-periods").textContent, "");
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].args.threadId, undefined);
  assert.equal(pending[1].args.etag, undefined);
  pending[0].resolve({ activeThreadId: "old-thread", home: {} });
  pending[1].resolve({ activeThreadId: "new-thread", home: {} });
  await new Promise(setImmediate);
  assert.ok(!seen.includes("old-thread"));
  assert.equal(seen.at(-1), "new-thread");
});

test("changing host conversation discards a pending panel grant", async () => {
  let app;
  const resets = [];
  const context = vm.createContext({
    document: { documentElement: { dataset: {} } }, matchMedia: () => ({ matches: false }),
    startPanel: () => ({ reset: ticket => resets.push(ticket) }),
    SupervisorSDK: { App: class {
      constructor() { app = this; }
      connect() { return Promise.resolve(); }
      getHostContext() { return { conversationId: "a" }; }
    } },
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/transport.js"), "utf8"), context);
  await Promise.resolve();
  app.ontoolinput({ arguments: { ticket: "a-ticket" } });
  app.onhostcontextchanged({ theme: "dark" });
  assert.equal(resets.at(-1), "a-ticket");
  app.onhostcontextchanged({ conversationId: "b" });
  assert.equal(resets.at(-1), undefined);
});

test("clearing the panel also removes previous home data from hidden elements", () => {
  const elements = new Map();
  const element = () => ({
    textContent: "", children: [], classList: { remove() {} },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.textContent = ""; this.children = items; },
  });
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  const context = vm.createContext({ document: { getElementById, createElement: element }, clearTimeout });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/controls.js"), "utf8"), context);
  const controls = context.panelControls(() => {}, () => {}, () => {});
  const session = { threadId: "th-a", name: "owner a", cwd: "/old/work", model: "mock", effort: "high" };
  controls.update({ current: session, recent: [session], defaults: {}, selection: {} });
  assert.equal(getElementById("current-name").textContent, "owner a");
  assert.equal(getElementById("recent").children.length, 1);
  controls.reset();
  assert.equal(getElementById("current-name").textContent, "");
  assert.equal(getElementById("current-meta").textContent, "");
  assert.equal(getElementById("recent").children.length, 0);
});

async function withBridge(run) {
  for (const dir of [stateDir, configDir, rpcLog]) fs.rmSync(dir, { recursive: true, force: true });
  const env = { ...process.env, CODEX_BIN: process.execPath, MOCK_PANEL_RPC_LOG: rpcLog };
  const scripts = path.join(root, "skills/codex-supervisor/scripts");
  const child = spawn(process.execPath, [path.join(scripts, "bridge-daemon.mjs")], {
    env, cwd: path.join(root, "tests/fixtures"), stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  const done = once(child, "exit");
  function cli(owner, ...args) {
    return JSON.parse(execFileSync(process.execPath, [path.join(scripts, "codex-ctl.mjs"), ...args], {
      env: { ...env, ANTIGRAVITY_CONVERSATION_ID: owner }, encoding: "utf8", windowsHide: true, timeout: 15000,
    }));
  }
  try {
    await Promise.race([once(child.stdout, "data"), done.then(() => { throw new Error("Bridge exited before ready"); })]);
    await run(cli);
  } finally {
    if (child.exitCode === null && fs.existsSync(path.join(stateDir, "daemon.json"))) cli("", "stop");
    else if (child.exitCode === null) child.kill();
    await done;
  }
}

test("the MCP panel and scoped Bridge endpoint reject cross-conversation access", () => withBridge(async cli => {
  const first = cli("a", "start", "--name", "Conversation A");
  const second = cli("b", "start", "--name", "Conversation B");
  const ownFork = cli("a", "fork", first.threadId);
  const { ticket } = cli("a", "panel", first.threadId);
  const other = cli("b", "panel", second.threadId).ticket;
  assert.equal((await tool("open_thread", { ticket })).isError, undefined);
  const scope = (await tool("read_panel", { ticket })).structuredContent;
  assert.equal(scope.activeThreadId, first.threadId);
  assert.deepEqual(new Set(scope.sessions.map(thread => thread.threadId)), new Set([first.threadId, ownFork.threadId]));
  assert.equal((await tool("read_panel", { ticket, threadId: ownFork.threadId })).structuredContent.activeThreadId, ownFork.threadId);
  assert.equal((await tool("read_panel", { ticket, threadId: second.threadId })).isError, true);
  assert.equal((await tool("read_panel", { ticket: other, threadId: first.threadId })).isError, true);
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const response = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify({ threadId: second.threadId }),
  });
  assert.equal(response.status, 403);
  const unrestricted = await fetch("http://127.0.0.1:" + port + "/status", {
    headers: { Authorization: "Panel " + ticket },
  });
  assert.equal(unrestricted.status, 401);
  cli("b", "resume", first.threadId, "--claim");
  assert.equal((await tool("read_panel", { ticket })).isError, true);
}));

test("pending session choices and global defaults apply to a new thread, and home excludes current", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
  const unbound = await result("read_panel", { ticket });
  assert.equal(unbound.home.current, null);
  assert.deepEqual(unbound.home.recent, []);
  assert.equal(unbound.home.defaults.openDesktop, false);
  const catalog = await result("model_catalog", { ticket });
  assert.deepEqual(catalog.models[0].supportedReasoningEfforts, ["low", "medium", "high"]);
  assert.equal(catalog.configuredEffort, "medium");
  await result("save_settings", { ticket, patch: { model: "default-model", effort: "low" } });
  await result("save_session", { ticket, threadId: null, patch: { model: "second-model", effort: "high" } });
  assert.equal((await result("read_settings", { ticket })).model, "default-model");

  const first = cli("a", "start", "--name", "当前会话");
  const started = await result("read_panel", { ticket });
  assert.equal(started.home.current.threadId, first.threadId);
  assert.equal(started.home.current.model, "second-model");
  assert.equal(started.home.current.effort, "high");
  assert.deepEqual(started.home.selection, {});
  assert.equal((await tool("save_session", { ticket, threadId: null, patch: { effort: "low" } })).isError, true);

  const history = Array.from({ length: 6 }, () => cli("a", "fork", first.threadId).threadId);
  const latest = await result("read_panel", { ticket, threadId: first.threadId });
  assert.equal(latest.activeThreadId, first.threadId);
  assert.equal(latest.home.current.threadId, history.at(-1));
  assert.equal(latest.home.recent.length, 5);
  assert.ok(!latest.home.recent.some(thread => thread.threadId === latest.home.current.threadId));
  const third = cli("b", "start");
  cli("a", "resume", third.threadId, "--claim", "--model", "after-claim", "--effort", "high");
  const claimed = await result("read_panel", { ticket });
  assert.equal(claimed.home.current.threadId, third.threadId);
  assert.equal(claimed.home.current.model, "after-claim");
  assert.equal(claimed.home.current.effort, "high");
  assert.deepEqual(rpcCalls("thread/resume").slice(-2).map(({ model, config }) => ({ model, config })), [
    { model: undefined, config: undefined },
    { model: "after-claim", config: { model_reasoning_effort: "high" } },
  ]);
}));

test("implicit send inherits; session choices are owner-scoped and explicit send wins", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "original", "--effort", "high");
  const { ticket } = cli("a", "panel", threadId);
  const other = cli("b", "start");
  const otherTicket = cli("b", "panel", other.threadId).ticket;
  await result("save_settings", { ticket, patch: { model: "global", effort: "low" } });
  cli("a", "send", threadId, "--prompt", "inherit original");
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "model"), false);
  assert.equal(Object.hasOwn(rpcCalls("turn/start").at(-1), "effort"), false);
  assert.equal((await result("read_panel", { ticket })).home.current.model, "original");
  assert.equal((await result("read_panel", { ticket })).home.current.effort, "high");

  assert.equal((await tool("save_session", { ticket: otherTicket, threadId, patch: { model: "denied" } })).isError, true);
  await result("save_session", { ticket, threadId, patch: { model: "second-model", effort: "medium" } });
  cli("a", "send", threadId, "--prompt", "manual choice");
  const sent = rpcCalls("turn/start").at(-1);
  assert.deepEqual([sent.model, sent.effort], ["second-model", "medium"]);
  const changed = await result("read_panel", { ticket });
  assert.deepEqual([changed.home.current.model, changed.home.current.effort], ["second-model", "medium"]);
  assert.deepEqual(changed.home.selection, {});
  assert.equal((await result("read_panel", { ticket: otherTicket })).home.current.model, "mock-model");

  await result("save_session", { ticket, threadId, patch: { model: "original", effort: "high" } });
  cli("a", "send", threadId, "--model", "explicit", "--effort", "low", "--prompt", "explicit choice");
  const explicit = await result("read_panel", { ticket });
  assert.deepEqual([explicit.home.current.model, explicit.home.current.effort], ["explicit", "low"]);
  assert.equal(explicit.home.defaults.model, "global");
  assert.equal(explicit.home.defaults.effort, "low");
}));

test("claim denial cannot send configuration to an active foreign thread", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--prompt", "plan_then_stay:working");
  assert.throws(() => cli("b", "resume", threadId, "--claim", "--model", "denied", "--effort", "high"));
  assert.deepEqual(rpcCalls("thread/resume"), [{ threadId, excludeTurns: true }]);
  const { ticket } = cli("a", "panel", threadId);
  assert.equal((await result("read_panel", { ticket })).home.current.model, "mock-model");
}));

test("thread settings notifications do not rewrite an active turn without its ID", () => withBridge(async cli => {
  const { threadId } = cli("a", "start", "--model", "selected", "--effort", "high");
  cli("a", "send", threadId, "--prompt", "mock_transfer_settings");
  const { ticket } = cli("a", "panel", threadId);
  const state = await result("read_panel", { ticket });
  assert.equal(state.home.current.model, "next-choice");
  assert.equal(state.home.current.effort, "low");
  assert.equal(state.active.meta.lastModelSub, "actual-reroute · effort:high");
  const { port } = JSON.parse(fs.readFileSync(path.join(stateDir, "daemon.json")));
  const scope = await fetch("http://127.0.0.1:" + port + "/panel/scope", {
    method: "POST", headers: { Authorization: "Panel " + ticket, "Content-Type": "application/json" },
    body: "{}",
  }).then(response => response.json());
  assert.deepEqual(scope.live.map(t => [t.model, t.effort, t.activeTurnModel, t.activeTurnEffort]), [
    ["next-choice", "low", "actual-reroute", "high"],
  ]);
}));

test("global settings survive concurrent patches and corrupt settings do not block dispatch", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
  await Promise.all([
    result("save_settings", { ticket, patch: { model: "global" } }),
    result("save_settings", { ticket, patch: { effort: "low" } }),
  ]);
  fs.writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(settingsFile)), previousOption: "old" }));
  assert.deepEqual((await result("read_settings", { ticket })), { model: "global", effort: "low", openDesktop: false, ignoredUpdateVersion: "" });
  fs.writeFileSync(settingsFile, "{malformed");
  const started = cli("a", "start", "--prompt", "plan_then_stay:working");
  cli("a", "steer", started.threadId, "--turn-id", started.turnId, "--prompt", "__complete_now__");
  await delay(50);
  cli("a", "send", started.threadId, "--prompt", "still working");
  assert.equal((await result("read_settings", { ticket })).model, "");
  assert.match(fs.readFileSync(path.join(stateDir, "daemon.log"), "utf8"), /settings\.json.*使用默认值/);
  assert.equal((await result("save_settings", { ticket, patch: { effort: "high" } })).model, "");
}));

test("session settings cannot be redirected outside the private state directory", () => withBridge(async cli => {
  const { threadId } = cli("a", "start");
  const { ticket } = cli("a", "panel", threadId);
  const selectionDir = path.join(stateDir, "session-settings");
  const outside = fs.mkdtempSync(path.join(temp, "outside-"));
  fs.renameSync(selectionDir, selectionDir + "-backup");
  fs.symlinkSync(outside, selectionDir, process.platform === "win32" ? "junction" : "dir");
  assert.equal((await tool("save_session", { ticket, threadId, patch: { model: "denied" } })).isError, true);
  assert.deepEqual(fs.readdirSync(outside), []);
}));

test("usage uses cumulative deltas and resets its baseline and dedup at thread_meta", async () => {
  const day = new Date(2026, 10, 28, 12);
  const yesterday = new Date(2026, 10, 27, 12);
  const count = (inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens) =>
    ({ inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens, totalTokens: inputTokens + outputTokens });
  const record = (turnId, total, last, ts = day) => ({ kind: "token_usage", turnId, tokenUsage: { total, last }, ts });
  const completed = row => ({ kind: "event:turn_completed", turnId: row.turnId, ts: row.ts, data: { tokenUsage: { tokenUsage: row.tokenUsage } } });
  const first = count(80, 60, 20, 5);
  const second = count(240, 120, 60, 12);
  const initial = record("turn-a", first, first, yesterday);
  const later = record("turn-a", second, count(8, 2, 2, 1));
  const restarted = record("turn-a", second, count(8, 4, 2, 1));
  const oldFormat = completed(record("turn-b", count(280, 140, 70, 13), count(8, 1, 2, 1)));
  const regressed = record("turn-c", count(20, 2, 5, 0), count(4, 1, 1, 0));
  const firstFile = path.join(temp, "usage-deltas.jsonl");
  fs.writeFileSync(firstFile, [
    { kind: "thread_meta", action: "start" }, initial, later, completed(later), initial,
    { kind: "thread_meta", action: "resume" }, restarted, oldFormat, regressed, regressed,
  ].map(row => JSON.stringify(row)).join("\n") + '\n{"tokenUsage":');
  const stats = await readUsage([firstFile], day);
  assert.equal(stats.periods[0].totalTokens, 265);
  assert.equal(stats.periods[1].totalTokens, 365);
  assert.equal(stats.periods[3].totalTokens, 365);
  assert.equal(stats.periods[3].inputTokens, 292);
  assert.equal(stats.periods[3].cachedInputTokens, 145);
  assert.equal(stats.periods[3].outputTokens, 73);
  assert.equal(stats.periods[3].reasoningOutputTokens, 14);
  assert.equal(stats.periods[3].hitRate, 145 / 292);
  assert.equal(stats.periods[3].partial, 2);
  assert.deepEqual(Object.keys(stats.days).sort(), ["2026-11-27", "2026-11-28"]);
  assert.equal((await readUsage([], day)).periods[0].hitRate, null);
});

test("the MCP usage tool includes live and completed snapshots once and only for the granted threads", () => withBridge(async cli => {
  const record = cli("a", "start", "--prompt", "mock_usage");
  const { ticket } = cli("a", "panel", record.threadId);
  cli("b", "start", "--prompt", "mock_usage");
  const stats = await result("read_usage", { ticket });
  assert.equal(stats.periods[0].totalTokens, 2_750_000);
  assert.equal(stats.periods[0].hitRate, 0.65);
  assert.equal(stats.periods[0].reasoningOutputTokens, 150_000);
  const types = fs.readFileSync(record.logPath, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).kind);
  assert.equal(types.filter(type => type === "token_usage").length, 2);
  assert.ok(types.includes("event:turn_completed"));
  assert.equal((await tool("read_usage", { ticket, threadId: "th-2" })).isError, true);
  assert.equal((await tool("read_usage", {})).isError, true);
}));

test("update checks select the highest stable semantic version across pages and cache the result", async () => {
  let now = 0;
  let requests = 0;
  const check = createUpdateChecker(async (url, options) => {
    requests++;
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.redirect, "error");
    const location = new URL(url);
    assert.equal(location.hostname, "api.github.com");
    const markedNext = { headers: { link: '<https://invalid.example/>; rel="next"' } };
    if (location.searchParams.get("page") === "1") return Response.json([
      { tag_name: "latest" }, { tag_name: "2.0.0" }, { tag_name: "v9.0.0", draft: true },
      { tag_name: "v8.0.0", prerelease: true }, { tag_name: "v6.0.0-rc.1" },
      { tag_name: "v01.999.0" }, { tag_name: "v1.9.0" },
    ], markedNext);
    return Response.json([
      { tag_name: "v1.10.0", html_url: "https://invalid.example/",
        assets: [{ name: "codex-supervisor.zip", browser_download_url: "https://invalid.example/" }] },
      { tag_name: "v1.5.0" },
    ]);
  }, () => now);
  const first = await check();
  assert.equal(first.current, pluginVersion);
  assert.deepEqual(first.next, {
    version: "1.10.0", notesUrl: repositoryUrl + "/releases/tag/v1.10.0",
    zipUrl: repositoryUrl + "/releases/download/v1.10.0/codex-supervisor.zip",
  });
  assert.deepEqual(await check({ ignoredVersion: "1.10.0" }), { current: pluginVersion, next: null, ignored: true });
  assert.equal((await check({ ignoredVersion: "1.9.0" })).next.version, "1.10.0");
  assert.equal(requests, 2);
  now += 16 * 60 * 1000;
  await Promise.all([check(), check({ force: true })]);
  assert.equal(requests, 4);
});

test("update checks recover from API failure and hide non-upgrades", async () => {
  let requests = 0;
  const check = createUpdateChecker(async () => ++requests === 1 ?
    new Response(null, { status: 503 }) : Response.json([{ tag_name: "v" + pluginVersion }, { tag_name: "v1.0.0" }]));
  await assert.rejects(check(), /HTTP 503/);
  assert.deepEqual(await check(), { current: pluginVersion, next: null, ignored: false });
});

test("MCP ignores only the selected version and exposes no install tool", () => withBridge(async cli => {
  const { ticket } = cli("a", "panel");
  const release = await result("check_updates", { ticket });
  assert.equal(release.next.version, "1.5.9");
  await result("save_settings", { ticket, patch: { ignoredUpdateVersion: release.next.version } });
  assert.equal((await result("check_updates", { ticket })).ignored, true);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile)).ignoredUpdateVersion, "1.5.9");
  latestTag = "v1.6.0";
  assert.equal((await result("check_updates", { ticket, force: true })).next.version, "1.6.0");
  assert.equal((await tool("check_updates", {})).isError, true);
  const { tools } = await handle("tools/list");
  assert.ok(!tools.some(({ name }) => /install|replace/.test(name)));
}));
