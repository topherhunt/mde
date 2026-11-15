import { test, expect } from '@playwright/test';
import { launchApp } from './electron-helpers';
import { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// Plain-text files open in a literal editor: what is saved is exactly what was loaded, plus the
// user's own edits -- no whitespace, line-ending, or formatting cleanup.

let app: ElectronApplication;
let page: Page;
let tmpDirs: string[] = [];
// The "Show hidden files" value to put back, since the setting persists in this worker's mde-state.json.
let hiddenToRestore: boolean | null = null;

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  tmpDirs.push(dir);
  return dir;
}

test.afterEach(async () => {
  if (app) {
    if (hiddenToRestore !== null) await page.evaluate((v) => window.mde.setShowHiddenFiles(v), hiddenToRestore);
    await app.close();
  }
  hiddenToRestore = null;
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

async function showHiddenFiles() {
  hiddenToRestore = await page.evaluate(() => window.mde.getShowHiddenFiles());
  await page.evaluate(() => window.mde.setShowHiddenFiles(true));
}

async function send(channel: string, arg?: string) {
  await app.evaluate(({ BrowserWindow }, a) => {
    BrowserWindow.getAllWindows()[0].webContents.send(a.channel, a.arg);
  }, { channel, arg });
}

// Opens `name` holding `bytes` in a new tab and waits for the plain-text editor to show it. Names
// must be unique within a test, since the wait is on the active tab's name.
async function openPlainFile(name: string, bytes: string | Buffer): Promise<string> {
  const file = path.join(makeTmpDir(), name);
  fs.writeFileSync(file, bytes);
  await send('open-file', file);
  await expect(page.locator('.tab.active')).toContainText(name, { timeout: 5000 });
  await expect(cm()).toBeVisible({ timeout: 5000 });
  return file;
}

// Inactive tabs stay mounted but hidden.
const cm = () => page.locator('.qa-plaintext-editor:visible .cm-content');

async function save() {
  await send('save-file');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
}

const ROUND_TRIP_CASES: Record<string, string> = {
  'trailing whitespace and blank lines': 'line one   \n\t\n\n\nline two\t \n\n\n',
  'no final newline': 'alpha\nbeta',
  'tabs and indentation': '\tone\n\t\ttwo\n    four spaces\n',
  'CRLF line endings': 'first\r\nsecond\r\n\r\nthird\r\n',
  'lone CR line endings': 'first\rsecond\r',
  'mixed line endings': 'lf\ncrlf\r\nlf again\ncr\rend',
  'byte order mark and non-ASCII text': '﻿{ "name": "Zoë", "emoji": "🎉", "dash": "—" }\n',
  'markdown-looking text': '# not a heading\n* not   a list\n1) nor this\n\n> quote   \n',
};

test.describe('Plain-text files: literal round trip', () => {
  test(`saving after one edit changes only the edited byte (${Object.keys(ROUND_TRIP_CASES).join('; ')})`, async () => {
    ({ app, page } = await launchApp());
    for (const [i, [label, original]] of Object.entries(ROUND_TRIP_CASES).entries()) {
      const file = await openPlainFile(`sample-${i}.txt`, original);
      await cm().click();
      await page.keyboard.press('ControlOrMeta+Home');
      await page.keyboard.type('X');
      await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
      await save();
      // A BOM is a character of its own, so typing at the very start lands before it.
      expect(fs.readFileSync(file, 'utf-8'), label).toBe('X' + original);
    }
  });

  test('Enter on a CRLF line keeps every ending CRLF, mixed endings show their carriage returns, Tab inserts a literal tab, and undoing to the loaded text marks the buffer clean', async () => {
    ({ app, page } = await launchApp());

    const windows = await openPlainFile('windows.txt', 'one\r\ntwo\r\n');
    await cm().click();
    await page.keyboard.press('ControlOrMeta+Home');
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await page.keyboard.press('Enter');
    await page.keyboard.type('inserted');
    await save();
    expect(fs.readFileSync(windows, 'utf-8')).toBe('one!\r\ninserted\r\ntwo\r\n');

    await openPlainFile('mixed.txt', 'a\r\nb\nc\n');
    await expect(cm().locator('.cm-specialChar')).toHaveCount(1);

    const makefile = await openPlainFile('Makefile', 'build:\n');
    await cm().click();
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.press('Tab');
    await page.keyboard.type('make all');
    await save();
    expect(fs.readFileSync(makefile, 'utf-8')).toBe('build:\n\tmake all');

    await openPlainFile('notes.json', '{}\n');
    await cm().click();
    await page.keyboard.type('xy');
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
  });

  test('autosave writes the buffer literally', async () => {
    ({ app, page } = await launchApp());
    const wasOn = await page.evaluate(() => window.mde.getAutosave());
    try {
      await page.evaluate(() => window.mde.setAutosave(true));
      const file = await openPlainFile('config.yaml', 'key:   value   \r\n');
      await cm().click();
      await page.keyboard.press('ControlOrMeta+End');
      await page.keyboard.type('next: 1');
      await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
      expect(fs.readFileSync(file, 'utf-8')).toBe('key:   value   \r\nnext: 1');
    } finally {
      await page.evaluate((on) => window.mde.setAutosave(on), wasOn);
    }
  });
});

test('a non-UTF-8 file is refused with a toast; a plain-text file opens without the toolbar or rich editor, reloads a clean buffer on an outside change, opens its own search panel, and raises the conflict banner rather than overwrite an outside change to a dirty buffer', async () => {
  ({ app, page } = await launchApp());

  const latin1 = path.join(makeTmpDir(), 'latin1.txt');
  const latin1Bytes = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
  fs.writeFileSync(latin1, latin1Bytes);
  await send('open-file', latin1);
  await expect(page.locator('.toast')).toContainText('latin1.txt is not UTF-8 text');
  await expect(page.locator('.tab')).toHaveCount(0);
  expect(fs.readFileSync(latin1)).toEqual(latin1Bytes);

  await openPlainFile('data.csv', 'a,b\n1,2\n');
  await expect(cm()).toContainText('1,2');
  await expect(page.locator('.tiptap')).toHaveCount(0);
  await expect(page.locator('.toolbar')).toHaveCount(0);
  await expect(page.locator('.qa-toolbar-expand')).toHaveCount(0);

  const log = await openPlainFile('log.log', 'first\n');
  fs.writeFileSync(log, 'first\nsecond  \n');
  await expect(cm()).toContainText('second', { timeout: 5000 });
  await expect(page.locator('.reload-notice')).toBeVisible();
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);

  await openPlainFile('page.html', '<p>needle</p>\n');
  await send('toggle-find');
  await expect(page.locator('.cm-panels:visible .cm-search')).toBeVisible();
  await expect(page.locator('.find-bar')).toHaveCount(0);

  const script = await openPlainFile('script.sh', 'echo hi\n');
  await cm().click();
  await page.keyboard.type('mine ');
  fs.writeFileSync(script, 'theirs\n');
  await expect(page.locator('.conflict-banner')).toBeVisible({ timeout: 5000 });
  await send('save-file');
  await expect(page.locator('.conflict-banner')).toBeVisible();
  expect(fs.readFileSync(script, 'utf-8')).toBe('theirs\n');
});

test('in the file explorer each file kind gets its own icon, openable non-Markdown files share one name color distinct from Markdown and unopenable files with a blue code icon and a gray-red document/image icon, only allowlisted dotfiles are listed with hidden files shown, and a plain-text file opens on click and offers no export', async () => {
  ({ app, page } = await launchApp());
  await showHiddenFiles();
  const dir = makeTmpDir();
  for (const name of ['notes.md', 'data.json', '.env', 'Dockerfile', 'report.pdf', 'letter.docx', 'photo.png', 'archive.zip', '.hidden', '.eslintrc']) {
    fs.writeFileSync(path.join(dir, name), '');
  }
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n');
  await send('open-project', dir);
  const row = (name: string) => page.locator('.tree-file').filter({ has: page.locator('.tree-name', { hasText: new RegExp(`^${name.replace('.', '\\.')}$`) }) });
  await expect(row('notes.md')).toBeVisible({ timeout: 5000 });

  await expect(row('notes.md').locator('.qa-tree-file-icon')).toHaveClass(/bi-markdown/);
  for (const name of ['data.json', '.gitignore', '.env', 'Dockerfile']) {
    await expect(row(name)).toHaveClass(/qa-tree-file-plaintext/);
    await expect(row(name).locator('.qa-tree-file-icon')).toHaveClass(/bi-code-slash/);
  }
  await expect(row('report.pdf').locator('.qa-tree-file-icon')).toHaveClass(/bi-file-earmark-pdf/);
  await expect(row('letter.docx').locator('.qa-tree-file-icon')).toHaveClass(/bi-file-earmark-word/);
  await expect(row('photo.png').locator('.qa-tree-file-icon')).toHaveClass(/bi-file-earmark-image/);
  await expect(row('photo.png')).not.toHaveClass(/tree-file-disabled/);
  await expect(row('archive.zip').locator('.qa-tree-file-icon')).not.toHaveClass(/bi-/);
  await expect(row('archive.zip')).toHaveClass(/tree-file-disabled/);

  const look = (name: string, part: '.tree-name' | '.qa-tree-file-icon') =>
    row(name).locator(part).evaluate(el => { const s = getComputedStyle(el); return `${s.color} ${s.opacity}`; });
  const name = Object.fromEntries(await Promise.all(['notes.md', 'data.json', 'report.pdf', 'letter.docx', 'photo.png', 'archive.zip'].map(async n => [n, await look(n, '.tree-name')])));
  expect(name['report.pdf']).toBe(name['data.json']);
  expect(name['letter.docx']).toBe(name['data.json']);
  expect(name['photo.png']).toBe(name['data.json']);
  expect(name['data.json']).not.toBe(name['notes.md']);
  expect(name['data.json']).not.toBe(name['archive.zip']);
  const icon = Object.fromEntries(await Promise.all(['notes.md', 'data.json', 'report.pdf', 'letter.docx', 'photo.png'].map(async n => [n, await look(n, '.qa-tree-file-icon')])));
  expect(icon['data.json']).not.toBe(icon['notes.md']);
  expect(icon['letter.docx']).toBe(icon['report.pdf']);
  expect(icon['photo.png']).toBe(icon['report.pdf']);
  expect(icon['report.pdf']).not.toBe(icon['data.json']);
  expect(icon['report.pdf']).not.toBe(icon['notes.md']);

  await expect(row('.hidden')).toHaveCount(0);
  await expect(row('.eslintrc')).toHaveCount(0);

  await row('.gitignore').click();
  await expect(cm()).toContainText('node_modules/', { timeout: 5000 });
  await row('.gitignore').click({ button: 'right' });
  await expect(page.locator('.qa-ctx-export-pdf')).toHaveCount(0);
  await expect(page.locator('.qa-ctx-export-docx')).toHaveCount(0);
});
