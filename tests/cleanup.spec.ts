import { test, expect, ElectronApplication, Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchApp } from './electron-helpers';

// Edit > Clean Up Formatting rewrites the active document in canonical Markdown. Every case
// checks the exact bytes written, that the result reopens as the same document, and that a
// second clean up finds nothing left to do.

const CORPUS = path.join(__dirname, 'fixtures', 'roundtrip');
const OLD_MTIME = new Date('2001-01-01T00:00:00Z');

let app: ElectronApplication;
let page: Page;
let dir: string;
let errors: string[];
let current = '';

test.beforeEach(async () => {
  ({ app, page } = await launchApp());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-cleanup-'));
  errors = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().startsWith('MDE:')) errors.push(`${current}: ${msg.text()}`);
  });
});

test.afterEach(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function openPath(file: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, p) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', p);
  }, file);
  const name = path.basename(file).replace(/[.]/g, '\\.');
  await expect(page.locator('.tab.active')).toHaveText(new RegExp(`^${name}`), { timeout: 5000 });
}

async function open(name: string, src: string, ext = 'md'): Promise<string> {
  current = name;
  const file = path.join(dir, `${name}.${ext}`);
  fs.writeFileSync(file, src);
  await openPath(file);
  if (ext === 'md') await expect(page.locator('.tiptap:visible')).toBeVisible();
  return file;
}

async function save(file: string): Promise<string> {
  fs.utimesSync(file, OLD_MTIME, OLD_MTIME);
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('save-file');
  });
  await expect.poll(() => fs.statSync(file).mtimeMs, { timeout: 5000 }).not.toBe(OLD_MTIME.getTime());
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
  return fs.readFileSync(file, 'utf-8');
}

async function close(): Promise<void> {
  await page.locator('.tab.active .tab-close').click();
  await expect(page.locator('.tab')).toHaveCount(0);
}

// Sends the menu item's IPC. IPC messages arrive in order and the handler is synchronous, so a
// save sent after it always sees its result.
async function sendCleanUp(): Promise<void> {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('clean-up-formatting');
  });
}

async function cleanUp(): Promise<void> {
  await sendCleanUp();
  await expect(page.locator('.tab-dirty-dot'), current).toHaveCount(1);
  await expect(page.locator('.toast'), current).toHaveText('Formatting cleaned up.');
}

// The document as the editor holds it, minus the source spellings and fold state.
async function docKey(): Promise<string> {
  return page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.tiptap')).find((e) => (e as HTMLElement).offsetParent !== null) as any;
    return JSON.stringify(el.editor.state.doc.toJSON(), (k, v) => (k === 'folded' || k === 'md' ? undefined : v));
  });
}

async function typeZ(after: string): Promise<void> {
  await page.evaluate((needle) => {
    const el = Array.from(document.querySelectorAll('.tiptap')).find((e) => (e as HTMLElement).offsetParent !== null) as any;
    const editor = el.editor;
    let pos = -1;
    editor.state.doc.descendants((node: any, p: number) => {
      if (pos < 0 && node.isText && node.text.includes(needle)) pos = p + node.text.indexOf(needle) + needle.length;
    });
    if (pos < 0) throw new Error(`typeZ: no "${needle}"`);
    editor.view.dispatch(editor.state.tr.insertText('Z', pos));
  }, after);
}

// Cleans `src` up and saves; checks the bytes, that the file reopens as the same document, and
// that cleaning it up again writes the same bytes.
async function check(name: string, src: string, expected: string): Promise<void> {
  const file = await open(name, src);
  const before = await docKey();
  await sendCleanUp();
  if (src !== expected) await expect.soft(page.locator('.tab-dirty-dot'), `${name}: marked dirty`).toHaveCount(1);
  expect.soft(JSON.stringify(await save(file)), name).toBe(JSON.stringify(expected));
  await close();
  await openPath(file);
  expect.soft(await docKey(), `${name}: reopens as the same document`).toBe(before);
  const once = fs.readFileSync(file, 'utf-8');
  await sendCleanUp();
  expect.soft(JSON.stringify(await save(file)), `${name}: second clean up`).toBe(JSON.stringify(once));
  await close();
}

// [name, file before, file after]
const CASES: [string, string, string][] = [
  // Lists
  ['bullets-star', '* one\n* two\n  * nested\n', '- one\n- two\n  - nested\n'],
  ['bullets-plus', '+ a\n+ b\n', '- a\n- b\n'],
  ['bullets-mixed-nesting', '* a\n  + b\n    - c\n', '- a\n  - b\n    - c\n'],
  ['ordered-paren', '1) one\n2) two\n', '1. one\n2. two\n'],
  ['ordered-all-ones', '1. a\n1. b\n1. c\n', '1. a\n2. b\n3. c\n'],
  ['ordered-start3', '3) a\n3) b\n', '3. a\n4. b\n'],
  ['ordered-nested-in-bullet', '* a\n  1) b\n  1) c\n', '- a\n  1. b\n  2. c\n'],
  ['tasks', '* [X] done\n* [ ] todo\n+ [x] other\n', '- [x] done\n- [ ] todo\n* [x] other\n'],
  ['adjacent-different-markers', '- a\n* b\n', '- a\n* b\n'],
  ['adjacent-ordered', '1. a\n1) b\n', '1. a\n1) b\n'],
  ['bullet-then-ordered', '- a\n\n1. b\n', '- a\n\n1. b\n'],
  ['loose-list', '* one\n\n* two\n', '- one\n\n- two\n'],
  ['list-wrapped-item', '* a long item\n  that wraps\n* b\n', '- a long item\n  that wraps\n- b\n'],

  // Emphasis
  ['emph-underscore', 'This is __bold__ and _italic_ text.\n', 'This is **bold** and *italic* text.\n'],
  ['emph-nested', '___both___ and __bold _inner_ bold__\n', '***both*** and **bold *inner* bold**\n'],
  ['snake-case', 'Call my_func_name and file_name.py here.\n', 'Call my_func_name and file_name.py here.\n'],
  ['strike', 'a ~one~ and ~~two~~ word\n', 'a ~one~ and ~~two~~ word\n'],

  // Headings, rules, code
  ['setext', 'Title\n=====\n\nSub\n----\n\nbody\n', '# Title\n\n## Sub\n\nbody\n'],
  ['atx-closed', '## Heading ##\n\ntext\n', '## Heading\n\ntext\n'],
  ['hr-variants', 'a\n\n***\n\nb\n\n___\n\nc\n\n- - -\n\nd\n', 'a\n\n---\n\nb\n\n---\n\nc\n\n---\n\nd\n'],
  ['tilde-fence', '~~~python\nx = 1\n~~~\n', '```python\nx = 1\n```\n'],
  ['backtick-fence-4', '````md\n```js\nx\n```\n````\n', '````md\n```js\nx\n```\n````\n'],
  ['tilde-fence-holding-backticks', '~~~\n```\ninner\n```\n~~~\n', '````\n```\ninner\n```\n````\n'],
  ['indented-code', 'para\n\n    code line\n    more code\n\nafter\n', 'para\n\n```\ncode line\nmore code\n```\n\nafter\n'],
  ['code-blank-lines-kept', '```\na\n\n\n\nb\n```\n', '```\na\n\n\n\nb\n```\n'],
  ['code-backslashes-kept', '```\nC:\\path\\_x \\* y\n```\n', '```\nC:\\path\\_x \\* y\n```\n'],
  ['inline-code-backslashes-kept', 'Run `a\\_b \\* c` now.\n', 'Run `a\\_b \\* c` now.\n'],

  // Line breaks
  ['hard-break-backslash', 'line one\\\nline two\n', 'line one  \nline two\n'],
  ['hard-break-three-spaces', 'line one   \nline two\n', 'line one  \nline two\n'],
  ['single-trailing-space', 'line one \nline two\n', 'line one\nline two\n'],
  ['soft-wrap', 'This paragraph is\nhard wrapped across\nthree lines.\n', 'This paragraph is\nhard wrapped across\nthree lines.\n'],

  // Escapes this app once added that nothing needs
  ['legacy-escapes', 'Call my\\_func and \\[note\\] and 5 \\* 3 and \\~5 and C\\# here.\n', 'Call my_func and [note] and 5 * 3 and ~5 and C# here.\n'],
  ['legacy-escapes-in-list', '* a\\_b \\(c\\)\n* \\+1 point\n', '- a_b (c)\n- +1 point\n'],
  ['legacy-escapes-in-heading', '# Notes \\[draft\\]\n', '# Notes [draft]\n'],
  ['legacy-escapes-in-table', '| a\\_b | c |\n| --- | --- |\n| 1 | 2 |\n', '| a_b | c |\n| --- | --- |\n| 1 | 2 |\n'],

  // Escapes that are needed stay
  ['needed-line-start', '\\# not a heading\n\n1\\. not a list\n\n\\- not a bullet\n\n\\> not a quote\n\n\\+ not a bullet\n', '\\# not a heading\n\n1\\. not a list\n\n\\- not a bullet\n\n\\> not a quote\n\n\\+ not a bullet\n'],
  ['needed-emphasis', 'Literal \\*not emphasis\\* here.\n', 'Literal *not emphasis\\* here.\n'],
  ['needed-backticks', 'Use \\`code\\` literally.\n', 'Use \\`code` literally.\n'],
  ['needed-link', '\\[text\\](url) is not a link.\n', '[text\\](url) is not a link.\n'],
  ['needed-table-pipe', '| a | b |\n| --- | --- |\n| x \\| y | z |\n', '| a | b |\n| --- | --- |\n| x \\| y | z |\n'],
  ['needed-backslash', 'A path C:\\\\Users here.\n', 'A path C:\\Users here.\n'],

  // Blank lines and line endings
  ['blank-runs', '\n\n# A\n\n\n\npara\n\n\n# B', '# A\n\npara\n\n# B\n'],
  ['trailing-blank-lines', 'text\n\n\n\n', 'text\n'],
  ['crlf', '* a\r\n* b\r\n\r\n\r\ntext\r\n', '- a\r\n- b\r\n\r\ntext\r\n'],
  ['crlf-hard-break', 'one\\\r\ntwo\r\n', 'one  \r\ntwo\r\n'],

  // Tables
  ['table-padded', '| Name  | Qty |\n|:------|----:|\n| Apple |   3 |\n', '| Name | Qty |\n| :--- | ---: |\n| Apple | 3 |\n'],
  ['table-no-outer-pipes', 'a | b\n--|:-:\n1 | 2\n', '| a | b |\n| --- | :---: |\n| 1 | 2 |\n'],

  // Left as written
  ['frontmatter', '---\ntitle: Hello\ntags: [a, b]\n---\n\n* x\n', '---\ntitle: Hello\ntags: [a, b]\n---\n\n- x\n'],
  ['blockquote', '> quoted line\n> continued lazily\n\n> * a\n', '> quoted line\n> continued lazily\n\n> - a\n'],
  ['blockquote-lazy', '> quoted line\ncontinued lazily\n', '> quoted line\n> continued lazily\n'],
  ['ref-link', 'See [the docs][docs].\n\n[docs]: https://example.com/docs "Docs"\n', 'See [the docs](https://example.com/docs "Docs").\n'],
  ['image-and-link', '![a b](my%20pic.png "T") and [x](a_b.md)\n', '![a b](my%20pic.png "T") and [x](a_b.md)\n'],
  ['color-marks', '==hi== and =={blue}there== and [red]{red}\n', '==hi== and =={blue}there== and [red]{red}\n'],
  ['html', '<details>\n<summary>More</summary>\n\nHidden\n\n</details>\n\nUse <kbd>Cmd</kbd> here.\n', '<details>\n<summary>More</summary>\n\nHidden\n\n</details>\n\nUse <kbd>Cmd</kbd> here.\n'],
  ['wikilink', 'See \\[\\[Other Page\\]\\] now.\n', 'See [[Other Page]] now.\n'],
  ['math-and-dollars', 'It costs $5 and $10, and $x_1$ here.\n', 'It costs $5 and $10, and $x_1$ here.\n'],
  ['entities', 'AT&amp;T &copy; 2024\n', 'AT&T © 2024\n'],
  ['autolink', 'Mail <me@example.com> or <https://example.com>.\n', 'Mail <me@example.com> or <https://example.com>.\n'],
  ['unicode', '# Café ☕\n\n* naïve — 日本語\n', '# Café ☕\n\n- naïve — 日本語\n'],

  // Malformed input
  ['unclosed-fence', 'text\n\n```js\nconst x = 1;\n', 'text\n\n```js\nconst x = 1;\n```\n'],
  ['unclosed-bold', 'This **never closes and _this neither\n', 'This **never closes and _this neither\n'],
  ['empty-items', '*\n* b\n*\n', '-\n- b\n-\n'],
  ['tabs-indent', '*\ta\n*\tb\n', '- a\n- b\n'],
  ['empty-heading', '#\n\ntext\n', '#\n\ntext\n'],
  ['empty-heading-trailing-space', '## \n\ntext\n', '##\n\ntext\n'],
  ['code-trailing-spaces-kept', '```\na  \nb \n```\n', '```\na  \nb \n```\n'],
  ['only-whitespace-lines', 'a\n   \n\t\nb\n', 'a\n\nb\n'],
];

test('Clean Up Formatting writes canonical Markdown that reopens as the same document', async () => {
  test.setTimeout(240000);
  for (const [name, src, expected] of CASES) await check(name, src, expected);
  expect(errors).toEqual([]);
});

test('Clean Up Formatting on every file in the round-trip corpus reopens as the same document and is idempotent', async () => {
  test.setTimeout(240000);
  for (const name of fs.readdirSync(CORPUS).filter((f) => f.endsWith('.md')).sort()) {
    const src = fs.readFileSync(path.join(CORPUS, name), 'utf-8');
    const file = await open(name.slice(0, -3), src);
    const before = await docKey();
    await sendCleanUp();
    const once = await save(file);
    await close();
    await openPath(file);
    expect.soft(await docKey(), `${name}: reopens as the same document`).toBe(before);
    await sendCleanUp();
    expect.soft(JSON.stringify(await save(file)), `${name}: second clean up`).toBe(JSON.stringify(once));
    await close();
  }
  expect(errors).toEqual([]);
});

test('an edit after Clean Up Formatting is saved in canonical style, and an unsaved edit before it is kept', async () => {
  const file = await open('edit-after', '* one\n* two\n\nSome __bold__ text.\n');
  await typeZ('one');
  await cleanUp();
  await typeZ('two');
  expect(await save(file)).toBe('- oneZ\n- twoZ\n\nSome **bold** text.\n');

  // After the save, a new edit is still canonical: the buffer stays in canonical style.
  await typeZ('bold');
  expect(await save(file)).toBe('- oneZ\n- twoZ\n\nSome **boldZ** text.\n');
});

test('Clean Up Formatting on a clean file changes nothing and leaves the buffer clean', async () => {
  const file = await open('clean', '# Title\n\n- a\n- b\n\nSome **bold** text.\n');
  const mtime = fs.statSync(file).mtimeMs;
  await sendCleanUp();
  await expect(page.locator('.toast')).toHaveText('The formatting is already clean.');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
  expect(fs.statSync(file).mtimeMs).toBe(mtime);
});

test('the cleaned-up buffer stays dirty until saved, even when an edit is undone', async () => {
  const file = await open('stays-dirty', '* a\n');
  await cleanUp();
  await typeZ('a');
  await page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.tiptap')).find((e) => (e as HTMLElement).offsetParent !== null) as any;
    el.editor.commands.undo();
  });
  await expect(page.locator('.tiptap:visible')).toHaveText('a');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
  expect(await save(file)).toBe('- a\n');
});

test('Clean Up Formatting outside a Markdown document says so and changes nothing', async () => {
  await sendCleanUp();
  await expect(page.locator('.toast')).toHaveText('Open a Markdown document to clean up its formatting.');

  const src = '* not markdown\n';
  const file = await open('notes', src, 'txt');
  await expect(page.locator('.qa-plaintext-editor:visible')).toBeVisible();
  await page.locator('.toast').waitFor({ state: 'detached', timeout: 6000 });
  await sendCleanUp();
  await expect(page.locator('.toast')).toHaveText('Open a Markdown document to clean up its formatting.');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
  expect(fs.readFileSync(file, 'utf-8')).toBe(src);
});
