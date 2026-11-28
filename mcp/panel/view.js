
function startPanel(call) {
  const $ = id => document.getElementById(id);
  const notice = $("panel-notice");
  const thread = $("thread");
  const empty = { sessions: [], active: null, activeThreadId: null };
  let ticket, threadId, etag, timer, request;
  const render = chatRenderer(id => {
    threadId = id;
    etag = undefined;
    refresh();
  }, refresh);

  function cancelRequest() {
    clearTimeout(timer);
    request?.abort();
    request = undefined;
  }

  async function refresh() {
    cancelRequest();
    if (!ticket || document.hidden) return;
    const pending = new AbortController();
    request = pending;
    try {
      const state = await call("read_panel", { ticket, threadId, etag }, pending.signal);
      if (request !== pending) return;
      if (!state.unchanged) {
        etag = state.etag;
        threadId = state.activeThreadId ?? undefined;
        notice.hidden = true;
        thread.hidden = false;
        render(state);
      }
    } catch (err) {
      if (request !== pending) return;
      reset();
      notice.textContent = err.message;
    } finally {
      if (request === pending) timer = setTimeout(refresh, 1400);
    }
  }

  function reset(nextTicket) {
    cancelRequest();
    ticket = nextTicket;
    threadId = etag = undefined;
    render(empty, true);
    thread.hidden = true;
    notice.hidden = false;
    notice.textContent = ticket ? "正在读取授权会话…" : "请在所属对话执行 codex-ctl panel，再用返回的授权打开面板。";
    refresh();
  }

  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", cancelRequest);
  return { reset };
}
