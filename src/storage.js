const SETTINGS_KEY = 'mdnote.settings';
const DRAFT_PREFIX = 'mdnote.draft:';
const RECENT_KEY = 'mdnote.recent';
const RECENT_MAX = 8;

const defaults = {
  theme: 'system',
  lang: navigator.language?.startsWith('ko') ? 'ko' : 'en',
  fontSize: '16',
  editorFontSize: '14',
  splitRatio: 0.5,
  width: 'normal',
  view: 'read',
  outline: true,
  tutorialSeen: false,
  lastKey: null,
  lastFolder: null,
};

function safeGet(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function safeSet(key, value) {
  try { localStorage.setItem(key, value); return true; } catch { return false; /* quota / private mode */ }
}
function safeRemove(key) {
  try { localStorage.removeItem(key); } catch { /* ignore */ }
}

export function loadSettings() {
  const raw = safeGet(SETTINGS_KEY);
  if (!raw) return { ...defaults };
  // Anyone with saved settings has used the app before (and seen the guide).
  try { return { ...defaults, tutorialSeen: true, ...JSON.parse(raw) }; } catch { return { ...defaults }; }
}

export function saveSettings(settings) {
  safeSet(SETTINGS_KEY, JSON.stringify(settings));
}

// Each document has a draft slot and a second one: while a recovered draft is still on offer,
// new typing goes to the second slot so it never overwrites the text being offered.
const SECOND = '\n2';
const DRAFT_KEEP_MS = 30 * 24 * 3600 * 1000;

// Returns false when the draft could not be stored (storage full or blocked).
export function saveDraft(docKey, text, second = false) {
  const key = DRAFT_PREFIX + docKey + (second ? SECOND : '');
  const value = JSON.stringify({ text, at: Date.now() });
  const ok = safeSet(key, value) || (dropOldDrafts() && safeSet(key, value));
  if (ok && !second) safeRemove(key + SECOND);
  return ok;
}

export function loadDraft(docKey) {
  const raw = safeGet(DRAFT_PREFIX + docKey) ?? safeGet(DRAFT_PREFIX + docKey + SECOND);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

export function clearDraft(docKey, onlySecond = false) {
  if (!onlySecond) safeRemove(DRAFT_PREFIX + docKey);
  safeRemove(DRAFT_PREFIX + docKey + SECOND);
}

// Drop the draft on offer; one waiting in the second slot takes its place.
export function discardDraft(docKey) {
  const key = DRAFT_PREFIX + docKey;
  const next = safeGet(key + SECOND);
  if (next && safeGet(key) != null) safeSet(key, next); else safeRemove(key);
  safeRemove(key + SECOND);
}

// Make room when storage is full: drafts nobody came back to for a month.
function dropOldDrafts() {
  let dropped = false;
  try {
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(DRAFT_PREFIX)) continue;
      let at = 0;
      try { at = JSON.parse(localStorage.getItem(key)).at || 0; } catch { /* unreadable: drop */ }
      if (Date.now() - at > DRAFT_KEEP_MS) { localStorage.removeItem(key); dropped = true; }
    }
  } catch { /* storage blocked */ }
  return dropped;
}

// Recent documents, newest first: { key, name, path? (desktop), hid? (browser handle id), at }.
export function loadRecent() {
  try { return JSON.parse(safeGet(RECENT_KEY)) || []; } catch { return []; }
}

export function addRecent(item) {
  const list = [{ ...item, at: Date.now() }, ...loadRecent().filter((r) => r.key !== item.key)].slice(0, RECENT_MAX);
  safeSet(RECENT_KEY, JSON.stringify(list));
  return list;
}

export function removeRecent(key) {
  const list = loadRecent().filter((r) => r.key !== key);
  safeSet(RECENT_KEY, JSON.stringify(list));
  return list;
}
