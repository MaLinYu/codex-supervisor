import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import { createPanelAccess } from "../skills/codex-supervisor/scripts/panel-access.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "supervisor-panel-test-"));
const stateDir = path.join(temp, "state");
process.env.CODEX_BRIDGE_STATE_DIR = stateDir;
process.env.CODEX_HOME = path.join(temp, "codex");
const { handle } = await import("../mcp/server.mjs");
const tool = (name, args = {}) => handle("tools/call", { name, arguments: args });
after(() => fs.rmSync(temp, { recursive: true, force: true }));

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
    setTimeout: () => 1, clearTimeout() {},
  });
  vm.runInContext(fs.readFileSync(path.join(root, "mcp/panel/view.js"), "utf8"), context);
  const panel = context.startPanel((_, args, signal) => new Promise(resolve => pending.push({ args, signal, resolve })));
  panel.reset("old");
  panel.reset("new");
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].args.threadId, undefined);
  assert.equal(pending[1].args.etag, undefined);
  pending[0].resolve({ activeThreadId: "old-thread" });
  pending[1].resolve({ activeThreadId: "new-thread" });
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

async function withBridge(run) {
  const env = { ...process.env, CODEX_BIN: process.execPath };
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
