// WebSocket for edits and presence, fetch for reads.
const listeners = new Set();
let ws = null;
let hello = null;
let retries = 0;
let queue = [];

export function connect(helloMsg) {
  hello = helloMsg;
  open();
}

function open() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    retries = 0;
    ws.send(JSON.stringify(hello));
    // Edits made while offline go out in order once we're back.
    for (const m of queue) ws.send(JSON.stringify(m));
    queue = [];
    emit({ t: 'open' });
  };
  ws.onmessage = (e) => emit(JSON.parse(e.data));
  ws.onclose = () => {
    emit({ t: 'closed' });
    setTimeout(open, Math.min(10_000, 500 * 2 ** retries++));
  };
}

export function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  else queue.push(msg);
}

export const on = (fn) => listeners.add(fn);
const emit = (msg) => listeners.forEach((fn) => fn(msg));

export async function get(path, params = {}) {
  const res = await fetch(`${path}?${new URLSearchParams(params)}`);
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || 'Request failed');
  return body;
}
