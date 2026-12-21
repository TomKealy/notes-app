// WebSocket for live edits & presence, fetch for authenticated REST calls.
const listeners = new Set();
let ws = null;
let shouldConnect = false;
let retries = 0;
let reconnectTimer = null;
let queue = [];

export function connect() {
  shouldConnect = true;
  retries = 0;
  clearTimeout(reconnectTimer);
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  open();
}

export function disconnect() {
  shouldConnect = false;
  clearTimeout(reconnectTimer);
  queue = [];
  if (ws) {
    const old = ws;
    ws = null;
    old.onclose = null;
    old.onmessage = null;
    old.onopen = null;
    try { old.close(1000, 'Client disconnect'); } catch {}
  }
}

export function reconnect() {
  disconnect();
  connect();
}

function open() {
  if (!shouldConnect) return;
  const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => {
    if (ws !== sock) return;
    retries = 0;
    for (const m of queue) sock.send(JSON.stringify(m));
    queue = [];
    emit({ t: 'open' });
  };
  sock.onmessage = (e) => {
    if (ws !== sock) return;
    emit(JSON.parse(e.data));
  };
  sock.onclose = (ev) => {
    if (ws !== sock) return;
    ws = null;
    if (ev.code === 4401 || ev.code === 4403) {
      shouldConnect = false;
      queue = [];
      emit({ t: 'unauthorized' });
      return;
    }
    emit({ t: 'closed' });
    if (shouldConnect) {
      reconnectTimer = setTimeout(open, Math.min(10_000, 500 * 2 ** retries++));
    }
  };
}

export function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  else if (shouldConnect) queue.push(msg);
}

export const on = (fn) => listeners.add(fn);
const emit = (msg) => listeners.forEach((fn) => fn(msg));

async function request(url, opts = {}) {
  const res = await fetch(url, { credentials: 'same-origin', ...opts });
  let body = null;
  try { body = await res.json(); } catch {}
  if (!res.ok) {
    const err = new Error(body?.error || 'Request failed');
    err.status = res.status;
    err.code = body?.code || 'error';
    throw err;
  }
  return body;
}

export function get(path, params = {}) {
  const qs = new URLSearchParams(params).toString();
  return request(qs ? `${path}?${qs}` : path);
}

export function post(path, data = {}) {
  return request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
}
