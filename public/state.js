// Client state shared by the modules.
export const S = {
  me: null,          // { id, email, name, handle, color, role }
  teams: [],         // [{ id, name, slug, role, handle, member_count }]
  activeTeam: null,  // { id, name, slug, role, handle, member_count }
  cid: null,         // this tab's connection id
  users: new Map(),  // id → user
  byHandle: new Map(),
  online: [],        // [{ cid, userId, pageId, blockId }]
  view: null,        // { page, blocks, backlinks, refs } for the open page
};

export function setUsers(list) {
  S.users = new Map(list.map((u) => [u.id, u]));
  S.byHandle = new Map(list.map((u) => [u.handle.toLowerCase(), u]));
}

export function resetWorkspaceState() {
  S.cid = null;
  S.users = new Map();
  S.byHandle = new Map();
  S.online = [];
  S.view = null;
}

// Someone else's presence entry if they are typing in this line.
export const lockOf = (blockId) => S.online.find((o) => o.cid !== S.cid && o.blockId === blockId);

export const userName = (id) => S.users.get(id)?.name ?? 'Someone';
export const userColor = (u, l = 48) => `hsl(${u?.color ?? 20} 52% ${l}%)`;

export function initials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? '?') + (parts.length > 1 ? parts.at(-1)[0] : '')).toUpperCase();
}
