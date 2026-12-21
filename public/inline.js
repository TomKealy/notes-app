import { hue, isDay, longDate, tokenize } from '/shared/parse.js';
import { S } from './state.js';

export function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Renders a line for reading. Every segment carries its raw offsets
// (data-s, data-e) so a click can be mapped back to a caret position.
export function renderInline(text, depth = 0) {
  return tokenize(text).map((t) => {
    const at = `data-s="${t.s}" data-e="${t.e}"`;
    switch (t.kind) {
      case 'text':
        return `<span ${at} data-plain>${esc(t.value)}</span>`;
      case 'link': {
        const day = isDay(t.value);
        return `<a class="link${day ? ' day' : ''}" ${at} data-title="${esc(t.value)}">${esc(day ? longDate(t.value) : t.value)}</a>`;
      }
      case 'mention':
        return `<a class="mention" ${at} data-title="@${esc(t.value)}" style="--h:${hue(t.value)}">@${esc(t.value)}</a>`;
      case 'ref': {
        const ref = S.view?.refs[t.value];
        const inner = ref === undefined ? '…'
          : ref === null ? '<em>deleted line</em>'
          : depth ? esc(ref.text) : renderInline(ref.text, depth + 1);
        const from = ref ? ` title="From ${esc(ref.page_title)}"` : '';
        return `<span class="ref" ${at} data-ref="${t.value}"${from}>${inner}</span>`;
      }
    }
  }).join('');
}

// Maps a click on rendered text to an offset in the raw text.
export function rawOffsetAt(el, x, y) {
  let node;
  let offset;
  if (document.caretPositionFromPoint) {
    const p = document.caretPositionFromPoint(x, y);
    node = p?.offsetNode;
    offset = p?.offset;
  } else if (document.caretRangeFromPoint) {
    const r = document.caretRangeFromPoint(x, y);
    node = r?.startContainer;
    offset = r?.startOffset;
  }
  if (!node || !el.contains(node)) return null;
  const host = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  // Embedded lines have their own offsets; land after the whole ((ref)).
  const ref = host.closest('.ref');
  if (ref && el.contains(ref)) return Number(ref.dataset.e);
  const seg = host.closest('[data-s]');
  if (!seg || !el.contains(seg)) return null;
  return 'plain' in seg.dataset && node.nodeType === Node.TEXT_NODE
    ? Number(seg.dataset.s) + offset
    : Number(seg.dataset.e);
}
