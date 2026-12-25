import { EditorState, StateField, StateEffect } from '@codemirror/state';
import {
  EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, Decoration,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from '@codemirror/commands';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { syntaxHighlighting, HighlightStyle, indentUnit } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import {
  search, SearchQuery, setSearchQuery, findNext, findPrevious, replaceNext, replaceAll,
} from '@codemirror/search';

const mdHighlight = HighlightStyle.define([
  { tag: tags.heading1, class: 'cm-h cm-h1' },
  { tag: tags.heading2, class: 'cm-h cm-h2' },
  { tag: tags.heading3, class: 'cm-h cm-h3' },
  { tag: tags.heading4, class: 'cm-h' },
  { tag: tags.heading5, class: 'cm-h' },
  { tag: tags.heading6, class: 'cm-h' },
  { tag: tags.strong, class: 'cm-strong' },
  { tag: tags.emphasis, class: 'cm-em' },
  { tag: tags.strikethrough, class: 'cm-strike' },
  { tag: tags.link, class: 'cm-link' },
  { tag: tags.url, class: 'cm-url' },
  { tag: tags.monospace, class: 'cm-code' },
  { tag: tags.processingInstruction, class: 'cm-mark' },
  { tag: tags.quote, class: 'cm-quote' },
  { tag: tags.list, class: 'cm-list' },
  { tag: tags.contentSeparator, class: 'cm-hr' },
  { tag: tags.labelName, class: 'cm-code-lang' },
]);

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--editor-font-size)' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    lineHeight: '1.7',
    padding: '20px 0 40vh',
  },
  '.cm-content': { padding: '0 28px 0 12px', caretColor: 'var(--accent)' },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--text-faint)',
    border: 'none',
    paddingLeft: '10px',
  },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '34px' },
  '.cm-activeLine': { backgroundColor: 'var(--line-active)' },
  '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--text)' },
  '&.cm-focused': { outline: 'none' },
  '&.cm-focused .cm-cursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': {
    backgroundColor: 'var(--selection) !important',
  },
  '.cm-searchMatch': { backgroundColor: 'var(--match)', outline: '1px solid var(--match-ring)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--match-active)' },
  '.cm-panels': { display: 'none' }, // we draw our own search panel
});

// Highlight for a range mirrored from the preview selection. Drawn as a mark decoration
// so it stays visible while the editor is unfocused; cleared on any user interaction.
const setSynced = StateEffect.define();
const syncedMark = Decoration.mark({ class: 'cm-synced-sel' });
const syncedField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setSynced)) deco = e.value ? Decoration.set([syncedMark.range(e.value.from, e.value.to)]) : Decoration.none;
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export function createEditor(parent, { doc, onChange, onCursor }) {
  const extensions = [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightActiveLine(),
    history(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    crosshairCursor(),
    indentUnit.of('  '),
    EditorState.tabSize.of(2),
    EditorView.lineWrapping,
    markdown({ base: markdownLanguage }),
    syntaxHighlighting(mdHighlight),
    editorTheme,
    search({ top: true }),
    syncedField,
    EditorView.domEventHandlers({
      mousedown: (e, v) => { v.dispatch({ effects: setSynced.of(null) }); },
      keydown: (e, v) => { v.dispatch({ effects: setSynced.of(null) }); },
      // A dropped file is opened by the window handler; without this CodeMirror would also
      // paste its text into the current document.
      drop: (e) => !!e.dataTransfer?.files?.length,
    }),
    // Mod-i would select the surrounding paragraph before our italic command runs.
    keymap.of([indentWithTab, ...defaultKeymap.filter((b) => b.key !== 'Mod-i'), ...historyKeymap]),
    EditorView.updateListener.of((u) => {
      if (u.docChanged) onChange(u.state.doc.toString());
      if (u.selectionSet || u.docChanged) {
        const pos = u.state.selection.main.head;
        const line = u.state.doc.lineAt(pos);
        onCursor(line.number, pos - line.from + 1);
      }
    }),
  ];

  const view = new EditorView({ state: EditorState.create({ doc, extensions }), parent });

  const api = {
    view,
    // Show another document. A fresh state, so undo can never bring back the previous
    // document's text, and onChange stays quiet (nothing was edited).
    setText(text) {
      view.setState(EditorState.create({ doc: text, extensions }));
      view.scrollDOM.scrollTop = 0;
    },
    // Bring a 0-based source line to the top; unlike scrollToLine this waits for real line
    // heights, so it also works right after setText.
    showLine(line0) {
      const { doc } = view.state;
      view.dispatch({ effects: EditorView.scrollIntoView(doc.line(Math.min(doc.lines, line0 + 1)).from, { y: 'start' }) });
    },
    // Change part of the current document (undoable, reported through onChange).
    replaceRange(from, to, insert) { view.dispatch({ changes: { from, to, insert } }); },
    focus: () => view.focus(),
    undo: () => { undo(view); view.focus(); },
    redo: () => { redo(view); view.focus(); },

    // --- formatting helpers ---------------------------------------------
    wrap(before, after = before, placeholder = '') {
      const { from, to } = view.state.selection.main;
      const selected = view.state.sliceDoc(from, to) || placeholder;
      const insert = before + selected + after;
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + before.length, head: from + before.length + selected.length },
      });
      view.focus();
    },
    prefixLines(makePrefix) {
      const { from, to } = view.state.selection.main;
      const startLine = view.state.doc.lineAt(from);
      const endLine = view.state.doc.lineAt(to);
      const changes = [];
      let idx = 0;
      for (let n = startLine.number; n <= endLine.number; n++) {
        const line = view.state.doc.line(n);
        const prefix = makePrefix(idx++, line.text);
        if (prefix === null) continue;
        // Toggle: remove if already present.
        if (line.text.startsWith(prefix)) {
          changes.push({ from: line.from, to: line.from + prefix.length, insert: '' });
        } else {
          const stripped = line.text.replace(/^(#{1,6}\s|[-*+]\s\[[ xX]\]\s|[-*+]\s|\d+\.\s|>\s)/, '');
          changes.push({ from: line.from, to: line.to, insert: prefix + stripped });
        }
      }
      view.dispatch({ changes });
      view.focus();
    },
    insertBlock(text) {
      const { from, to } = view.state.selection.main;
      const line = view.state.doc.lineAt(from);
      const needsNewline = line.text.trim().length > 0;
      const insert = (needsNewline ? '\n\n' : '') + text + '\n';
      view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } });
      view.focus();
    },

    // --- search bridge ----------------------------------------------------
    setQuery(term, replace = '') {
      const q = new SearchQuery({ search: term, replace, caseSensitive: false, literal: true });
      view.dispatch({ effects: setSearchQuery.of(q) });
      return term ? countMatches(view, q) : 0;
    },
    findNext: () => findNext(view),
    // The match at or after the start of the selection (stays put while a term is being typed).
    findHere() {
      view.dispatch({ selection: { anchor: view.state.selection.main.from } });
      findNext(view);
    },
    findPrev: () => findPrevious(view),
    replaceOne: () => replaceNext(view),
    replaceAll: () => replaceAll(view),

    // --- split-view sync helpers ----------------------------------------
    // 0-based source line currently at the top of the editor viewport, with
    // the fraction of that line already scrolled past.
    topLine() {
      const top = view.scrollDOM.scrollTop;
      const block = view.lineBlockAtHeight(top);
      const line = view.state.doc.lineAt(block.from);
      const frac = block.height ? Math.min(1, Math.max(0, (top - block.top) / block.height)) : 0;
      return { line: line.number - 1, frac };
    },
    scrollToLine(line0, frac = 0) {
      const n = Math.min(view.state.doc.lines, Math.max(1, line0 + 1));
      const l = view.state.doc.line(n);
      const block = view.lineBlockAt(l.from);
      view.scrollDOM.scrollTop = Math.max(0, block.top + block.height * frac);
    },
    // Select `text` (as it appears in the rendered preview) in the source lines [line0, endLine0)
    // (0-based; the end is optional). Matching compares letters and digits only, after blanking
    // source that never shows up as text (link targets, list markers, task boxes, fences), so
    // markdown punctuation, links and multi-block selections line up with the preview.
    // If nothing matches, the lines of the selected blocks are highlighted instead.
    selectText(text, line0, endLine0 = null) {
      const wanted = text.replace(/[^\p{L}\p{N}]/gu, '');
      if (!wanted) return false;
      const doc = view.state.doc;
      const clampLine = (n) => Math.min(doc.lines, Math.max(1, n));
      const first = doc.line(clampLine(line0 + 1));
      const from = first.from;
      const bounded = endLine0 != null ? doc.line(clampLine(endLine0 + 2)).to : doc.length;
      const locate = (to, loose) => {
        const { str, idx } = letters(maskSource(doc.sliceString(from, to)));
        let m = null;
        const pos = str.indexOf(wanted);
        if (pos !== -1) m = [pos, pos + wanted.length - 1];
        else if (loose) m = looseMatch(str, wanted);
        return m && [from + idx[m[0]], from + idx[m[1]] + 1];
      };
      let hit = locate(bounded, true) || (bounded < doc.length && locate(doc.length, false));
      const found = !!hit;
      if (!hit) hit = [from, endLine0 != null ? doc.line(clampLine(Math.max(endLine0, line0 + 1))).to : first.to];
      const [a, b] = hit;
      view.dispatch({ selection: { anchor: a, head: b }, effects: setSynced.of({ from: a, to: b }), scrollIntoView: true });
      return found;
    },
    clearSynced() { view.dispatch({ effects: setSynced.of(null) }); },
    onScroll(fn) { view.scrollDOM.addEventListener('scroll', fn, { passive: true }); },
  };
  return api;
}

// Same length as `src`, with source-only syntax replaced by spaces (offsets stay valid).
function maskSource(src) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return src
    .replace(/^ {0,3}(?:```|~~~)[^\n]*$/gm, blank) // fence lines and their info string
    .replace(/^ {0,3}\[[^\]\n]+\]:[^\n]*$/gm, blank) // reference definitions
    .replace(/\]\([^)\n]*\)/g, blank) // link / image targets
    .replace(/\]\[[^\]\n]*\]/g, blank) // reference links
    .replace(/^[ \t]*(?:>[ \t]*)*(?:(?:\d+[.)]|[-*+])[ \t]+)(?:\[[ xX]\][ \t]+)?/gm, blank) // list markers, task boxes
    .replace(/&(?:#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/gi, blank); // entities
}

// Letters and digits of `s` joined into one string, with each one's offset in `s`.
function letters(s) {
  let str = '';
  const idx = [];
  for (let i = 0; i < s.length; i++) {
    if (/[\p{L}\p{N}]/u.test(s[i])) { str += s[i]; idx.push(i); }
  }
  return { str, idx };
}

// Shortest span of `hay` containing `wanted` in order (gaps allowed), if it is reasonably
// tight. Catches leftovers the mask cannot know about (e.g. text in HTML-ish syntax).
function looseMatch(hay, wanted) {
  let best = null;
  for (let s = hay.indexOf(wanted[0]); s !== -1; s = hay.indexOf(wanted[0], s + 1)) {
    let j = 1, i = s + 1;
    for (; i < hay.length && j < wanted.length; i++) if (hay[i] === wanted[j]) j++;
    if (j < wanted.length) break; // later starts cannot succeed either
    if (!best || i - 1 - s < best[1] - best[0]) best = [s, i - 1];
    if (i - s === wanted.length) break;
  }
  return best && best[1] - best[0] + 1 <= wanted.length * 1.5 + 12 ? best : null;
}

function countMatches(view, query) {
  if (!query.valid) return 0;
  let n = 0;
  const cursor = query.getCursor(view.state.doc);
  while (!cursor.next().done) n++;
  return n;
}
