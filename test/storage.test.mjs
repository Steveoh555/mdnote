// npm test — recovery drafts: nothing a user typed may be overwritten or dropped silently.
import test from 'node:test';
import assert from 'node:assert/strict';

const items = new Map();
let quota = Infinity;
// A stand-in with the parts storage.js uses; stored keys show up in Object.keys like the real one.
globalThis.localStorage = new Proxy({
  getItem: (k) => items.get(k) ?? null,
  setItem: (k, v) => {
    const used = [...items].reduce((n, [key, val]) => n + (key === k ? 0 : val.length), 0);
    if (used + v.length > quota) throw new Error('QuotaExceededError');
    items.set(k, v);
  },
  removeItem: (k) => items.delete(k),
}, { ownKeys: () => [...items.keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });
const { saveDraft, loadDraft, clearDraft, discardDraft } = await import('../src/storage.js');
const text = (key) => loadDraft(key)?.text ?? null;

test.beforeEach(() => { items.clear(); quota = Infinity; });

test('typing while a draft is on offer does not overwrite it', () => {
  saveDraft('A', 'recovered');
  saveDraft('A', 'typed now', true);
  assert.equal(text('A'), 'recovered');
  discardDraft('A');
  assert.equal(text('A'), 'typed now');
  discardDraft('A');
  assert.equal(text('A'), null);
});

test('saving clears only the new text while an offer is open', () => {
  saveDraft('A', 'recovered');
  saveDraft('A', 'typed now', true);
  clearDraft('A', true);
  assert.equal(text('A'), 'recovered');
  clearDraft('A');
  assert.equal(items.size, 0);
});

test('full storage: month-old drafts make room, newer ones never do', () => {
  const old = JSON.stringify({ text: 'x'.repeat(300), at: Date.now() - 40 * 24 * 3600 * 1000 });
  const recent = JSON.stringify({ text: 'y'.repeat(300), at: Date.now() - 24 * 3600 * 1000 });
  items.set('mdnote.draft:old', old);
  items.set('mdnote.draft:recent', recent);
  quota = 800;
  assert.equal(saveDraft('A', 'z'.repeat(300)), true);
  assert.equal(items.has('mdnote.draft:old'), false);
  assert.equal(items.has('mdnote.draft:recent'), true);
  assert.equal(saveDraft('B', 'z'.repeat(300)), false, 'reported, so the status bar does not claim it was saved');
});
