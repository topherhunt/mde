import { test, expect, ElectronApplication, Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchApp, waitForDocument } from './electron-helpers';

// The round-trip corpus: every file in fixtures/roundtrip is a Markdown style someone
// writes. Saving must keep the file's own style -- byte-for-byte where untouched, and in
// the file's own syntax where edited.

const CORPUS = path.join(__dirname, 'fixtures', 'roundtrip');
const NAMES = fs.readdirSync(CORPUS).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
const OLD_MTIME = new Date('2001-01-01T00:00:00Z');

let app: ElectronApplication;
let page: Page;
let dir: string;
let fallbacks: string[];
let current = '';

test.beforeEach(async () => {
  ({ app, page } = await launchApp());
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-roundtrip-'));
  fallbacks = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().startsWith('MDE:')) fallbacks.push(`${current}: ${msg.text()}`);
  });
});

test.afterEach(async () => {
  await app.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

async function open(name: string, src: string): Promise<string> {
  current = name;
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, src);
  await app.evaluate(({ BrowserWindow }, p) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', p);
  }, file);
  await expect(page.locator('.tab.active')).toHaveText(new RegExp(`^${name}\\.md`), { timeout: 5000 });
  await waitForDocument(page);
  return file;
}

// Saves through the real save path (the same IPC as Cmd+S) and returns the bytes written.
// The mtime is backdated first, so even a save that writes identical bytes is observed.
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

// Types a "Z" into the visible editor: right after the first occurrence of `after`, or at
// the end of the document's last textblock when `after` is null.
async function typeZ(after: string | null): Promise<void> {
  await page.evaluate((needle) => {
    const el = Array.from(document.querySelectorAll('.tiptap')).find((e) => (e as HTMLElement).offsetParent !== null) as any;
    const editor = el.editor;
    let pos = -1;
    editor.state.doc.descendants((node: any, p: number) => {
      if (needle === null) {
        if (node.isTextblock) pos = p + node.nodeSize - 1;
      } else if (pos < 0 && node.isText && node.text.includes(needle)) {
        pos = p + node.text.indexOf(needle) + needle.length;
      }
    });
    if (pos < 0) throw new Error(`typeZ: no place to type (after ${JSON.stringify(needle)})`);
    editor.view.dispatch(editor.state.tr.insertText('Z', pos));
  }, after);
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
}

test('saving an unedited file writes back exactly the bytes it loaded, for every file in the corpus', async () => {
  test.setTimeout(120000);
  for (const name of NAMES) {
    const src = fs.readFileSync(path.join(CORPUS, `${name}.md`), 'utf-8');
    const file = await open(name, src);
    expect.soft(JSON.stringify(await save(file)), name).toBe(JSON.stringify(src));
    await close();
  }
  expect(fallbacks).toEqual([]);
});

test('a one-letter edit to any file in the corpus saves without falling back to a full rewrite, and a second save changes nothing', async () => {
  test.setTimeout(120000);
  for (const name of NAMES) {
    const src = fs.readFileSync(path.join(CORPUS, `${name}.md`), 'utf-8');
    const file = await open(name, src);
    await typeZ(null);
    const first = await save(file);
    expect.soft(first, `${name}: the edit reached the file`).toContain('Z');
    expect.soft(JSON.stringify(await save(file)), `${name}: second save`).toBe(JSON.stringify(first));
    await close();
  }
  expect(fallbacks).toEqual([]);
});

// [fixture or inline source, text to type "Z" after, the whole file expected on disk]
const EDITS: [string, string, string][] = [
  ['bullets-star', 'two', '* one\n* twoZ\n  * nested\n'],
  ['ordered-paren', 'two', '1) one\n2) twoZ\n'],
  ['ordered-all-ones', 'b', '1. a\n2. bZ\n3. c\n'],
  ['soft-wrap', 'across', 'This paragraph is\nhard wrapped acrossZ\nthree lines.\n'],
  ['hard-break-spaces', 'two', 'line one  \nline twoZ\n'],
  ['hard-break-backslash', 'two', 'line one\\\nline twoZ\n'],
  ['emph-underscore', 'text', 'This is __bold__ and _italic_ textZ.\n'],
  ['snake-case', 'Call', 'CallZ my_func_name and __init__ and file_name.py.\n'],
  ['setext', 'Sub', 'Title\n=====\n\nSubZ\n----\n\nbody\n'],
  ['hr-variants', 'b', 'a\n\n***\n\nbZ\n\n___\n\nc\n\n- - -\n\nd\n'],
  ['star-prose', 'Compute', 'ComputeZ 5 * 3 * 2 and a\\*b.\n'],
  ['brackets-prose', 'here', 'Array a[0] and [not a link] hereZ.\n'],
  ['footnote', 'claim', 'A claimZ[^1].\n\n[^1]: The source.\n'],
  ['plus-minus-start', 'degrees', 'Text\n\n+1 for this\n\n-5 degreesZ\n'],
  ['pre-escaped', 'list', 'Literal \\*not emphasis\\* and 1. not a listZ.\n'],
  ['frontmatter', 'Body', '---\ntitle: Hello\ntags: [a, b]\n---\n\n# BodyZ\n'],
  ['frontmatter', 'Hello', '---\ntitle: HelloZ\ntags: [a, b]\n---\n\n# Body\n'],
  ['tilde-fence', '1', '~~~python\nx = 1Z\n~~~\n'],
  ['backtick-fence-4', 'x', '````md\n```js\nxZ\n```\n````\n'],
  ['indented-code', 'code line', 'para\n\n    code lineZ\n    more code\n\nafter\n'],
  ['code-blank-lines', 'b', 'Before\n\n```\na\n\n\n\nbZ\n```\n\nAfter\n'],
  ['code-first', 'Text', '```js\nconst x = 1;\n```\n\nTextZ\n'],
  ['table-aligned', 'Apple', '| Name | Qty |\n| :--- | ---: |\n| AppleZ | 3 |\n'],
  ['table-unpadded', 'a', '| aZ | b |\n| --- | :---: |\n| 1 | 2 |\n'],
  ['loose-list', 'two', '- one\n\n- twoZ\n\n- three\n'],
  ['numbered-in-bullet', 'three', '- 1. one\n  2. two\n- threeZ\n'],
  ['loose-paragraphs', 'second para', '- a\n\n  first para\n\n- b\n\n  second paraZ\n'],
  ['tight-after-paragraph', 'c', '- a\n\n  para\n- b\n- cZ\n'],
  ['blockquote-lazy', 'lazily', '> quoted line\n> continued lazilyZ\n'],
  ['html-block', 'Hidden', '<details>\n<summary>More</summary>\n\nHiddenZ\n\n</details>\n'],
  ['html-inline', 'break', 'Use <kbd>Cmd</kbd> and a<br>breakZ.\n'],
  ['ref-link', 'See', 'SeeZ [the docs](https://example.com/docs "Docs").\n\n[docs]: https://example.com/docs "Docs"\n'],
  ['crlf', 'b', '# Title\r\n\r\n- a\r\n- bZ\r\n'],
  ['no-trailing-newline', 'body', '# Title\n\nbodyZ'],
  ['double-blank-gaps', 'one', '# A\n\n\npara oneZ\n\n\n\n# B\n'],
  ['readme', 'Second point', [
    '# Project', '', 'A short intro with **bold**, a [link](https://example.com), and `code`.', '',
    '## Install', '', '```sh', 'npm install', '```', '', '## Notes', '',
    '* First point', '* Second pointZ', '  * Nested under second', '',
    '1) Step one', '2) Step two', '', '| Key | Value |', '|:----|------:|', '| a   |     1 |', '',
    '> A quote that', '> wraps.', '', 'Final paragraph with a_b and 2 * 3.', '',
  ].join('\n')],
];

test('a one-letter edit rewrites only the block it touches, and in the file\'s own syntax', async () => {
  test.setTimeout(120000);
  for (const [name, after, expected] of EDITS) {
    const src = fs.readFileSync(path.join(CORPUS, `${name}.md`), 'utf-8');
    const file = await open(name, src);
    await typeZ(after);
    expect.soft(JSON.stringify(await save(file)), `${name}, after "${after}"`).toBe(JSON.stringify(expected));
    await close();
  }
  expect(fallbacks).toEqual([]);
});

// The limits sit far above a linear-time load or save and far below a quadratic one.
test('a very large file opens and saves quickly, and an edit still rewrites only its own block', async () => {
  test.setTimeout(180000);
  const sections: string[] = [];
  for (let s = 0; s < 250; s++) {
    const items = Array.from({ length: 24 }, (_, i) =>
      `- [0${i}:00](https://example.com/watch/${s}?t=${i}) Konu başlığı ${s}.${i}: **değişken** atama, \`type()\` ve *çoklu* işlemler`);
    sections.push(`## Ders ${s}\n\n${items.join('\n')}\n`);
  }
  const src = `${sections.join('\n---\n\n')}\nson\n`;

  const opening = Date.now();
  const file = path.join(dir, 'large.md');
  fs.writeFileSync(file, src);
  await app.evaluate(({ BrowserWindow }, p) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', p);
  }, file);
  await expect(page.locator('.tiptap:visible > p').last()).toHaveText('son', { timeout: 90000 });
  const openMs = Date.now() - opening;

  await typeZ(null);
  const saving = Date.now();
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('save-file');
  });
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 90000 });
  const saveMs = Date.now() - saving;

  expect(fs.readFileSync(file, 'utf-8') === src.replace(/son\n$/, 'sonZ\n'), 'only the edited block changed').toBe(true);
  expect.soft(openMs, 'time to open').toBeLessThan(4000);
  expect.soft(saveMs, 'time to save').toBeLessThan(4000);
  expect(fallbacks).toEqual([]);
});
