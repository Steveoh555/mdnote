// npm test — what a hostile or unusual document may turn into.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.document = { documentElement: {}, querySelectorAll: () => [] };
const { renderMarkdown } = await import('../src/markdown.js');

test('scripts and dangerous links stay text', () => {
  const html = renderMarkdown('<script>x</script>\n\n[a](javascript:x) [b](file:///c:/x) ![c](data:text/html,x)\n\n```"><img src=x>\ncode\n```\n');
  assert.doesNotMatch(html, /<script|<img|href=/);
});

test('a relative image keeps its own path for the export', () => {
  const html = renderMarkdown('![x](img/a.png) ![y](https://e.com/b.png)', { resolveImage: (s) => 'app://' + s });
  assert.match(html, /src="app:\/\/img\/a\.png" alt="x" data-src="img\/a\.png"/);
  assert.match(html, /src="https:\/\/e\.com\/b\.png" alt="y"/);
});

test('front matter needs a key; a rule on the first line does not hide the text', () => {
  assert.match(renderMarkdown('---\ntitle: T\n---\n\ntext'), /front-matter/);
  assert.match(renderMarkdown('---\n\nhello\n\n---\n'), /<p[^>]*>hello<\/p>/);
});

test('one long reference definition does not freeze the page', () => {
  const start = performance.now();
  renderMarkdown('[a]: x "' + 'word '.repeat(20000));
  assert.ok(performance.now() - start < 3000);
});
