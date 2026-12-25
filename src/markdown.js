import MarkdownIt from 'markdown-it';
import { t } from './i18n.js';

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

let hljs = null; // loaded by highlightCode, once a document with code is on screen

const md = new MarkdownIt({
  html: false,
  linkify: true,
  typographer: false,
  breaks: false,
  highlight(code, lang) {
    const language = (lang || '').trim().toLowerCase();
    if (language === 'mermaid') {
      return `<pre class="mermaid">${escapeHtml(code)}</pre>`;
    }
    const waits = language && !hljs ? ` data-lang="${escapeHtml(language)}"` : '';
    const body = hljs?.getLanguage(language)
      ? hljs.highlight(code, { language, ignoreIllegals: true }).value
      : escapeHtml(code);
    const label = language ? `<span class="code__lang">${escapeHtml(language)}</span>` : '';
    return `<pre class="code">${label}<button class="code__copy" type="button" data-copy>${t('code.copy')}</button><code class="hljs"${waits}>${body}</code></pre>`;
  },
});

// --- Front matter: "---\nkey: value\n---" at the very top ------------------
md.block.ruler.before('hr', 'front_matter', (state, startLine, endLine, silent) => {
  if (startLine !== 0) return false;
  const lineText = (n) => state.src.slice(state.bMarks[n] + state.tShift[n], state.eMarks[n]);
  // A key right after the opening line tells front matter from a document that starts with a rule.
  if (lineText(0).trim() !== '---' || endLine < 2 || !/^[A-Za-z0-9_\-.]+\s*:/.test(lineText(1))) return false;
  let close = -1;
  for (let n = 1; n < endLine; n++) {
    const t = lineText(n).trim();
    if (t === '---' || t === '...') { close = n; break; }
  }
  if (close === -1) return false;
  if (silent) return true;
  const token = state.push('front_matter', '', 0);
  token.content = state.src.slice(state.bMarks[1], state.eMarks[close - 1]);
  token.map = [0, close + 1];
  token.block = true;
  state.line = close + 1;
  return true;
});

md.renderer.rules.front_matter = (tokens, idx) => {
  const body = tokens[idx].content;
  const rows = body.split('\n').map((l) => /^([A-Za-z0-9_\-.]+)\s*:\s*(.*)$/.exec(l)).filter(Boolean);
  const line = tokens[idx].attrGet('data-line');
  const attr = line ? ` data-line="${line}"` : '';
  if (rows.length && rows.length >= body.split('\n').filter((l) => l.trim()).length * 0.6) {
    const trs = rows.map(([, k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join('');
    return `<details class="front-matter"${attr}><summary>${escapeHtml(t('fm.title'))}</summary><table>${trs}</table></details>\n`;
  }
  return `<details class="front-matter"${attr}><summary>${escapeHtml(t('fm.title'))}</summary><pre><code>${escapeHtml(body)}</code></pre></details>\n`;
};

// --- Task lists: "- [ ] item" / "- [x] item" -------------------------------
md.core.ruler.after('inline', 'task_lists', (state) => {
  const tokens = state.tokens;
  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'inline') continue;
    if (tokens[i - 1].type !== 'paragraph_open' || tokens[i - 2].type !== 'list_item_open') continue;
    const first = tok.children?.[0];
    if (!first || first.type !== 'text') continue;
    const m = /^\[( |x|X)\]\s+/.exec(first.content);
    if (!m) continue;
    first.content = first.content.slice(m[0].length);
    const checked = m[1] !== ' ';
    const box = new state.Token('html_inline', '', 0);
    box.content = `<input type="checkbox" class="task-box" disabled${checked ? ' checked' : ''}> `;
    tok.children.unshift(box);
    tokens[i - 2].attrJoin('class', 'task-item' + (checked ? ' task-item--done' : ''));
    // Mark the enclosing list so we can drop bullet markers.
    for (let j = i - 3; j >= 0; j--) {
      if (tokens[j].type === 'bullet_list_open' || tokens[j].type === 'ordered_list_open') {
        tokens[j].attrJoin('class', 'task-list');
        break;
      }
    }
  }
});

// --- Heading ids (for the outline panel) ---------------------------------
const slugify = (s) =>
  s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-').slice(0, 80) || 'section';

md.core.ruler.push('heading_ids', (state) => {
  const seen = new Map();
  const tokens = state.tokens;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== 'heading_open') continue;
    const inline = tokens[i + 1];
    const text = inline?.children?.filter((c) => c.type === 'text' || c.type === 'code_inline').map((c) => c.content).join('') ?? '';
    let id = slugify(text);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    if (n) id = `${id}-${n}`;
    tokens[i].attrSet('id', 'sec-' + id);
  }
});

// External links open in a new tab.
const defaultLinkOpen = md.renderer.rules.link_open || ((tokens, idx, opts, env, self) => self.renderToken(tokens, idx, opts));
md.renderer.rules.link_open = (tokens, idx, opts, env, self) => {
  const href = tokens[idx].attrGet('href') || '';
  if (href.startsWith('#') && !href.startsWith('#sec-')) {
    let frag = href.slice(1);
    try { frag = decodeURIComponent(frag); } catch { /* keep as is */ }
    tokens[idx].attrSet('href', '#sec-' + slugify(frag));
  }
  if (/^https?:\/\//i.test(href)) {
    tokens[idx].attrSet('target', '_blank');
    tokens[idx].attrSet('rel', 'noopener noreferrer');
    if (!tokens[idx].attrGet('title')) tokens[idx].attrSet('title', href); // the desktop window has no status bar
  }
  return defaultLinkOpen(tokens, idx, opts, env, self);
};

// Images: let the host resolve relative paths (desktop serves files next to the document).
const defaultImage = md.renderer.rules.image;
md.renderer.rules.image = (tokens, idx, opts, env, self) => {
  const src = tokens[idx].attrGet('src') || '';
  if (env?.resolveImage && src && !/^(https?:|data:|blob:|asset:|\/\/|#)/i.test(src)) {
    const resolved = env.resolveImage(src);
    if (resolved) {
      tokens[idx].attrSet('src', resolved);
      tokens[idx].attrSet('data-src', src); // for the HTML export
    }
  }
  return defaultImage(tokens, idx, opts, env, self);
};

// Fenced code: keep the data-line attribute on the <pre>.
const defaultFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, idx, opts, env, self) => {
  const html = defaultFence(tokens, idx, opts, env, self);
  const line = tokens[idx].attrGet('data-line');
  return line ? html.replace(/^<pre/, `<pre data-line="${line}"`) : html;
};

// Tables scroll horizontally inside a wrapper.
md.renderer.rules.table_open = () => '<div class="table-wrap"><table>';
md.renderer.rules.table_close = () => '</table></div>';

// Source-line mapping: every block element carries data-line="<start>,<end>" (0-based)
// so the split view can sync scrolling and selection with the editor.
md.core.ruler.push('source_lines', (state) => {
  for (const tok of state.tokens) {
    if (tok.map && tok.nesting === 1 && tok.type !== 'inline') {
      tok.attrSet('data-line', tok.map[0] + ',' + tok.map[1]);
    } else if (tok.map && (tok.type === 'fence' || tok.type === 'front_matter')) {
      tok.attrSet('data-line', tok.map[0] + ',' + tok.map[1]);
    }
  }
});

export function renderMarkdown(text, env = {}) {
  return md.render(text, env);
}

// Colour the code blocks that were rendered before highlight.js was there.
export async function highlightCode(container) {
  if (!container.querySelector('code[data-lang]')) return;
  hljs ??= (await import('highlight.js/lib/common')).default;
  for (const code of container.querySelectorAll('code[data-lang]')) {
    const language = code.dataset.lang;
    code.removeAttribute('data-lang');
    if (hljs.getLanguage(language)) code.innerHTML = hljs.highlight(code.textContent, { language, ignoreIllegals: true }).value;
  }
}

let mermaidModule = null;
const drawn = new Map(); // theme + source -> finished SVG, so unchanged diagrams are not laid out again
export async function renderMermaid(container, dark) {
  const todo = [];
  for (const node of container.querySelectorAll('pre.mermaid:not([data-processed])')) {
    const key = dark + node.textContent;
    if (drawn.has(key)) {
      node.innerHTML = drawn.get(key);
      node.dataset.processed = 'true';
    } else todo.push({ node, key });
  }
  if (!todo.length) return;
  if (!mermaidModule) mermaidModule = (await import('mermaid')).default;
  try {
    mermaidModule.mermaidAPI.reset(); // drop settings a previous document's diagram left behind
    mermaidModule.initialize({
      startOnLoad: false,
      theme: dark ? 'dark' : 'neutral',
      securityLevel: 'strict',
      fontFamily: 'inherit',
      // Labels are text: no controls, links or styles from the document, and diagrams may not
      // change these settings themselves (the first six are Mermaid's own defaults).
      dompurifyConfig: { FORBID_TAGS: ['style', 'form', 'input', 'button', 'select', 'textarea', 'area', 'map', 'a'], FORBID_ATTR: ['style', 'id', 'name'] },
      secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'themeCSS', 'dompurifyConfig'],
    });
    await mermaidModule.run({ nodes: todo.map((d) => d.node), suppressErrors: true });
  } catch {
    /* mermaid reports syntax errors inline */
  }
  if (drawn.size > 100) drawn.clear();
  for (const { node, key } of todo) if (node.querySelector('svg')) drawn.set(key, node.innerHTML);
}
