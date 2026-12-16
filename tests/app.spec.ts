import { test, expect } from '@playwright/test';
import { launchApp, fixturePath, clickMenuItem } from './electron-helpers';
import { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let app: ElectronApplication;
let page: Page;
let tmpDirs: string[] = [];

// Create a temp dir whose cleanup is deferred to afterEach -- AFTER the app
// closes. Deleting a temp dir while the app still holds an open file inside it
// hangs app.close() on Windows (the OS keeps the file/dir handle alive), so
// cleanup must happen post-close, never inline in the test body.
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  tmpDirs.push(dir);
  return dir;
}

// A 3-page PDF with bookmarks Intro -> p1, Methods -> p2, and Details (nested under Methods) -> p3.
function pdfWithBookmarks(): Buffer {
  const pageObj = (content: number) => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${content} 0 R >>`;
  const stream = (text: string) => { const s = `BT /F1 36 Tf 72 700 Td (${text}) Tj ET`; return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`; };
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R /Outlines 3 0 R >>',
    '<< /Type /Pages /Kids [8 0 R 9 0 R 10 0 R] /Count 3 >>',
    '<< /Type /Outlines /First 4 0 R /Last 5 0 R /Count 3 >>',
    '<< /Title (Intro) /Parent 3 0 R /Next 5 0 R /Dest [8 0 R /Fit] >>',
    '<< /Title (Methods) /Parent 3 0 R /Prev 4 0 R /First 6 0 R /Last 6 0 R /Count 1 /Dest [9 0 R /Fit] >>',
    '<< /Title (Details) /Parent 5 0 R /Dest [10 0 R /Fit] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    pageObj(11), pageObj(12), pageObj(13),
    stream('Intro page'), stream('Methods page'), stream('Details page'),
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

async function openFile(filePath: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, p) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', p);
  }, filePath);
}

async function openProject(root: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, r) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-project', r);
  }, root);
}

test.afterEach(async () => {
  if (app) {
    await app.close();
  }
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  tmpDirs = [];
});

// ---------------------------------------------------------------------------
// 1. App launch and basic layout
// ---------------------------------------------------------------------------

test.describe('App launch', () => {
  test('opens a window with the layout, an empty state, and the Files tab active beside Outline', async () => {
    ({ app, page } = await launchApp());

    await expect(page.locator('.app')).toBeVisible();
    await expect(page.locator('.sidebar')).toBeVisible();
    await expect(page.locator('.main-area')).toBeVisible();
    await expect(page.locator('.toolbar')).toBeVisible();

    await expect(page.locator('.empty-state')).toBeVisible();
    await expect(page.locator('.empty-state')).toContainText('Open a file');

    const filesTab = page.locator('.sidebar-tab[title="File Explorer"]');
    const outlineTab = page.locator('.sidebar-tab[title="Document Outline"]');
    await expect(filesTab).toBeVisible();
    await expect(outlineTab).toBeVisible();
    await expect(filesTab).toHaveClass(/active/);
  });
});

// ---------------------------------------------------------------------------
// 2. Opening files via IPC (simulates File > Open)
// ---------------------------------------------------------------------------

test.describe('File opening', () => {
  test('opens a markdown file in a tab and renders headings, code, links, lists, blockquotes, and rules', async () => {
    ({ app, page } = await launchApp());

    await openFile(fixturePath('sample.md'));

    await expect(page.locator('.tab')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.tab-name')).toContainText('sample.md');

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });
    await expect(editor).toContainText('Sample Document');
    await expect(editor).toContainText('bold');
    await expect(editor).toContainText('italic');

    await expect(editor.locator('h1')).toContainText('Sample Document');
    await expect(editor.locator('h2').first()).toContainText('Section One');
    await expect(editor.locator('h3')).toContainText('Subsection');

    const codeBlock = editor.locator('pre');
    await expect(codeBlock).toBeVisible();
    await expect(codeBlock).toContainText('function hello');

    const link = editor.locator('a[href="https://example.com"]');
    await expect(link).toBeVisible();
    await expect(link).toContainText('link');

    await expect(editor.locator('ul')).toBeVisible();
    await expect(editor.locator('ol')).toBeVisible();
    await expect(editor.locator('li').first()).toContainText('Item one');

    await expect(editor.locator('blockquote')).toContainText('This is a blockquote');
    await expect(editor.locator('hr')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// 3. Tab management
// ---------------------------------------------------------------------------

test.describe('Tabs', () => {
  test('opens files in separate tabs, switches between them, never duplicates one, and closes them', async () => {
    ({ app, page } = await launchApp());

    await openFile(fixturePath('test-project/doc1.md'));
    await expect(page.locator('.tab')).toHaveCount(1);
    await openFile(fixturePath('test-project/doc2.md'));
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab').nth(0)).toContainText('doc1.md');
    await expect(page.locator('.tab').nth(1)).toContainText('doc2.md');

    // The most recently opened tab is active; clicking another switches to it.
    await expect(page.locator('.tab.active')).toContainText('doc2.md');
    await page.locator('.tab').nth(0).click();
    await expect(page.locator('.tab.active')).toContainText('doc1.md');
    await expect(page.locator('.editor-tab-pane:visible .tiptap')).toContainText('Document One');

    await openFile(fixturePath('test-project/doc1.md'));
    await expect(page.locator('.tab')).toHaveCount(2);

    await page.locator('.tab-close').first().click();
    await page.locator('.tab-close').first().click();
    await expect(page.locator('.tab')).toHaveCount(0);
    await expect(page.locator('.empty-state')).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// 4. Editing and dirty state
// ---------------------------------------------------------------------------

test.describe('Editing', () => {
  test('undo never clears the loaded file, and typing then undoing toggles dirty state and the undo/redo buttons', async () => {
    ({ app, page } = await launchApp());

    await openFile(fixturePath('test-project/doc1.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toContainText('Document One', { timeout: 5000 });
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);

    // Cmd+Z right after opening must NOT undo the load itself.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+z');
    await expect(editor).toContainText('Document One');

    const undoBtn = page.locator('.toolbar-btn[data-tooltip*="Undo"]');
    const redoBtn = page.locator('.toolbar-btn[data-tooltip*="Redo"]');
    await expect(undoBtn).toBeDisabled();
    await expect(redoBtn).toBeDisabled();

    await editor.press('End');
    await editor.type(' extra');
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();
    await expect(undoBtn).toBeEnabled();

    // Undoing back to the loaded text is clean again.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
    await expect(redoBtn).toBeEnabled();
    await expect(undoBtn).toBeDisabled();
  });

  test('closing a tab left of the active one keeps the same file active, and saving it still writes and clears dirty', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const names = ['left.md', 'middle.md', 'right.md'];
    for (const [i, name] of names.entries()) {
      fs.copyFileSync(fixturePath('test-project/doc1.md'), path.join(tmpDir, name));
      await openFile(path.join(tmpDir, name));
      await expect(page.locator('.tab')).toHaveCount(i + 1);
    }

    await page.locator('.tab').nth(1).click();
    await expect(page.locator('.tab.active .tab-name')).toHaveText('middle.md');

    await page.locator('.tab').nth(0).locator('.tab-close').click();
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab.active .tab-name')).toHaveText('middle.md');

    const editor = page.locator('.tiptap:visible');
    await editor.click();
    await editor.press('End');
    await editor.type(' saved after close');
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('save-file');
    });

    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
    expect(fs.readFileSync(path.join(tmpDir, 'middle.md'), 'utf-8')).toContain('saved after close');
  });

  test('preserves existing relative links through a load/save round-trip', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'links.md');
    // Cover the variants that exposed the bug: a relative path starting with a
    // lowercase letter and containing a slash (was being stripped), plus ones
    // that survived (leading ./, ../, digit, bare filename) and an absolute URL.
    const original = [
      'See [canon](docs/foo/00-canon.md) for details.',
      '',
      'Also [howler](../client/Howler.md) and [self](./00-canon.md).',
      '',
      'Bare [file](report.md) and [site](https://example.com).',
      '',
    ].join('\n');
    fs.writeFileSync(tmpFile, original);

    await openFile(tmpFile);

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });

    // All five links should render as anchors (not collapse to plain text).
    await expect(editor.locator('a[href="docs/foo/00-canon.md"]')).toBeVisible();
    await expect(editor.locator('a[href="../client/Howler.md"]')).toBeVisible();
    await expect(editor.locator('a[href="./00-canon.md"]')).toBeVisible();
    await expect(editor.locator('a[href="report.md"]')).toBeVisible();
    await expect(editor.locator('a[href="https://example.com"]')).toBeVisible();

    // Make the doc dirty, then save.
    await editor.click();
    await editor.press('End');
    await editor.type(' edited');
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('save-file');
    });
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });

    // Every link must still be present in the saved Markdown.
    const content = fs.readFileSync(tmpFile, 'utf-8');
    expect(content).toContain('[canon](docs/foo/00-canon.md)');
    expect(content).toContain('[howler](../client/Howler.md)');
    expect(content).toContain('[self](./00-canon.md)');
    expect(content).toContain('[file](report.md)');
    expect(content).toContain('[site](https://example.com)');
  });
});

// ---------------------------------------------------------------------------
// 4b. Following relative links (Cmd/Ctrl+click)
// ---------------------------------------------------------------------------

test.describe('Following links', () => {
  // 'ControlOrMeta' = Meta on macOS, Control elsewhere -- matches the app's
  // handler, which follows a link on either metaKey or ctrlKey.
  const MOD = 'ControlOrMeta' as const;

  test('plain click places the cursor, Cmd+click on an external link goes to the browser, and on a relative link opens a tab', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'index.md'), 'Go to [the target](target.md) or [the site](https://example.com) now.\n');
    fs.writeFileSync(path.join(tmpDir, 'target.md'), '# Target Heading\n\nHello from the target.\n');

    await openFile(path.join(tmpDir, 'index.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.tab')).toHaveCount(1);

    // A plain click places the cursor for editing -- it must not open a tab.
    await editor.locator('a[href="target.md"]').click();
    await expect(page.locator('.tab')).toHaveCount(1);

    // External URLs route to the system browser (stubbed by launchApp), not a tab or the create dialog.
    await editor.locator('a[href="https://example.com"]').click({ modifiers: [MOD] });
    await expect.poll(() => app.evaluate(() => (globalThis as any).__openedExternal)).toEqual(['https://example.com']);
    await expect(page.locator('.tab')).toHaveCount(1);
    await expect(page.locator('.modal-dialog')).toHaveCount(0);

    await editor.locator('a[href="target.md"]').click({ modifiers: [MOD] });
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab').nth(1)).toContainText('target.md');
    // A second tab adds a second (hidden) .tiptap pane; assert against the visible one.
    await expect(page.locator('.tiptap:visible')).toContainText('Hello from the target');
  });

  test('Cmd+click resolves ../ and bare relative paths against the source file folder, not the project root', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.mkdirSync(path.join(tmpDir, 'sub'));
    fs.mkdirSync(path.join(tmpDir, 'notes'));
    // Two files named target.md: one at the project root, one beside index.md.
    // A bare link must follow CommonMark semantics and pick the sibling, even
    // though a project root is loaded.
    fs.writeFileSync(path.join(tmpDir, 'target.md'), '# Root\n\nFrom project root.\n');
    fs.writeFileSync(path.join(tmpDir, 'sub', 'target.md'), '# Sibling\n\nFrom current folder.\n');
    fs.writeFileSync(path.join(tmpDir, 'sub', 'index.md'), 'See [deep](../notes/deep.md) and bare [link](target.md) here.\n');
    fs.writeFileSync(path.join(tmpDir, 'notes', 'deep.md'), '# Deep\n\nResolved correctly.\n');

    await openProject(tmpDir);
    await openFile(path.join(tmpDir, 'sub', 'index.md'));

    const editor = page.locator('.tiptap:visible');
    await expect(editor).toBeVisible({ timeout: 5000 });

    await editor.locator('a[href="../notes/deep.md"]').click({ modifiers: [MOD] });
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab').nth(1)).toContainText('deep.md');
    await expect(page.locator('.tiptap:visible')).toContainText('Resolved correctly');

    await page.locator('.tab').nth(0).click();
    await page.locator('.tiptap:visible a[href="target.md"]').click({ modifiers: [MOD] });
    // deep.md was opened tentatively, so this replaces it.
    await expect(page.locator('.tab').nth(1)).toContainText('target.md');
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tiptap:visible')).toContainText('From current folder');
    await expect(page.locator('.tiptap:visible')).not.toContainText('From project root');
  });

  test('Cmd+click on a missing link offers to create the file: Cancel creates nothing, Create & Open does', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'index.md'), 'Start a [new note](new-note.md) or [another](nope.md) here.\n');

    await openFile(path.join(tmpDir, 'index.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });
    const dialog = page.locator('.modal-dialog');

    await editor.locator('a[href="nope.md"]').click({ modifiers: [MOD] });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.tab')).toHaveCount(1);
    expect(fs.existsSync(path.join(tmpDir, 'nope.md'))).toBe(false);

    await editor.locator('a[href="new-note.md"]').click({ modifiers: [MOD] });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("doesn");
    await expect(dialog).toContainText('new-note.md');
    expect(fs.existsSync(path.join(tmpDir, 'new-note.md'))).toBe(false);

    await dialog.getByRole('button', { name: 'Create & Open' }).click();
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab').nth(1)).toContainText('new-note.md');
    expect(fs.existsSync(path.join(tmpDir, 'new-note.md'))).toBe(true);
  });

  test('Cmd+click on a web page or a file MDE has no view for opens it in the default app, but never one that could run a program', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'index.md'), '[page](page.html) [sheet](data.xlsx) [cmd](run.command) [exe](tool) [gone](gone.htm)\n');
    fs.writeFileSync(path.join(tmpDir, 'page.html'), '<h1>Hi</h1>\n');
    fs.writeFileSync(path.join(tmpDir, 'data.xlsx'), 'not really a spreadsheet');
    fs.writeFileSync(path.join(tmpDir, 'run.command'), 'echo hi\n');
    fs.writeFileSync(path.join(tmpDir, 'tool'), 'echo hi\n');
    fs.chmodSync(path.join(tmpDir, 'tool'), 0o755);

    await openFile(path.join(tmpDir, 'index.md'));
    const editor = page.locator('.tiptap:visible');
    await expect(editor).toBeVisible({ timeout: 5000 });
    const openedPaths = () => app.evaluate(() => (globalThis as any).__openedPaths);

    await editor.locator('a[href="page.html"]').click({ modifiers: [MOD] });
    await editor.locator('a[href="data.xlsx"]').click({ modifiers: [MOD] });
    await expect.poll(openedPaths).toEqual([path.join(tmpDir, 'page.html'), path.join(tmpDir, 'data.xlsx')]);

    await editor.locator('a[href="run.command"]').click({ modifiers: [MOD] });
    await expect(page.locator('.toast', { hasText: 'run.command' })).toContainText('could run a program');
    await editor.locator('a[href="tool"]').click({ modifiers: [MOD] });
    await expect(page.locator('.toast', { hasText: 'tool:' })).toContainText('could run a program');

    // A missing target that would open externally is reported, not offered for creation.
    await editor.locator('a[href="gone.htm"]').click({ modifiers: [MOD] });
    await expect(page.locator('.toast', { hasText: 'gone.htm' })).toBeVisible();
    await expect(page.locator('.modal-dialog')).toHaveCount(0);

    expect(await openedPaths()).toHaveLength(2);
    await expect(page.locator('.tab')).toHaveCount(1);
  });

  // Distance from the scroller's top edge to the heading's top edge, in px.
  async function headingOffset(heading: string): Promise<number> {
    return page.evaluate((text) => {
      const scroller = document.querySelector('.editor-content') as HTMLElement;
      const h = [...scroller.querySelectorAll('h1, h2, h3')].find((el) => el.textContent === text) as HTMLElement;
      return h.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    }, heading);
  }

  const filler = Array.from({ length: 30 }, (_, i) => `Filler paragraph ${i}.`).join('\n\n');

  test('Cmd+click on an anchor smooth-scrolls to the heading with that GitHub slug, and says so when none matches', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(
      path.join(tmpDir, 'index.md'),
      `[second setup](#setup-1) and [news](#whats-new-in-v2) and [broken](#nowhere)\n\n## Setup\n\n${filler}\n\n## What's New in v2?\n\n${filler}\n\n## Setup\n\nThe second one.\n\n${filler}\n`,
    );

    await openFile(path.join(tmpDir, 'index.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });
    expect(await headingOffset("What's New in v2?")).toBeGreaterThan(500);

    // An instant jump fires one scroll event; an animated one fires many.
    await page.evaluate(() => {
      (window as any).__scrollEvents = 0;
      document.querySelector('.editor-content')!.addEventListener('scroll', () => (window as any).__scrollEvents++);
    });

    await editor.locator('a[href="#whats-new-in-v2"]').click({ modifiers: [MOD] });
    await expect.poll(() => headingOffset("What's New in v2?"), { timeout: 3000 }).toBeLessThan(40);
    expect(await page.evaluate(() => (window as any).__scrollEvents)).toBeGreaterThan(1);
    await expect(page.locator('.tab')).toHaveCount(1);

    await editor.locator('a[href="#setup-1"]').click({ modifiers: [MOD] });
    // The second "Setup" lands at the top; the first one is far above it.
    const setupOffsets = () => page.evaluate(() => {
      const scroller = document.querySelector('.editor-content') as HTMLElement;
      const setups = [...scroller.querySelectorAll('h2')].filter((el) => el.textContent === 'Setup');
      return setups.map((el) => el.getBoundingClientRect().top - scroller.getBoundingClientRect().top);
    });
    await expect.poll(async () => (await setupOffsets())[1], { timeout: 3000 }).toBeLessThan(40);
    expect((await setupOffsets())[0]).toBeLessThan(0);

    await editor.locator('a[href="#nowhere"]').click({ modifiers: [MOD] });
    await expect(page.locator('.toast')).toContainText('#nowhere');
    await expect(page.locator('.modal-dialog')).toHaveCount(0);
  });

  test('Cmd+click on an anchor into a folded section unfolds it and scrolls there', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'index.md'), `[inner](#inner)\n\n## Outer\n\n${filler}\n\n### Inner\n\nInner body.\n\n${filler}\n\n## After\n`);

    await openFile(path.join(tmpDir, 'index.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });

    await editor.locator('h2', { hasText: 'Outer' }).click();
    await page.waitForTimeout(150);
    await page.keyboard.press(`${MOD}+.`);
    const inner = editor.locator('h3', { hasText: 'Inner' });
    await expect(inner).toBeHidden();

    await editor.locator('a[href="#inner"]').click({ modifiers: [MOD] });

    await expect(inner).toBeVisible();
    await expect.poll(() => headingOffset('Inner'), { timeout: 3000 }).toBeLessThan(40);
  });

  test('a plain click on the link preview URL follows web, anchor and relative links', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(
      path.join(tmpDir, 'index.md'),
      `[the site](https://example.com) and [later](#later) and [the target](target.md)\n\n${filler}\n\n## Later\n\n${filler}\n`,
    );
    fs.writeFileSync(path.join(tmpDir, 'target.md'), '# Target\n\nHello from the target.\n');

    await openFile(path.join(tmpDir, 'index.md'));

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });
    const previewUrl = page.locator('.qa-link-preview-url');

    await editor.locator('a[href="https://example.com"]').click();
    await expect(previewUrl).toHaveText('https://example.com');
    await previewUrl.click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).__openedExternal)).toEqual(['https://example.com']);

    await editor.locator('a[href="#later"]').click();
    await expect(previewUrl).toHaveText('#later');
    await previewUrl.click();
    await expect.poll(() => headingOffset('Later'), { timeout: 3000 }).toBeLessThan(40);

    await editor.locator('a[href="target.md"]').click();
    await expect(previewUrl).toHaveText('target.md');
    await expect(page.locator('.tab')).toHaveCount(1);
    await previewUrl.click();
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tiptap:visible')).toContainText('Hello from the target');
  });

  test('a followed link opens tentatively, like a sidebar click: it replaces a tentative source tab and adds a tab beside a fixed one', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'a.md'), 'Go to [b](b.md).\n');
    fs.writeFileSync(path.join(tmpDir, 'b.md'), 'Go to [c](c.md).\n');
    // Longer link text: a click on a one-letter link can land past its end, outside the mark.
    fs.writeFileSync(path.join(tmpDir, 'c.md'), 'Go to [the last page](d.md).\n');
    fs.writeFileSync(path.join(tmpDir, 'd.md'), 'The end.\n');
    await openProject(tmpDir);

    // A single sidebar click opens a.md tentatively; following its link replaces it.
    await page.locator('.sidebar .tree-name').filter({ hasText: /^a\.md$/ }).click();
    await expect(page.locator('.tab.active.tentative')).toContainText('a.md');
    await page.locator('.tiptap:visible a[href="b.md"]').click({ modifiers: [MOD] });
    await expect(page.locator('.tab')).toHaveCount(1);
    await expect(page.locator('.tab.active.tentative')).toContainText('b.md');

    // Once the tab is fixed, a followed link opens beside it, tentatively.
    await page.locator('.tab.active').dblclick();
    await expect(page.locator('.tab.tentative')).toHaveCount(0);
    await page.locator('.tiptap:visible a[href="c.md"]').click({ modifiers: [MOD] });
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab').nth(0)).toContainText('b.md');
    await expect(page.locator('.tab.active.tentative')).toContainText('c.md');

    // The link pop-up follows the same rule: tentative c.md is replaced by d.md.
    await page.locator('.tiptap:visible a[href="d.md"]').click();
    await page.locator('.qa-link-preview-url').click();
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(page.locator('.tab.active.tentative')).toContainText('d.md');
    await expect(page.locator('.tiptap:visible')).toContainText('The end.');
  });
});

// ---------------------------------------------------------------------------
// 5. Toolbar
// ---------------------------------------------------------------------------

test.describe('Toolbar', () => {
  test('the toolbar shows for an open file with shortcut tooltips, bolds the selection, and changes the heading level', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'toolbar-test.md');
    fs.writeFileSync(tmpFile, '# Test\n\nSome plain text here.\n\nJust a paragraph.\n');

    await openFile(tmpFile);

    await expect(page.locator('.toolbar-select')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.toolbar')).toBeVisible();
    await expect(page.locator('.toolbar-btn').first()).toBeVisible();

    // The bold button advertises the shortcut via a data-tooltip (styled, not native title).
    const boldTooltip = await page.locator('.toolbar-btn[data-tooltip*="Bold"]').getAttribute('data-tooltip');
    expect(boldTooltip).toMatch(/Cmd|Ctrl/);
    expect(boldTooltip).toContain('B');
    await expect(page.locator('.toolbar-btn[title]')).toHaveCount(0);

    const editor = page.locator('.tiptap');
    await editor.locator('p', { hasText: 'Just a paragraph' }).click();
    await page.waitForTimeout(150);
    await page.locator('.toolbar-select').selectOption('2');
    await expect(editor.locator('h2')).toHaveText('Just a paragraph.');

    await editor.locator('p').first().click();
    await page.keyboard.press('ControlOrMeta+a');
    const boldBtn = page.locator('.toolbar-btn[data-tooltip*="Bold"]');
    await boldBtn.click();
    await expect(boldBtn).toHaveClass(/active/);
  });

  // Visibility persists in the worker's shared mde-state.json, so the test must show
  // the toolbar again or later toolbar tests in the same worker fail.
  test('View > Toggle Toolbar and the collapse caret hide the toolbar, the expand button restores it, and the choice survives a relaunch', async () => {
    ({ app, page } = await launchApp());
    try {
      await openFile(fixturePath('sample.md'));
      await expect(page.locator('.toolbar-select')).toBeVisible({ timeout: 10000 });
      await expect(page.locator('.qa-toolbar-expand')).toHaveCount(0);

      const clickToggle = () => clickMenuItem(app, 'View', 'Toggle Toolbar');

      await clickToggle();
      await expect(page.locator('.toolbar')).toHaveCount(0);
      await expect(page.locator('.qa-toolbar-expand')).toBeVisible();

      await clickToggle();
      await expect(page.locator('.toolbar-select')).toBeVisible();
      await expect(page.locator('.qa-toolbar-expand')).toHaveCount(0);

      const editorTop = () => page.locator('.tiptap').evaluate(el => el.getBoundingClientRect().top);
      const toolbarHeight = await page.locator('.toolbar').evaluate(el => el.getBoundingClientRect().height);
      const topWithToolbar = await editorTop();

      await page.locator('.qa-toolbar-collapse').click();
      await expect(page.locator('.toolbar')).toHaveCount(0);
      await expect(page.locator('.qa-toolbar-expand')).toBeVisible();

      // The expand button floats over the text: it reclaims the toolbar's full height
      // and stays button-sized rather than stretching across the editor.
      expect(topWithToolbar - await editorTop()).toBeCloseTo(toolbarHeight, 0);
      const expandBox = (await page.locator('.qa-toolbar-expand').boundingBox())!;
      expect(expandBox.width).toBeLessThan(60);

      await app.close();
      ({ app, page } = await launchApp());
      await openFile(fixturePath('sample.md'));
      await expect(page.locator('.tiptap')).toBeVisible({ timeout: 10000 });
      await expect(page.locator('.qa-toolbar-expand')).toBeVisible();
      await expect(page.locator('.toolbar')).toHaveCount(0);

      await page.locator('.qa-toolbar-expand').click();
      await expect(page.locator('.toolbar-select')).toBeVisible();
      await expect(page.locator('.qa-toolbar-expand')).toHaveCount(0);
    } finally {
      await page.evaluate(() => window.mde.setToolbar(true));
    }
  });
});

// ---------------------------------------------------------------------------
// 6. Document outline
// ---------------------------------------------------------------------------

test.describe('Document outline', () => {
  test('with no project folder a file opens on the outline tab, which lists its headings and focuses the editor at a clicked one', async () => {
    ({ app, page } = await launchApp());

    // Explorer is the default before any file opens.
    await expect(page.locator('.sidebar-tab[title="File Explorer"]')).toHaveClass(/active/);

    await openFile(fixturePath('sample.md'));
    await expect(page.locator('.tiptap')).toBeVisible({ timeout: 5000 });

    await expect(page.locator('.sidebar-tab[title="Document Outline"]')).toHaveClass(/active/, { timeout: 5000 });
    await expect(page.locator('.outline-item')).not.toHaveCount(0, { timeout: 5000 });
    await expect(page.locator('.outline-h1')).toContainText('Sample Document');
    await expect(page.locator('.outline-h2').first()).toContainText('Section One');
    await expect(page.locator('.outline-h3')).toContainText('Subsection');

    await page.locator('.outline-item', { hasText: 'Section Two' }).click();
    await expect(page.locator('.tiptap')).toBeFocused();
  });
});

// ---------------------------------------------------------------------------
// 7. File explorer sidebar
// ---------------------------------------------------------------------------

test.describe('File explorer', () => {
  test('lists project files, clears the drop overlay when a drag leaves over a row, expands subfolders, and opens a clicked file', async () => {
    ({ app, page } = await launchApp());

    await openProject(fixturePath('test-project'));

    await expect(page.locator('.tree-root-header')).toBeVisible({ timeout: 5000 });
    const row = page.locator('.tree-file', { hasText: 'doc1.md' });
    await expect(row).toBeVisible();
    await expect(page.locator('.tree-file', { hasText: 'doc2.md' })).toBeVisible();

    // Replay what Chromium fires for a Finder drag that enters the window, crosses onto a
    // sidebar row, then leaves the window again without dropping.
    await row.evaluate((rowEl) => {
      const fire = (type: string, target: Element) => {
        const dt = new DataTransfer();
        dt.items.add(new File(['x'], 'x.md'));
        target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
      };
      fire('dragenter', document.body);
      fire('dragenter', rowEl);
      fire('dragleave', document.body);
    });
    await expect(page.locator('.drop-overlay')).toBeVisible();

    await row.evaluate((rowEl) => {
      const dt = new DataTransfer();
      dt.items.add(new File(['x'], 'x.md'));
      rowEl.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.locator('.drop-overlay')).toHaveCount(0);

    await page.locator('.tree-folder', { hasText: 'subfolder' }).click();
    await expect(page.locator('.tree-file', { hasText: 'nested.md' })).toBeVisible({ timeout: 5000 });

    await row.click();
    await expect(page.locator('.tab')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.tab')).toContainText('doc1.md');
    await expect(page.locator('.tiptap')).toContainText('Document One');
  });
});

// ---------------------------------------------------------------------------
// 8. Find and replace
// ---------------------------------------------------------------------------

test.describe('Find and replace', () => {
  test('Cmd+F opens a focused find bar, a search shows the match count, and Escape closes it', async () => {
    ({ app, page } = await launchApp());

    await openFile(fixturePath('sample.md'));
    await expect(page.locator('.tiptap')).toBeVisible({ timeout: 5000 });

    // Trigger find via IPC (simulates menu Cmd+F)
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('toggle-find');
    });

    await expect(page.locator('.find-bar')).toBeVisible();
    const searchInput = page.locator('.find-bar-input').first();
    await expect(searchInput).toBeFocused();

    await searchInput.fill('Section');
    const count = page.locator('.find-bar-count');
    await expect(count).not.toHaveText('', { timeout: 3000 });
    await expect(count).toContainText('/');

    await page.keyboard.press('Escape');
    await expect(page.locator('.find-bar')).toBeHidden();
  });

  test('cross-file Replace in All Files writes to disk through the guarded path', async () => {
    // FindBar's bulk replace now routes through writeFileIfUnchanged (the only write path).
    // This proves that swap still writes files on disk correctly.
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const fileA = path.join(tmpDir, 'a.md');
    const fileB = path.join(tmpDir, 'b.md');
    fs.writeFileSync(fileA, '# Doc A\n\nContains FINDME here.\n');
    fs.writeFileSync(fileB, '# Doc B\n\nAlso FINDME twice: FINDME.\n');

    // Set the project root, then open one file so the editor + FindBar are available.
    await openProject(tmpDir);
    await openFile(fileA);
    await expect(page.locator('.tiptap')).toContainText('Doc A', { timeout: 5000 });

    // Open find, switch to all-files mode, search.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('toggle-find');
    });
    await page.locator('button[title="Search all project files"]').click();
    await page.locator('input[placeholder="Find..."]').fill('FINDME');

    // Wait for the cross-file search to find matches (count shows "N in Mf").
    await expect(page.locator('.find-bar-count')).toContainText('in', { timeout: 5000 });

    // Enter a replacement and run Replace in All Files -> confirm.
    await page.locator('input[placeholder="Replace..."]').fill('REPLACED');
    await page.locator('button:has-text("Replace in All Files")').click();
    await page.locator('.find-bar-confirm-label').waitFor({ timeout: 3000 });
    await page.locator('.find-bar-btn.btn-primary').click();

    // Both files on disk must be rewritten with the replacement.
    await expect.poll(() => fs.readFileSync(fileA, 'utf-8'), { timeout: 5000 })
      .toBe('# Doc A\n\nContains REPLACED here.\n');
    await expect.poll(() => fs.readFileSync(fileB, 'utf-8'), { timeout: 5000 })
      .toBe('# Doc B\n\nAlso REPLACED twice: REPLACED.\n');
  });
});

// ---------------------------------------------------------------------------
// 9. File conflict detection
// ---------------------------------------------------------------------------

test.describe('File conflict detection', () => {
  test('a clean buffer silently reloads on every outside change, under a blue reload notice that overlays the editor and dismisses itself', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'notice.md');
    fs.writeFileSync(tmpFile, '# Original Content\n\nHello world.\n');

    await openFile(tmpFile);
    const editor = page.locator('.tiptap');
    await expect(editor).toContainText('Original Content', { timeout: 5000 });

    // Modify the file on disk and trigger file-changed by hand, since watcher timing varies.
    fs.writeFileSync(tmpFile, '# Updated Content\n\nChanged externally.\n');
    await app.evaluate(({ BrowserWindow }, filePath) => {
      BrowserWindow.getAllWindows()[0].webContents.send('file-changed', filePath);
    }, tmpFile);

    await expect(editor).toContainText('Updated Content', { timeout: 5000 });
    await expect(page.locator('.conflict-banner')).toBeHidden();
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);

    // The blue banner appears and names the file -- positive proof that live detection works.
    const notice = page.locator('.reload-notice');
    await expect(notice).toBeVisible({ timeout: 5000 });
    await expect(notice).toContainText('notice.md');

    // It overlays the editor rather than pushing the buffer down: the notice sits at
    // the very top of the editor area, above where the editor text begins.
    const noticeBox = await notice.boundingBox();
    const editorBox = await editor.boundingBox();
    expect(noticeBox!.y).toBeLessThan(editorBox!.y + 8);

    // A second external change also reloads silently rather than raising a conflict.
    fs.writeFileSync(tmpFile, '# Second Update\n\nChanged again.\n');
    await app.evaluate(({ BrowserWindow }, filePath) => {
      BrowserWindow.getAllWindows()[0].webContents.send('file-changed', filePath);
    }, tmpFile);

    await expect(editor).toContainText('Second Update', { timeout: 5000 });
    await expect(page.locator('.conflict-banner')).toBeHidden();
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);

    // And the notice auto-dismisses after ~5s, without any typing.
    await expect(notice).toBeHidden({ timeout: 8000 });
  });

  test('an outside change to a dirty buffer raises the conflict banner, and Reload from disk dismisses it', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'conflict.md');
    fs.writeFileSync(tmpFile, '# Original\n\nSome text.\n');

    await openFile(tmpFile);
    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });

    await editor.click();
    await editor.press('End');
    await editor.type(' my local changes');
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();

    fs.writeFileSync(tmpFile, '# Reloaded Content\n\nExternal edit.\n');
    await app.evaluate(({ BrowserWindow }, filePath) => {
      BrowserWindow.getAllWindows()[0].webContents.send('file-changed', filePath);
    }, tmpFile);

    await expect(page.locator('.conflict-banner')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.conflict-banner-text')).toContainText('modified on disk');
    await expect(page.locator('.conflict-btn-reload')).toBeVisible();
    await expect(page.locator('.conflict-btn-saveas')).toBeVisible();

    await page.locator('.conflict-btn-reload').click();

    await expect(page.locator('.conflict-banner')).toBeHidden({ timeout: 5000 });
    await expect(editor).toContainText('Reloaded Content');
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
  });

  test('save REFUSES to overwrite a file that changed on disk without a watcher event', async () => {
    // The bulletproof backstop: even if the file watcher misses an external change
    // entirely (no file-changed event fires), a save must NOT clobber the newer
    // on-disk version. It must detect the hash mismatch and raise the conflict banner.
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'guard.md');
    fs.writeFileSync(tmpFile, '# Original\n\nAs loaded.\n');

    await openFile(tmpFile);

    const editor = page.locator('.tiptap');
    await expect(editor).toContainText('As loaded', { timeout: 5000 });

    // Make local edits (dirty buffer).
    await editor.click();
    await editor.press('End');
    await editor.type(' plus my local edit');
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();

    // Someone else rewrites the file on disk -- and crucially we DO NOT send a
    // file-changed event, simulating a watcher that failed to notice.
    const externalContent = '# Someone Elses Important Work\n\nMust not be lost.\n';
    fs.writeFileSync(tmpFile, externalContent);

    // Attempt to save.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('save-file');
    });

    // The save must be refused: conflict banner appears, dirty dot remains.
    await expect(page.locator('.conflict-banner')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.tab-dirty-dot')).toBeVisible();

    // And the on-disk file must STILL be the external version, untouched.
    expect(fs.readFileSync(tmpFile, 'utf-8')).toBe(externalContent);
  });

  test('the real watcher reloads an atomic replace (write temp + rename), even after another window closed the same file', async () => {
    // Editors and Claude save atomically (write a temp file, then rename it over the
    // target). fs.watch on the file's inode dies on that rename; watching the directory
    // survives it. Watches are also shared by every window: if one window's unwatch drops
    // the file for all of them, the other window silently shows a stale buffer from then
    // on. No manual file-changed here -- this exercises the real watcher end to end.
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'shared.md');
    fs.writeFileSync(tmpFile, '# Before\n\nOriginal body.\n');

    await openFile(tmpFile);
    await expect(page.locator('.tiptap')).toContainText('Before', { timeout: 5000 });

    // A second window on the same folder, with the same file open.
    const secondWindowPromise = app.waitForEvent('window');
    await app.evaluate(({ app: electronApp }, dir) => {
      electronApp.emit('open-file', { preventDefault() {} }, dir);
    }, tmpDir);
    const page2 = await secondWindowPromise;
    await page2.waitForSelector('.app', { timeout: 10000 });
    const win2 = await app.browserWindow(page2);
    await win2.evaluate((w, filePath) => w.webContents.send('open-file', filePath), tmpFile);
    await expect(page2.locator('.tiptap')).toContainText('Before', { timeout: 5000 });

    // The second window closes its tab.
    await page2.locator('.tab-close').click();
    await expect(page2.locator('.tab')).toHaveCount(0);

    // Give the watcher a beat, then replace the file atomically.
    await page.waitForTimeout(300);
    const tmpNew = path.join(tmpDir, '.shared.md.tmp');
    fs.writeFileSync(tmpNew, '# After Atomic Replace\n\nRenamed into place.\n');
    fs.renameSync(tmpNew, tmpFile);

    await expect(page.locator('.tiptap')).toContainText('After Atomic Replace', { timeout: 10000 });
    await expect(page.locator('.conflict-banner')).toBeHidden();
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
    await expect(page.locator('.reload-notice')).toBeVisible({ timeout: 5000 });
  });
});

// ---------------------------------------------------------------------------
// 10. Markdown round-trip
// ---------------------------------------------------------------------------

test.describe('Markdown round-trip', () => {
  test('save preserves markdown structure', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'roundtrip.md');
    const original = '# Heading\n\nA paragraph with **bold** and *italic*.\n\n- List item\n';
    fs.writeFileSync(tmpFile, original);

    await openFile(tmpFile);

    const editor = page.locator('.tiptap');
    await expect(editor).toBeVisible({ timeout: 5000 });

    // Add a small change so we can save
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' appended');

    const saved = await saveAndRead(tmpFile);
    expect(saved).toContain('# Heading');
    expect(saved).toContain('**bold**');
    expect(saved).toContain('*italic*');
    expect(saved).toContain('appended');
  });

  test('an ordered list nested as the first block of a bullet item round-trips unchanged', async () => {
    ({ app, page } = await launchApp());
    const source = [
      '- Plan',
      '  - Header block',
      '  - 1. Regenwatervolume',
      '    - Algemeen',
      '    - Dakoppervlakte',
      '  - 2. Infiltratie',
      '       - Tuindelen',
      '  - Bijlage',
      '',
      'end',
    ].join('\n') + '\n';
    const tmpFile = await openMarkdown(source);
    const ed = page.locator('.tiptap');

    await expect(ed.locator('ul ul > li > ol[start="2"] > li > p')).toHaveText('Infiltratie');
    // CommonMark: `    - Algemeen` sits short of `1. `'s content column, so it is a sibling list
    // inside the same bullet item, not a child of the numbered one.
    await expect(ed.locator('ul ul > li > ol + ul > li')).toHaveText(['Algemeen', 'Dakoppervlakte']);
    await expect(ed.locator('ol[start="2"] > li > ul > li')).toHaveText('Tuindelen');

    await ed.locator('p').last().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');

    expect(await saveAndRead(tmpFile)).toBe(source.replace('end\n', 'end!\n'));
  });
});

// ---------------------------------------------------------------------------
// 11. PDF / DOCX import conversion
// ---------------------------------------------------------------------------

test.describe('Import conversion', () => {
  test('converts PDF and DOCX to markdown beside the source, leaving the source in place', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const pdfDst = path.join(tmpDir, 'sample.pdf');
    const docxDst = path.join(tmpDir, 'sample.docx');
    fs.copyFileSync(fixturePath('sample-20-page-pdf-a4-size.pdf'), pdfDst);
    fs.copyFileSync(fixturePath('sample-files.com-large-document.docx'), docxDst);

    for (const [src, ext] of [[pdfDst, 'pdf'], [docxDst, 'docx']]) {
      const result: any = await page.evaluate((fp: string) => (window as any).mde.convertImport(fp), src);

      expect(result).toHaveProperty('mdPath');
      expect(result.mdPath).toBe(path.join(tmpDir, `sample.${ext}.md`));
      expect(fs.existsSync(result.mdPath)).toBe(true);
      expect(fs.readFileSync(result.mdPath, 'utf-8').length).toBeGreaterThan(0);
      // The source is left exactly where it was -- no rename, no backup, no hiding.
      expect(fs.existsSync(src)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, `sample.bak.${ext}`))).toBe(false);
    }
  });

  test('clicking a DOCX opens a read-only preview with a convert bar, then converts it', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const docxDst = path.join(tmpDir, 'sample.docx');
    fs.copyFileSync(fixturePath('sample-files.com-large-document.docx'), docxDst);
    await openProject(tmpDir);

    await page.locator('.sidebar .tree-name').filter({ hasText: /^sample\.docx$/ }).click();

    const preview = page.locator('.qa-docx-preview');
    await expect(preview).toContainText('Sample Large Multi-Section Document', { timeout: 10000 });
    await expect(preview.locator('table').first()).toBeVisible();
    const bar = page.locator('.qa-import-bar');
    await expect(bar).toContainText('sample.docx.md');
    await expect(bar).toContainText('left untouched');
    await expect(bar).toContainText('formatting may be simplified');
    // No dialog any more, and the preview is not an editor.
    await expect(page.locator('.modal-backdrop')).toHaveCount(0);
    await expect(page.locator('.qa-import-preview .ProseMirror')).toHaveCount(0);
    await expect(page.locator('.tab.active')).toContainText('sample.docx');

    await bar.locator('.qa-convert').click();

    const mdPath = path.join(tmpDir, 'sample.docx.md');
    await expect.poll(() => fs.existsSync(mdPath), { timeout: 15000 }).toBe(true);
    await expect(page.locator('.tab.active')).toContainText('sample.docx.md', { timeout: 5000 });
    await expect(page.locator('.ProseMirror').last()).toContainText('Sample Large Multi-Section Document');
    expect(fs.existsSync(docxDst)).toBe(true);
  });

  // The page Chromium's PDF viewer shows most of, 0-based. Reads viewer internals, so a Chromium
  // upgrade that renames them fails here loudly rather than passing vacuously.
  const pdfViewerPage = () => {
    const viewer = page.frames().find((f) => f.url().startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'));
    return viewer ? viewer.evaluate(() => (document.querySelector('pdf-viewer') as any).viewport_.getMostVisiblePage()).catch(() => null) : null;
  };

  test('clicking a PDF shows it in the built-in viewer with its toolbar hidden, and the outline lists and jumps to its pages', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const pdfDst = path.join(tmpDir, 'sample.pdf');
    fs.copyFileSync(fixturePath('sample-20-page-pdf-a4-size.pdf'), pdfDst);
    await openProject(tmpDir);

    await page.locator('.sidebar .tree-name').filter({ hasText: /^sample\.pdf$/ }).click();

    const frame = page.locator('.qa-pdf-preview');
    await expect(frame).toBeAttached({ timeout: 5000 });
    await expect(page.locator('.qa-import-bar')).toContainText('sample.pdf.md');
    await expect(page.locator('.qa-import-bar .qa-convert')).toBeVisible();
    await expect(frame).toHaveAttribute('src', /#toolbar=0&navpanes=0$/);

    // The frame's URL serves the real bytes as a PDF...
    const src = await frame.getAttribute('src');
    const served = await page.evaluate(async (url: string) => {
      const res = await fetch(url);
      return { status: res.status, type: res.headers.get('content-type'), size: (await res.arrayBuffer()).byteLength };
    }, src!);
    expect(served).toEqual({ status: 200, type: 'application/pdf', size: fs.statSync(pdfDst).size });

    // ...and Chromium's PDF viewer (a built-in extension, framed inside ours) actually loaded for it.
    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(0);

    // The fixture has no bookmarks, so the outline falls back to one entry per page.
    await page.locator('[title="Document Outline"]').click();
    const items = page.locator('.qa-preview-outline .outline-item');
    await expect(items).toHaveCount(20, { timeout: 5000 });
    await expect(items.first()).toHaveText('Page 1');

    await items.filter({ hasText: /^Page 7$/ }).click();
    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(6);
    // Clicking the same entry again still jumps, after the reader has moved elsewhere.
    await items.filter({ hasText: /^Page 2$/ }).click();
    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(1);
    await items.filter({ hasText: /^Page 7$/ }).click();
    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(6);
  });

  test('the PDF preview outline lists bookmarks, nested, and jumps to their pages', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'marked.pdf'), pdfWithBookmarks());
    await openProject(tmpDir);
    await page.locator('.sidebar .tree-name').filter({ hasText: /^marked\.pdf$/ }).click();
    await page.locator('[title="Document Outline"]').click();

    const items = page.locator('.qa-preview-outline .outline-item');
    await expect(items).toHaveText(['Intro', 'Methods', 'Details'], { timeout: 10000 });
    await expect(items.nth(1)).toHaveClass(/outline-h1/);
    await expect(items.nth(2)).toHaveClass(/outline-h2/);

    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(0);
    await items.nth(2).click();
    await expect.poll(pdfViewerPage, { timeout: 10000 }).toBe(2);
    await expect(items.nth(2)).toHaveClass(/active/);
    await expect(page.locator('.qa-preview-outline .outline-item.active')).toHaveCount(1);
  });

  test('the DOCX preview outline lists its headings and scrolls to them, and the preview strips script links but keeps web links', async () => {
    ({ app, page } = await launchApp());

    const { Document, Packer, Paragraph, HeadingLevel, ExternalHyperlink, TextRun } = require('docx');
    const filler = Array.from({ length: 80 }, (_, i) => new Paragraph(`Filler paragraph ${i}.`));
    const outlined = new Document({ sections: [{ children: [
      new Paragraph({ text: 'Alpha Heading', heading: HeadingLevel.HEADING_1 }),
      ...filler,
      new Paragraph({ text: 'Beta Subheading', heading: HeadingLevel.HEADING_2 }),
      ...filler,
    ] }] });
    const link = (text: string, href: string) => new ExternalHyperlink({ link: href, children: [new TextRun(text)] });
    const linked = new Document({ sections: [{ children: [
      new Paragraph({ children: [link('evil link', 'javascript:document.title="pwned"')] }),
      new Paragraph({ children: [link('good link', 'https://example.com/')] }),
    ] }] });
    const tmpDir = makeTmpDir();
    fs.writeFileSync(path.join(tmpDir, 'outlined.docx'), await Packer.toBuffer(outlined));
    fs.writeFileSync(path.join(tmpDir, 'links.docx'), await Packer.toBuffer(linked));
    await openProject(tmpDir);
    await page.locator('.sidebar .tree-name').filter({ hasText: /^outlined\.docx$/ }).click();
    await page.locator('[title="Document Outline"]').click();

    const items = page.locator('.qa-preview-outline .outline-item');
    await expect(items).toHaveText(['Alpha Heading', 'Beta Subheading'], { timeout: 10000 });
    await expect(items.nth(1)).toHaveClass(/outline-h2/);

    const beta = page.locator('.qa-docx-preview h2', { hasText: 'Beta Subheading' });
    await expect(beta).not.toBeInViewport();
    await expect(items.nth(0)).toHaveClass(/active/);
    await items.nth(1).click();
    await expect(beta).toBeInViewport();
    await expect(items.nth(1)).toHaveClass(/active/);
    await expect(items.nth(0)).not.toHaveClass(/active/);

    // The highlight follows the reader's own scrolling, not just outline clicks.
    await page.locator('.qa-import-preview:visible .editor-content').evaluate((el) => { el.scrollTop = 0; });
    await expect(items.nth(0)).toHaveClass(/active/);
    await expect(items.nth(1)).not.toHaveClass(/active/);

    await page.locator('[title="File Explorer"]').click();
    await page.locator('.sidebar .tree-name').filter({ hasText: /^links\.docx$/ }).click();
    const preview = page.locator('.qa-docx-preview:visible');
    await expect(preview).toContainText('good link', { timeout: 10000 });
    await expect(preview.locator('a', { hasText: 'good link' })).toHaveAttribute('href', 'https://example.com/');
    // The script link keeps its text but loses its href, so clicking it runs nothing.
    await expect(preview).toContainText('evil link');
    expect(await preview.locator('a', { hasText: 'evil link' }).getAttribute('href')).toBeNull();
    await preview.getByText('evil link').click();
    expect(await page.title()).not.toBe('pwned');
  });

  test('the PDF preview is allowed by the dev server CSP', async () => {
    ({ app, page } = await launchApp());

    // `npm start` serves the renderer under forge.config.ts's devContentSecurityPolicy; the suite
    // loads file:// with no CSP at all. Send the real policy as a header so a frame-src that
    // omits mde-file: fails here rather than only in dev.
    const forgeConfig = fs.readFileSync(path.join(__dirname, '..', 'forge.config.ts'), 'utf-8');
    const csp = forgeConfig.match(/devContentSecurityPolicy:\s*"([^"]+)"/)![1];
    await app.evaluate(({ session }, policy) => {
      session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
        cb({ responseHeaders: details.resourceType === 'mainFrame'
          ? { ...details.responseHeaders, 'Content-Security-Policy': [policy] }
          : details.responseHeaders });
      });
    }, csp);
    await page.reload();

    const tmpDir = makeTmpDir();
    fs.copyFileSync(fixturePath('sample-20-page-pdf-a4-size.pdf'), path.join(tmpDir, 'sample.pdf'));
    await openProject(tmpDir);
    await page.locator('.sidebar .tree-name').filter({ hasText: /^sample\.pdf$/ }).click();

    await expect.poll(() => page.frames().some((f) => f.url().startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/')),
      { timeout: 10000 }).toBe(true);
  });

  test('an already-converted file stays listed, its preview opens the existing Markdown, and "Convert again" writes a numbered copy', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const docxDst = path.join(tmpDir, 'sample.docx');
    fs.copyFileSync(fixturePath('sample-files.com-large-document.docx'), docxDst);
    const existingMd = path.join(tmpDir, 'sample.docx.md');
    fs.writeFileSync(existingMd, '# Already converted\n\nEdited by hand.\n');
    await openProject(tmpDir);

    // The source stays listed under its own name beside its conversion.
    const names = page.locator('.sidebar .tree-name');
    await expect(names.filter({ hasText: /^sample\.docx\.md$/ })).toHaveCount(1, { timeout: 5000 });
    await expect(names.filter({ hasText: /^sample\.docx$/ })).toHaveCount(1);

    await names.filter({ hasText: /^sample\.docx$/ }).click();

    const bar = page.locator('.qa-import-bar');
    await expect(bar.locator('.qa-open-existing')).toBeVisible({ timeout: 5000 });
    await expect(bar).toContainText('Already converted');
    await expect(bar.locator('.qa-convert')).toHaveCount(0);

    await bar.locator('.qa-open-existing').click();

    // Opens the existing Markdown, with its hand edits intact -- nothing reconverted.
    await expect(page.locator('.ProseMirror').last()).toContainText('Edited by hand', { timeout: 5000 });
    expect(fs.readFileSync(existingMd, 'utf-8')).toContain('Edited by hand');
    const secondMd = path.join(tmpDir, 'sample.docx.2.md');
    expect(fs.existsSync(secondMd)).toBe(false);

    await names.filter({ hasText: /^sample\.docx$/ }).click();
    await page.locator('.qa-import-bar .qa-reconvert').click();
    await expect.poll(() => fs.existsSync(secondMd), { timeout: 15000 }).toBe(true);

    // The hand-edited original is untouched, and the new copy holds real converted text.
    expect(fs.readFileSync(existingMd, 'utf-8')).toBe('# Already converted\n\nEdited by hand.\n');
    expect(fs.readFileSync(secondMd, 'utf-8').length).toBeGreaterThan(100);
    expect(fs.existsSync(docxDst)).toBe(true);

    // A third conversion numbers upward rather than reusing .2.
    const third: any = await page.evaluate(
      (fp: string) => (window as any).mde.convertImport(fp, { newCopy: true }),
      docxDst
    );
    expect(third.mdPath).toBe(path.join(tmpDir, 'sample.docx.3.md'));
  });
});

// ---------------------------------------------------------------------------
// 12. Todo lists
// ---------------------------------------------------------------------------

test.describe('Todo lists', () => {
  test('cycling a selection saves with no blank lines between items, and the Todo toolbar button turns a line into a task', async () => {
    ({ app, page } = await launchApp());

    const tmpFile = await openMarkdown('# Todo\n\n- alpha\n- beta\n- gamma\n- delta\n\nSome text.\n', 'cycle-gaps.md');
    const editor = page.locator('.tiptap');

    // Select beta+gamma via mouse drag and cycle a few times
    const betaP = editor.locator('li:nth-child(2) p');
    const gammaP = editor.locator('li:nth-child(3) p');
    const betaBox = await betaP.boundingBox();
    const gammaBox = await gammaP.boundingBox();
    await page.mouse.move(betaBox!.x + 2, betaBox!.y + betaBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(gammaBox!.x + gammaBox!.width - 2, gammaBox!.y + gammaBox!.height / 2);
    await page.mouse.up();
    await page.waitForTimeout(100);

    // Cycle: bullet -> unchecked -> checked -> bullet
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(100);
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(100);
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(200);

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('save-file');
    });
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });

    // Wait for the save to actually hit disk. The dirty-dot already cleared
    // because the 3x cycle reverted items to their original bullet state, so
    // it can't gate the write -- poll the file to avoid racing writeFile's
    // truncate-then-write window (which would read an empty string).
    await expect.poll(() => fs.readFileSync(tmpFile, 'utf-8')).toContain('- alpha');

    const saved = fs.readFileSync(tmpFile, 'utf-8');
    expect(saved).not.toMatch(/^- .+\n\n+- /m);
    expect(saved).toContain('- beta');
    expect(saved).toContain('- gamma');
    expect(saved).toContain('- delta');

    await editor.locator('p', { hasText: 'Some text.' }).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('My task');
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await page.locator('.toolbar-btn[data-tooltip*="Todo"]').click();

    await expect(editor.locator('li[data-checked]')).toHaveCount(1);
    await expect(editor.locator('li[data-checked]')).toHaveText('My task');
  });

  test('flat and nested mixed bullet and task items render without spurious checkboxes and round-trip through save', async () => {
    ({ app, page } = await launchApp());

    const flatFile = await openMarkdown('- one\n- [ ] two\n- three\n- [x] four\n- five\n', 'mixed.md');
    let editor = page.locator('.tiptap:visible');

    const bulletItems = editor.locator('li:not([data-checked])');
    await expect(bulletItems).toHaveText(['one', 'three', 'five']);
    const taskItems = editor.locator('li[data-checked]');
    await expect(taskItems).toHaveText(['two', 'four']);
    await expect(taskItems.nth(0)).toHaveAttribute('data-checked', 'false');
    await expect(taskItems.nth(1)).toHaveAttribute('data-checked', 'true');
    // All items should be in a single <ul> (no list splitting)
    await expect(editor.locator('ul')).toHaveCount(1);

    await editor.click();
    await page.keyboard.type(' ');
    let saved = await saveAndRead(flatFile);
    expect(saved).toContain('- one');
    expect(saved).toContain('- [ ] two');
    expect(saved).toContain('- three');
    expect(saved).toContain('- [x] four');
    expect(saved).toContain('- five');
    // No blank lines between adjacent list items
    expect(saved).not.toMatch(/^- .+\n\n- /m);

    const nestedFile = await openMarkdown('- foo\n- [ ] bar\n  - baz\n  - [x] done\n- plain\n', 'nested.md');
    editor = page.locator('.tiptap:visible');
    await expect(editor).toContainText('baz');
    await expect(editor).toContainText('done');
    await expect(editor.locator('li[data-checked="false"]')).toHaveText(/^bar/);
    await expect(editor.locator('li[data-checked="true"]')).toHaveText('done');
    await expect(editor.locator('li[data-checked]')).toHaveCount(2);
    await expect(editor.locator('ul ul')).toHaveCount(1);

    await editor.click();
    await page.keyboard.type(' ');
    saved = await saveAndRead(nestedFile);
    expect(saved).toContain('- foo');
    expect(saved).toContain('- [ ] bar');
    expect(saved).toContain('  - baz');
    expect(saved).toContain('  - [x] done');
    expect(saved).toContain('- plain');
  });

  test('copying one list item omits the hyphen, several keep theirs', { tag: '@clipboard' }, async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('- alpha\n- beta\n- gamma\n', 'copy.md');
    const editor = page.locator('.tiptap');

    const betaLi = editor.locator('li', { hasText: 'beta' });
    await betaLi.click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');

    const clipSingle = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipSingle.trim()).toBe('beta');

    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');

    const clipMulti = await page.evaluate(() => navigator.clipboard.readText());
    expect(clipMulti).toBe('- alpha\n- beta\n- gamma');
  });
});

// ---------------------------------------------------------------------------
// 13. Keyboard Shortcuts help page
// ---------------------------------------------------------------------------

test.describe('Keyboard Shortcuts', () => {
  test('the empty-state link and the Help menu open a read-only shortcuts tab with no toolbar', async () => {
    ({ app, page } = await launchApp());

    const link = page.locator('.empty-state-link');
    await expect(link).toBeVisible();
    await expect(link).toContainText('Keyboard Shortcuts');
    await link.click();

    const activeTab = page.locator('.tab.active');
    await expect(activeTab.locator('.tab-name')).toContainText('Keyboard Shortcuts', { timeout: 5000 });
    // The shortcuts doc is authored with macOS key names; the app maps Cmd -> Ctrl
    // for Windows/Linux, so assert against the label for the current platform.
    const modLabel = process.platform === 'darwin' ? 'Cmd' : 'Ctrl';
    const editor = page.locator('.tiptap:visible');
    await expect(editor).toContainText(`${modLabel} + O`);
    await expect(editor).toContainText('Bold');
    await expect(page.locator('.toolbar')).toBeHidden();
    // Transparent caret (read-only CSS class applied)
    await expect(page.locator('.editor-readonly')).toBeVisible();

    await openFile(fixturePath('sample.md'));
    await expect(page.locator('.toolbar')).toBeVisible({ timeout: 5000 });

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('show-keyboard-shortcuts');
    });
    await expect(activeTab).toContainText('Keyboard Shortcuts', { timeout: 5000 });
    await expect(page.locator('.toolbar')).toBeHidden();
  });
});

// ---------------------------------------------------------------------------
// 14. Markdown special characters
// ---------------------------------------------------------------------------

test.describe('Markdown special characters', () => {
  test('angle brackets and special chars survive round-trip', async () => {
    ({ app, page } = await launchApp());

    const tmpFile = await openMarkdown('# Comparisons\n\nApples > oranges.\n\nUse <div> tags carefully.\n\n3 < 5 is true.\n', 'special.md');
    const editor = page.locator('.tiptap');
    await expect(editor).toContainText('Apples > oranges');

    // Make a trivial edit so we can save
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' ');

    const saved = await saveAndRead(tmpFile);
    expect(saved).toContain('Apples > oranges');
    expect(saved).toContain('<div>');
    expect(saved).toContain('3 < 5');
    // Must NOT contain HTML entities
    expect(saved).not.toContain('&gt;');
    expect(saved).not.toContain('&lt;');
  });
});

// ---------------------------------------------------------------------------
// 15. List keyboard interactions
// ---------------------------------------------------------------------------

test.describe('List keyboard interactions', () => {
  test('Tab indents list items and stays in editor at max depth', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('- Alpha\n- Beta\n- Gamma\n', 'list.md');
    const editor = page.locator('.tiptap');

    await editor.locator('p', { hasText: 'Beta' }).click();
    // Confirm we can type here
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    await expect(editor).toContainText('Beta!');

    await page.keyboard.press('Tab');
    await expect(editor.locator('ul ul')).toBeVisible({ timeout: 2000 });

    // More Tabs at max nesting -- must not lose focus
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await page.keyboard.type('X');
    await expect(editor).toContainText('Beta!X');

    await page.keyboard.press('Shift+Tab');
    await expect(editor).toContainText('Beta!X');
  });

  test('Cmd+Enter cycles bullet, unchecked task, checked task', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('A plain paragraph.\n', 'cycle.md');
    const editor = page.locator('.tiptap');
    await editor.locator('p', { hasText: 'plain paragraph' }).click();

    // 1st Cmd+Enter: paragraph -> bullet list
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(editor.locator('li:not([data-checked])')).toBeVisible();

    // 2nd Cmd+Enter: bullet -> unchecked task
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(200);
    await expect(editor.locator('li[data-checked="false"]')).toBeVisible();

    // 3rd Cmd+Enter: unchecked -> checked
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(200);
    await expect(editor.locator('li[data-checked="true"]')).toBeVisible();

    // 4th Cmd+Enter: checked -> bullet (NOT paragraph)
    await page.keyboard.press('ControlOrMeta+Enter');
    await expect(editor.locator('li:not([data-checked])')).toBeVisible();
    await expect(editor.locator('li[data-checked]')).toHaveCount(0);
  });

  test('Cmd+Enter on a select-all converts every item uniformly from the first item\'s state, keeping the selection', async () => {
    ({ app, page } = await launchApp());

    // Each list starts from a different first-item state; the whole selection follows it.
    const cases: { name: string; md: string; steps: string[] }[] = [
      // Mixed bullet + task, first unchecked: -> checked -> bullet -> unchecked.
      { name: 'mixed.md', md: '- [ ] task item\n- bullet item\n', steps: ['true', 'none', 'false'] },
      // Mixed checked + unchecked tasks, first unchecked.
      { name: 'mixed3.md', md: '- [ ] alpha\n- [x] beta\n- [ ] gamma\n', steps: ['true', 'none', 'false'] },
      // All bullets: -> unchecked -> checked -> bullet.
      { name: 'multi.md', md: '- one\n- two\n- three\n', steps: ['false', 'true', 'none'] },
    ];

    for (const { name, md, steps } of cases) {
      await openMarkdown(md, name);
      const editor = page.locator('.tiptap:visible');
      const itemCount = md.trim().split('\n').length;

      // Cmd+A reliably creates a ProseMirror AllSelection; later presses do NOT re-select.
      await editor.click();
      await page.keyboard.press('ControlOrMeta+a');
      for (const state of steps) {
        await page.keyboard.press('ControlOrMeta+Enter');
        await page.waitForTimeout(200);
        if (state === 'none') {
          await expect(editor.locator('li[data-checked]'), name).toHaveCount(0);
          await expect(editor.locator('li'), name).toHaveCount(itemCount);
        } else {
          await expect(editor.locator(`li[data-checked="${state}"]`), name).toHaveCount(itemCount);
        }
      }
    }
  });

  test('Cmd+Enter on partial selection only converts selected items, not entire list', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('- alpha\n- beta\n- gamma\n- delta\n', 'partial.md');
    const editor = page.locator('.tiptap');

    // Select only "beta" and "gamma" by mouse drag
    const betaP = editor.locator('li:nth-child(2) p');
    const gammaP = editor.locator('li:nth-child(3) p');
    const betaBox = await betaP.boundingBox();
    const gammaBox = await gammaP.boundingBox();
    await page.mouse.move(betaBox!.x + 2, betaBox!.y + betaBox!.height / 2);
    await page.mouse.down();
    await page.mouse.move(gammaBox!.x + gammaBox!.width - 2, gammaBox!.y + gammaBox!.height / 2);
    await page.mouse.up();
    await page.waitForTimeout(100);

    // Cmd+Enter: only beta+gamma should become unchecked tasks
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(200);

    await expect(editor.locator('li[data-checked]')).toHaveText(['beta', 'gamma']);
    await expect(editor.locator('li:not([data-checked])')).toHaveCount(2);
    // All items stay in one <ul> (no list splitting)
    await expect(editor.locator('ul')).toHaveCount(1);

    // Cmd+Enter again (selection preserved): unchecked -> checked
    await page.keyboard.press('ControlOrMeta+Enter');
    await page.waitForTimeout(200);

    await expect(editor.locator('li[data-checked="true"]')).toHaveCount(2);
    await expect(editor.locator('li:not([data-checked])')).toHaveCount(2);
  });
});

// ---------------------------------------------------------------------------
// Move block (Cmd+Alt+Up/Down)
// ---------------------------------------------------------------------------

test.describe('Move block', () => {
  test('Cmd+Alt+Down moves a paragraph below the next one, and Cmd+Alt+Up moves a list item above its sibling', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('First paragraph\n\nSecond paragraph\n\nThird paragraph\n\n- Apple\n- Banana\n- Cherry\n', 'move.md');
    const editor = page.locator('.tiptap');

    await editor.locator('p').first().click();
    await page.waitForTimeout(100);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(editor.locator(':scope > p').filter({ hasText: /\S/ })).toHaveText(['Second paragraph', 'First paragraph', 'Third paragraph']);

    await editor.locator('li:nth-child(2) p').click();
    await page.waitForTimeout(100);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect(editor.locator('li')).toHaveText(['Banana', 'Apple', 'Cherry']);
  });
});

// ---------------------------------------------------------------------------
// Scroll position preservation
// ---------------------------------------------------------------------------

test.describe('Scroll position', () => {
  test('switching tabs preserves scroll position', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const longContent = Array.from({ length: 100 }, (_, i) => `## Heading ${i}\n\nParagraph ${i} content.\n`).join('\n');
    const file1 = path.join(tmpDir, 'long.md');
    const file2 = path.join(tmpDir, 'short.md');
    fs.writeFileSync(file1, longContent);
    fs.writeFileSync(file2, '# Short file\n\nJust some text.\n');

    await openFile(file1);
    await expect(page.locator('.tiptap')).toContainText('Heading 0', { timeout: 5000 });

    // The scroll listener is attached in a requestAnimationFrame; rAF callbacks run in order, so
    // once this one fires, a scroll is recorded.
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)));
    const activeScroller = page.locator('.editor-tab-pane[style*="flex"] .editor-content');
    await activeScroller.evaluate((el) => { el.scrollTop = 500; });
    expect(await activeScroller.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(400);

    await openFile(file2);
    await expect(page.locator('.tab.active')).toContainText('short.md', { timeout: 5000 });

    await page.locator('.tab').first().click();
    await expect.poll(() => activeScroller.evaluate((el) => el.scrollTop)).toBeGreaterThanOrEqual(400);
  });
});

// ---------------------------------------------------------------------------
// Context menu features
// ---------------------------------------------------------------------------

test.describe('Context menu', () => {
  test('a folder offers New File and New Folder, a file offers Rename, Delete and Copy Relative Path instead, and Esc dismisses it', async () => {
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    fs.mkdirSync(path.join(tmpDir, 'subfolder'));
    fs.writeFileSync(path.join(tmpDir, 'test.md'), '# Test\n');
    await openProject(tmpDir);

    const item = (text: string) => page.locator('.ctx-menu-item').filter({ hasText: text });

    await expect(page.locator('.tree-folder')).toContainText('subfolder', { timeout: 5000 });
    await page.locator('.tree-folder').filter({ hasText: 'subfolder' }).click({ button: 'right' });
    await expect(item('New File')).toBeVisible();
    await expect(item('New Folder')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu')).not.toBeVisible();

    await page.locator('.tree-file').filter({ hasText: 'test.md' }).click({ button: 'right' });
    await expect(page.locator('.ctx-menu')).toBeVisible();
    await expect(item('New File')).not.toBeVisible();
    await expect(item('New Folder')).not.toBeVisible();
    // Since a project folder is set, a real "Copy Relative Path" -- not the "Copy File Name" fallback.
    await expect(item('Rename')).toBeVisible();
    await expect(item('Delete')).toBeVisible();
    await expect(item('Copy Relative Path')).toBeVisible();
    await expect(item('Copy File Name')).toHaveCount(0);

    await page.keyboard.press('Escape');
    await expect(page.locator('.ctx-menu')).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Click-based code folding (gray hover caret)
// ---------------------------------------------------------------------------

test.describe('Click-based code folding', () => {
  test('hovering a leaf item shows no caret, but a parent item shows a gray caret that folds on click', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('# List\n\n- Parent item\n    - Child item\n- Sibling\n', 'list.md');
    const editor = page.locator('.tiptap');

    // No caret until we hover a foldable item.
    await expect(page.locator('.fold-caret')).toHaveCount(0);

    // "Sibling" is a leaf item (no children) -> hovering it must not show a caret.
    await editor.locator('li', { hasText: 'Sibling' }).locator('> p').first().hover();
    await page.waitForTimeout(200);
    await expect(page.locator('.fold-caret')).toHaveCount(0);

    await editor.locator('li', { hasText: 'Parent item' }).locator('> p').first().hover();
    const caret = page.locator('.fold-caret');
    await expect(caret).toBeVisible({ timeout: 3000 });

    // Clicking the caret folds the item: the sublist hides and the "..." badge appears.
    await caret.click();
    await expect(editor.locator('li.folded')).toBeVisible();
    await expect(editor.locator('.fold-badge')).toBeVisible();
    // The sublist is hidden (collapsed), though its text remains in the DOM.
    await expect(editor.getByText('Child item')).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Fold stability across edits (fold flags live on the nodes, not on positions)
// ---------------------------------------------------------------------------

test.describe('Fold stability', () => {
  // Opens `body` in a new tab and folds its "Parent item" with Cmd+. Returns the tab's editor.
  async function openFoldedList(body: string, name: string) {
    await openMarkdown(body, name);
    const editor = page.locator('.tiptap:visible');
    await editor.locator('li', { hasText: 'Parent item' }).locator('> p').first().click();
    await page.waitForTimeout(150);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(editor.locator('li.folded')).toContainText('Parent item');
    await expect(editor.locator('.fold-badge')).toHaveCount(1);
    return editor;
  }

  const clickItem = async (editor: ReturnType<Page['locator']>, text: string) => {
    await editor.locator('li', { hasText: text }).locator('> p').first().click();
    await page.waitForTimeout(150);
  };

  test('folding leaves the buffer clean, and the fold stays on its item as siblings move past it either way or it is split at its start', async () => {
    ({ app, page } = await launchApp());

    let editor = await openFoldedList('- Above\n- Parent item\n    - Child item\n- Below\n', 'moves.md');
    // The fold flag is a node attribute, so it changes the doc -- but not the file.
    await page.waitForTimeout(300);
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);

    const top = () => editor.locator(':scope > ul > li');
    const stillFolded = async () => {
      // Exactly one badge, on the item that owns the hidden child -- it did not jump onto a mover.
      await expect(editor.locator('.fold-badge')).toHaveCount(1);
      await expect(editor.locator('li.folded')).toContainText('Parent item');
      await expect(editor.getByText('Child item')).not.toBeVisible();
    };

    // The sibling BELOW moves up past the folded item.
    await clickItem(editor, 'Below');
    await page.keyboard.press('ControlOrMeta+Alt+ArrowUp');
    await expect(top().nth(1)).toContainText('Below');
    await expect(top().nth(2)).toContainText('Parent item');
    await stillFolded();

    // The sibling ABOVE moves down past it (Above, Below, Parent -> Below, Above, Parent -> Below, Parent, Above).
    await clickItem(editor, 'Above');
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await page.waitForTimeout(200);
    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await expect(top().nth(1)).toContainText('Parent item');
    await expect(top().nth(2)).toContainText('Above');
    await stillFolded();

    editor = await openFoldedList('- Parent item\n    - Child item\n- Below\n', 'split.md');
    // Enter at the very start of the folded item: the fold follows the text down,
    // and the new empty item above carries no badge.
    await clickItem(editor, 'Parent item');
    await page.keyboard.press('Home');
    await page.keyboard.press('Enter');
    await expect(top().nth(0)).toHaveText('');
    await expect(top().nth(1)).toContainText('Parent item');
    await stillFolded();
  });

  test('Enter at the end of a folded item adds a sibling below its subtree, an unfolded one gets a first child, and Tab below a fold releases it', async () => {
    ({ app, page } = await launchApp());
    const BODY = '- Parent item\n    - Child item\n- Below\n';

    let editor = await openFoldedList(BODY, 'enter-folded.md');
    await clickItem(editor, 'Parent item');
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('New sibling');
    // A top-level sibling between the folded item and "Below" -- NOT a first child inside the hidden sublist.
    let top = editor.locator(':scope > ul > li');
    await expect(top).toHaveCount(3);
    await expect(top.nth(0)).toContainText('Parent item');
    await expect(top.nth(1)).toHaveText('New sibling');
    await expect(top.nth(2)).toContainText('Below');
    await expect(editor.locator('.fold-badge')).toHaveCount(1);
    await expect(editor.getByText('Child item')).not.toBeVisible();

    editor = await openFoldedList(BODY, 'enter-unfolded.md');
    await clickItem(editor, 'Parent item');
    await page.keyboard.press('ControlOrMeta+.'); // unfold
    await expect(editor.locator('li.folded')).toHaveCount(0);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('New child');
    top = editor.locator(':scope > ul > li');
    await expect(top).toHaveCount(2);
    await expect(top.nth(0).locator(':scope > ul > li')).toHaveText(['New child', 'Child item']);

    // Indenting "Below" makes it a child of the folded item -- it would vanish mid-edit, so the fold releases.
    editor = await openFoldedList(BODY, 'tab.md');
    await clickItem(editor, 'Below');
    await page.keyboard.press('Tab');
    await expect(editor.locator('li.folded')).toHaveCount(0);
    await expect(editor.locator('.fold-badge')).toHaveCount(0);
    await expect(editor.getByText('Child item')).toBeVisible();
    await expect(editor.getByText('Below')).toBeVisible();
    top = editor.locator(':scope > ul > li');
    await expect(top).toHaveCount(1);
    await expect(top.nth(0).locator(':scope > ul > li')).toHaveCount(2);
  });
});

// ---------------------------------------------------------------------------
// Heading folding
// ---------------------------------------------------------------------------

const HEADINGS_DOC = [
  '# Title',
  '',
  'Intro text.',
  '',
  '## Section A',
  '',
  'Body of A.',
  '',
  '### Subsection A1',
  '',
  'Body of A1.',
  '',
  '## Section B',
  '',
  'Body of B.',
  '',
].join('\n');

test.describe('Heading folding', () => {
  test('Cmd+. folds a heading down to the next heading of its level, saves the hidden content intact, and the badge unfolds it', async () => {
    ({ app, page } = await launchApp());
    const tmpFile = await openMarkdown(HEADINGS_DOC, 'headings.md');
    const editor = page.locator('.tiptap');

    await editor.locator('h2', { hasText: 'Section A' }).click();
    await page.waitForTimeout(150);
    await page.keyboard.press('ControlOrMeta+.');

    // Everything under "Section A" -- including its deeper subsection -- is hidden.
    await expect(editor.locator('h2.folded')).toContainText('Section A');
    await expect(editor.getByText('Body of A.', { exact: true })).not.toBeVisible();
    await expect(editor.getByText('Subsection A1')).not.toBeVisible();
    await expect(editor.getByText('Body of A1.')).not.toBeVisible();
    // The next same-level heading and its body are untouched, and so is everything above.
    await expect(editor.locator('h2', { hasText: 'Section B' })).toBeVisible();
    await expect(editor.getByText('Body of B.')).toBeVisible();
    await expect(editor.getByText('Intro text.')).toBeVisible();

    // Hidden is a rendering state, not a content state: a save drops nothing.
    await editor.locator('h1').click();
    await page.waitForTimeout(150);
    await page.keyboard.press('End');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe(HEADINGS_DOC.replace('# Title', '# Title!'));

    await editor.locator('.fold-badge').click();
    await expect(editor.locator('.fold-badge')).toHaveCount(0);
    await expect(editor.getByText('Body of A.', { exact: true })).toBeVisible();
    await expect(editor.getByText('Subsection A1')).toBeVisible();

    // A ### fold stops at the following ## -- it does not swallow the next section,
    // and the ## above it keeps its own body visible.
    await editor.locator('h3', { hasText: 'Subsection A1' }).click();
    await page.waitForTimeout(150);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(editor.getByText('Body of A1.')).not.toBeVisible();
    await expect(editor.locator('h2', { hasText: 'Section B' })).toBeVisible();
    await expect(editor.getByText('Body of B.')).toBeVisible();
    await expect(editor.getByText('Body of A.', { exact: true })).toBeVisible();
  });

  test('hovering a heading that just fits its line shows a caret without reflowing the page, and clicking it folds the section', async () => {
    ({ app, page } = await launchApp());
    await openMarkdown(HEADINGS_DOC, 'headings.md');
    const editor = page.locator('.tiptap');

    const heading = editor.locator('h2', { hasText: 'Section B' });
    // Narrow the scroller so the heading's text fills its line with 3px to spare. (Styling
    // the <h2> itself does nothing: ProseMirror rewrites its attributes on hover.)
    await heading.evaluate((h) => {
      const range = document.createRange();
      range.selectNodeContents(h);
      const spare = h.clientWidth - parseFloat(getComputedStyle(h).paddingRight) - range.getBoundingClientRect().width;
      const scroller = h.closest('.editor-content') as HTMLElement;
      scroller.style.boxSizing = 'border-box';
      scroller.style.maxWidth = `${scroller.offsetWidth - spare + 3}px`;
    });
    const layout = () => heading.evaluate((h) => ({
      height: h.getBoundingClientRect().height,
      nextTop: (h.nextElementSibling as HTMLElement).getBoundingClientRect().top,
    }));
    const before = await layout();

    await heading.hover();
    const caret = page.locator('.fold-caret');
    await expect(caret).toBeVisible({ timeout: 3000 });

    expect(await layout()).toEqual(before);
    // Nor may the caret or its (invisible but laid-out) tooltip widen the scroll area.
    const overflow = await heading.evaluate((h) => {
      const scroller = h.closest('.editor-content') as HTMLElement;
      return scroller.scrollWidth - scroller.clientWidth;
    });
    expect(overflow).toBe(0);

    expect(await caret.getAttribute('data-tooltip')).toContain('section');
    await caret.click();
    await expect(editor.locator('h2.folded')).toContainText('Section B');
    await expect(editor.getByText('Body of B.')).not.toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Selecting across a fold: the fold stays, the copy carries the hidden content
// ---------------------------------------------------------------------------

test.describe('Selecting across a fold', { tag: '@clipboard' }, () => {
  // Opens `body` and folds the node whose own line `foldLine()` locates, with Cmd+.
  async function openFolded(body: string, foldLine: () => ReturnType<Page['locator']>) {
    ({ app, page } = await launchApp());
    await openMarkdown(body, 'span.md');
    const editor = page.locator('.tiptap');
    await foldLine().click();
    await page.waitForTimeout(150);
    await page.keyboard.press('ControlOrMeta+.');
    await expect(editor.locator('.fold-badge')).toHaveCount(1);
    return editor;
  }

  // A real mouse drag from the start of `from` to the end of `to`.
  async function dragSelect(from: ReturnType<Page['locator']>, to: ReturnType<Page['locator']>) {
    const a = await from.boundingBox();
    const b = await to.boundingBox();
    if (!a || !b) throw new Error('drag endpoint is not laid out');
    await page.mouse.move(a.x + 1, a.y + a.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width - 1, b.y + b.height / 2, { steps: 12 });
    await page.mouse.up();
    await page.waitForTimeout(200);
  }

  const clipboardHTML = () => app.evaluate(({ clipboard }) => clipboard.readHTML());

  test('dragging or Cmd+A across a folded heading leaves it folded, and copy includes the hidden section', async () => {
    const editor = await openFolded(HEADINGS_DOC, () => page.locator('.tiptap h2', { hasText: 'Section A' }));

    await dragSelect(editor.getByText('Intro text.'), editor.getByText('Body of B.'));

    await expect(editor.locator('h2.folded')).toContainText('Section A');
    await expect(editor.locator('.fold-badge')).toHaveCount(1);
    await expect(editor.getByText('Body of A1.')).not.toBeVisible();

    await page.keyboard.press('ControlOrMeta+c');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.trim()).toBe([
      'Intro text.', '', '## Section A', '', 'Body of A.', '', '### Subsection A1', '', 'Body of A1.', '', '## Section B', '', 'Body of B.',
    ].join('\n'));
    const html = await clipboardHTML();
    expect(html).toContain('Body of A.');
    expect(html).toMatch(/<h3[^>]*>Subsection A1<\/h3>/);
    expect(html).toContain('Body of A1.');
    // Copying is not an edit to the fold either.
    await expect(editor.locator('h2.folded')).toContainText('Section A');

    await editor.getByText('Body of B.').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.waitForTimeout(200);
    await expect(editor.locator('h2.folded')).toContainText('Section A');
    await expect(editor.getByText('Body of A1.')).not.toBeVisible();

    await page.keyboard.press('ControlOrMeta+c');
    const all = await page.evaluate(() => navigator.clipboard.readText());
    expect(all).toBe(HEADINGS_DOC.trim());
  });

  test('dragging a selection across a folded list item leaves it folded, and copy includes the hidden sublist', async () => {
    const LIST = '# Title\n\n- Above\n- Parent item\n    - Child item\n        - Grandchild\n- Below\n';
    const editor = await openFolded(LIST, () => page.locator('.tiptap li', { hasText: 'Parent item' }).locator('> p').first());

    await dragSelect(editor.getByText('Above'), editor.getByText('Below'));

    await expect(editor.locator('li.folded')).toContainText('Parent item');
    await expect(editor.locator('.fold-badge')).toHaveCount(1);
    await expect(editor.getByText('Child item')).not.toBeVisible();

    await page.keyboard.press('ControlOrMeta+c');
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe('- Above\n- Parent item\n  - Child item\n    - Grandchild\n- Below');
    const html = await clipboardHTML();
    expect(html).toContain('Child item');
    expect(html).toContain('Grandchild');
  });
});

// ---------------------------------------------------------------------------
// Opening a file when no window is open (pending-file path)
// ---------------------------------------------------------------------------

test.describe('Open file with no window', () => {
  test('creates a window and loads the file when none is open', async () => {
    test.skip(process.platform === 'win32', 'open-file/dock-reopen is macOS-only; Windows quits on window-all-closed');
    ({ app, page } = await launchApp());

    const tmpDir = makeTmpDir();
    const tmpFile = path.join(tmpDir, 'pending.md');
    fs.writeFileSync(tmpFile, '# Pending File\n\nLoaded via pending-file path.\n');

    // Close every window but keep the app running (mac dock scenario).
    // close() is async, so wait until no windows remain -- otherwise the
    // open-file handler may still see the dying window and route the IPC to it.
    await app.evaluate(async ({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().forEach((w) => w.close());
      await new Promise<void>((resolve) => {
        const check = () => {
          if (BrowserWindow.getAllWindows().length === 0) resolve();
          else setTimeout(check, 20);
        };
        check();
      });
    });

    // Simulate a dock-drop / double-click arriving while no window exists.
    const newWindowPromise = app.waitForEvent('window');
    await app.evaluate(({ app: electronApp }, filePath) => {
      electronApp.emit('open-file', { preventDefault() {} }, filePath);
    }, tmpFile);

    const newPage = await newWindowPromise;
    await newPage.waitForSelector('.app', { timeout: 10000 });

    // The file must load (this was the intermittent empty-screen bug).
    await expect(newPage.locator('.tiptap')).toContainText('Pending File', { timeout: 5000 });
  });
});

// ---------------------------------------------------------------------------
// Copying from a table (plain-text clipboard)
// ---------------------------------------------------------------------------

test.describe('Table cell copy', () => {
  test('copying one cell yields its text, one row tab-separated cells, several rows a Markdown table, and select-all the whole document', { tag: '@clipboard' }, async () => {
    ({ app, page } = await launchApp());

    await openMarkdown(
      '# Big Heading\n\nIntro paragraph here.\n\n- first bullet\n- second bullet\n\n'
      + '| A | B |\n| --- | --- |\n| one | two |\n| three | four |\n\nClosing paragraph.\n',
      'table.md');
    const editor = page.locator('.tiptap');
    const readClip = () => page.evaluate(() => navigator.clipboard.readText());

    // Select just the text of one cell and copy.
    await editor.locator('td', { hasText: 'one' }).click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');
    const single = await readClip();
    expect(single.trim()).toBe('one');
    expect(single).not.toContain('[table]');

    // Drag from the first body cell to another -> a CellSelection.
    const dragCells = async (to: string, count: number) => {
      const a = await editor.locator('td', { hasText: 'one' }).boundingBox();
      const b = await editor.locator('td', { hasText: to }).boundingBox();
      if (!a || !b) throw new Error('cell bounding boxes not found');
      await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 8 });
      await page.mouse.up();
      await expect(editor.locator('td.selectedCell')).toHaveCount(count, { timeout: 3000 });
      await page.keyboard.press('ControlOrMeta+c');
    };
    await dragCells('two', 2);
    expect(await readClip()).toBe('one\ttwo');
    // Body rows alone: the first one serves as the header Markdown requires.
    await dragCells('four', 4);
    expect(await readClip()).toBe('| one | two |\n| --- | --- |\n| three | four |');

    await editor.locator('p', { hasText: 'Closing paragraph' }).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    expect(await readClip()).toBe(
      '# Big Heading\n\nIntro paragraph here.\n\n- first bullet\n- second bullet\n\n'
      + '| A | B |\n| --- | --- |\n| one | two |\n| three | four |\n\nClosing paragraph.');
  });
});

// ---------------------------------------------------------------------------
// React render-loop guard (minified React error #185)
// ---------------------------------------------------------------------------

test.describe('Editor render stability', () => {
  // Editor's `extensions` / `editorProps` must keep a stable identity across
  // renders: useEditor diffs them on EVERY render and calls editor.setOptions()
  // -> view.setProps() + view.updateState() when they differ, which re-syncs the
  // DOM selection from React's commit phase and can be read back as a transaction
  // -> render -> setOptions -> ... until React aborts with "Maximum update depth
  // exceeded" (#185).
  //
  // CAVEAT: this is a smoke guard, not a precise reproducer. The real-world crash
  // was intermittent (roughly once a day under heavy use), so a passing run here
  // does not prove the loop is absent -- it only catches a gross regression that
  // throws during ordinary editing. The mechanism itself was verified separately
  // with temporary setOptions instrumentation (10 calls per 10 keystrokes before
  // the fix, 0 after); asserting that permanently would need a test-only global.
  test('heavy editing raises no uncaught React errors', async () => {
    ({ app, page } = await launchApp());

    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));

    await openMarkdown('# Stress\n\nSeed paragraph.\n\n- alpha\n- beta\n', 'stress.md');
    const editor = page.locator('.tiptap');

    await editor.locator('p', { hasText: 'Seed paragraph' }).click();
    await page.keyboard.press('End');

    // A burst of transactions: typing, mark toggles, undo/redo, selection moves --
    // each one re-renders Toolbar/TableMenu/LinkPreview and dispatches MARK_DIRTY.
    for (let i = 0; i < 12; i++) {
      await page.keyboard.type(' word' + i, { delay: 0 });
      await page.keyboard.press('ControlOrMeta+b');
      await page.keyboard.press('ControlOrMeta+b');
    }
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ArrowRight');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ControlOrMeta+z');

    await expect(editor).toContainText('Stress');
    expect(errors.filter(m => /Minified React error #185|Maximum update depth/.test(m))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tools -> Word Count
// ---------------------------------------------------------------------------

test.describe('Word Count dialog', () => {
  // 12 words, 3 of them on the first line.
  const DOC = 'one two three\n\nfour five six seven eight nine ten eleven twelve\n';

  test('shows whole-document figures alone with no selection, and selection / whole-document word, character, and page counts with one', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown(DOC, 'words.md');
    const editor = page.locator('.tiptap');
    const showWordCount = () => app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('show-word-count');
    });
    const dialog = page.locator('.qa-word-count');
    const values = dialog.locator('.word-count-value');

    await editor.click();
    await showWordCount();
    // No "0 / " prefix -- just the document's own numbers.
    await expect(values.nth(0)).toHaveText('12', { timeout: 3000 });
    await expect(values.nth(2)).toHaveText('0.0');
    await expect(dialog).toContainText('Whole document');
    await expect(dialog).not.toContainText('Selection /');
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);

    // Select the first paragraph only ("one two three" -- 3 words, 13 chars).
    await editor.locator('p', { hasText: 'one two three' }).click({ clickCount: 3 });
    await showWordCount();
    await expect(dialog).toBeVisible({ timeout: 3000 });
    await expect(values.nth(0)).toHaveText('3 / 12');
    // 13 chars selected; whole doc is both paragraphs joined by a newline.
    await expect(values.nth(1)).toHaveText(`13 / ${DOC.trim().replace(/\n\n/g, '\n').length}`);
    // 3/300 and 12/300 pages.
    await expect(values.nth(2)).toHaveText('0.0 / 0.0');
    await expect(dialog).toContainText('Word count:');
    await expect(dialog).toContainText('Character count:');
    await expect(dialog).toContainText('Est. page count:');

    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Outline highlights the heading at the current scroll position
// ---------------------------------------------------------------------------

test.describe('Outline active heading', () => {
  test('highlights the heading scrolled to the top of the viewport', async () => {
    ({ app, page } = await launchApp());

    const filler = Array.from({ length: 20 }, (_, i) => `Filler paragraph ${i}.`).join('\n\n');
    await openMarkdown(`# First\n\n${filler}\n\n# Second\n\n${filler}\n\n# Third\n\n${filler}\n`, 'long.md');
    await page.locator('.sidebar-tab[title="Document Outline"]').click();

    const items = page.locator('.outline-item');
    await expect(items).toHaveCount(3);

    // At the top of the document, the first heading is active.
    await expect(items.nth(0)).toHaveClass(/active/, { timeout: 3000 });

    // Clicking "Second" scrolls it to the top; the outline highlight follows.
    await items.nth(1).click();
    await expect(items.nth(1)).toHaveClass(/active/, { timeout: 3000 });
    await expect(items.nth(0)).not.toHaveClass(/active/);
    await expect(items.nth(2)).not.toHaveClass(/active/);
  });
});

// ---------------------------------------------------------------------------
// Paste behavior: no auto-linking; Cmd+Shift+V plain text
// ---------------------------------------------------------------------------

test.describe('Paste behavior', { tag: '@clipboard' }, () => {
  test('a pasted plain-text path is not auto-linked, and Cmd+Shift+V pastes Markdown syntax literally', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('Start here.\n', 'paste.md');
    const editor = page.locator('.tiptap');

    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' ');
    await page.evaluate(() => navigator.clipboard.writeText('docs/gameplay/09-creature-abilities.md'));
    await page.keyboard.press('ControlOrMeta+v');
    await expect(editor).toContainText('09-creature-abilities.md', { timeout: 3000 });
    await expect(editor.locator('a')).toHaveCount(0);

    await page.keyboard.type(' ');
    await page.evaluate(() => navigator.clipboard.writeText('**not bold** text'));
    await page.keyboard.press('ControlOrMeta+Shift+V');
    await expect(editor).toContainText('**not bold** text', { timeout: 3000 });
    await expect(editor.locator('strong')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Tab context menu (shares the file explorer's menu)
// ---------------------------------------------------------------------------

test.describe('Tab context menu', () => {
  test('right-clicking a tab shows the explorer\'s file options, Reveal in Finder asks the OS to show the file, and Rename renames it on disk', async () => {
    ({ app, page } = await launchApp());

    const tmpFile = await openMarkdown('# Old\n', 'old.md');
    const item = (text: string) => page.locator('.ctx-menu-item').filter({ hasText: text });

    await page.locator('.tab').first().click({ button: 'right' });
    await expect(page.locator('.ctx-menu')).toBeVisible();
    await expect(item('Rename')).toBeVisible();
    await expect(item('Delete')).toBeVisible();
    // No project folder is set, so there's no relative path to copy -- the
    // item degrades to "Copy File Name" rather than promising a relative path.
    await expect(item('Copy File Name')).toBeVisible();
    await expect(item('Copy Relative Path')).toHaveCount(0);
    await expect(item('Reveal in Finder')).toBeVisible();
    // A file (not a folder) -- no New File / New Folder.
    await expect(item('New File')).toHaveCount(0);

    // Stub shell.showItemInFolder so the test stays headless (it would
    // otherwise pop open Finder/Explorer) and record what it was asked to show.
    await app.evaluate(({ shell }) => {
      (globalThis as Record<string, unknown>).__revealed = [];
      shell.showItemInFolder = (p: string) => {
        (((globalThis as Record<string, unknown>).__revealed) as string[]).push(p);
      };
    });
    await item('Reveal in Finder').click();
    await expect.poll(() => app.evaluate(() => (globalThis as Record<string, unknown>).__revealed)).toEqual([tmpFile]);

    await page.locator('.tab').first().click({ button: 'right' });
    await item('Rename').click();
    const input = page.locator('.modal-dialog input');
    await expect(input).toBeVisible();
    await input.fill('renamed.md');
    await page.keyboard.press('Enter');

    await expect(page.locator('.tab-name')).toContainText('renamed.md', { timeout: 5000 });
    expect(fs.existsSync(path.join(path.dirname(tmpFile), 'renamed.md'))).toBe(true);
    expect(fs.existsSync(tmpFile)).toBe(false);
  });

  test('with no project folder, Copy File Name copies just the file name', { tag: '@clipboard' }, async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('# Standalone\n', 'standalone.md');

    await page.locator('.tab').first().click({ button: 'right' });
    await page.locator('.ctx-menu-item').filter({ hasText: 'Copy File Name' }).click();

    // The toast echoes exactly what was copied -- the bare file name, not a
    // path. (The clipboard write itself can't be asserted in a headless
    // renderer: navigator.clipboard.writeText is rejected without window focus.)
    await expect(page.locator('.toast')).toContainText('Copied file name: standalone.md');
  });
});

// ---------------------------------------------------------------------------
// Link bar remove-link button
// ---------------------------------------------------------------------------

test.describe('Link bar', () => {
  test('the remove-link button removes an existing link', async () => {
    ({ app, page } = await launchApp());

    await openMarkdown('hello world\n', 'link.md');
    const editor = page.locator('.tiptap');

    // Select all and create a link via the link bar.
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('insert-link');
    });
    await expect(page.locator('.link-bar')).toBeVisible();
    await page.locator('.link-bar-input').fill('http://example.com');
    await page.keyboard.press('Enter');
    await expect(editor.locator('a')).toHaveCount(1);

    // Put the cursor in the link, reopen the link bar, and remove the link.
    await editor.locator('a').click();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send('insert-link');
    });
    await expect(page.locator('.link-bar')).toBeVisible();
    await page.locator('.link-bar button[title="Remove link"]').click();

    await expect(editor.locator('a')).toHaveCount(0);
    await expect(editor).toContainText('hello world');
  });
});

// ---------------------------------------------------------------------------
// Enter in empty nested list items
// ---------------------------------------------------------------------------

test.describe('Enter in empty nested list items', () => {
  test('Enter on an empty sub-item outdents it when it is the final one, and adds a nested sibling otherwise', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');

    // Enter at the end of beta makes an empty FINAL sub-item; Enter again outdents it.
    await openMarkdown('- alpha\n    - beta\n', 'final.md');
    await expect(editor.locator('ul ul')).toContainText('beta');
    await editor.locator('ul ul p', { hasText: 'beta' }).click();
    await page.waitForTimeout(100);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('gamma');
    await expect(editor.locator('ul ul')).not.toContainText('gamma');
    await expect(editor.locator('ul ul')).toContainText('beta');
    await expect(editor).toContainText('gamma');

    // The empty item lands between z and w (NON-final), so Enter makes a nested sibling.
    await openMarkdown('- a\n    - z\n    - w\n', 'nonfinal.md');
    await editor.locator('ul ul p', { hasText: 'z' }).click();
    await page.waitForTimeout(100);
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('MARK');
    await expect(editor.locator('ul ul')).toContainText('MARK');
    await expect(editor.locator('ul ul')).toContainText('w');
  });
});

// ---------------------------------------------------------------------------
// Error banner for uncaught failures
// ---------------------------------------------------------------------------

test.describe('Error banner', () => {
  test('an uncaught promise rejection shows a dismissable red banner', async () => {
    ({ app, page } = await launchApp());

    await expect(page.locator('.app')).toBeVisible();

    await page.evaluate(() => { Promise.reject(new Error('boom test failure')); });

    await expect(page.locator('.error-banner')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('.error-banner-text')).toContainText('boom test failure');

    await page.locator('.error-banner button').click();
    await expect(page.locator('.error-banner')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Move block keeps a plain cursor (does not expand to a range selection)
// ---------------------------------------------------------------------------

test.describe('Move block cursor', () => {
  test('Cmd+Alt+Down with only a cursor keeps a collapsed cursor in the moved item', async () => {
    ({ app, page } = await launchApp());
    await openMarkdown('- one\n- two\n- three\n', 'movecursor.md');
    const editor = page.locator('.tiptap');

    await editor.locator('li:nth-child(2) p').click();
    await page.waitForTimeout(100);
    await page.keyboard.press('End');

    await page.keyboard.press('ControlOrMeta+Alt+ArrowDown');
    await page.waitForTimeout(200);

    const items = editor.locator('li');
    await expect(items.nth(0)).toContainText('one');
    await expect(items.nth(1)).toContainText('three');
    await expect(items.nth(2)).toContainText('two');

    // The selection must still be a collapsed cursor, not an expanded range.
    const sel = await page.evaluate(() => {
      const s = window.getSelection()!;
      return { collapsed: s.isCollapsed, text: s.toString(), anchor: s.anchorNode?.textContent ?? '' };
    });
    expect(sel.collapsed).toBe(true);
    expect(sel.text).toBe('');
    expect(sel.anchor).toContain('two');
  });
});

// ---------------------------------------------------------------------------
// Cmd+Left / Cmd+Right: wrapped-line boundary, then paragraph/list-item boundary
// ---------------------------------------------------------------------------

test.describe('Line-then-block cursor motion', () => {
  // A list item long enough to wrap across multiple visual lines.
  const longText = 'This is a deliberately very long bullet list item written so that it wraps across several visual lines in the editor, which lets us verify that the two stage cursor motion first reaches the wrapped line boundary and then the whole item boundary.';

  test('Cmd+Shift+Right/Left twice selects the whole wrapped list item', async () => {
    ({ app, page } = await launchApp());
    await openMarkdown('- ' + longText + '\n', 'wrapline.md');

    const li = page.locator('.tiptap li').first();
    const box = await li.boundingBox();
    // The item must actually wrap (more than one visual line) for this test to mean anything.
    expect(box!.height).toBeGreaterThan(40);

    // Cursor at the very start of the item.
    await li.click({ position: { x: 3, y: 6 } });
    await page.waitForTimeout(100);

    // First press: extend to the end of the wrapped line. Second: to the item end.
    await page.keyboard.press('ControlOrMeta+Shift+ArrowRight');
    await page.keyboard.press('ControlOrMeta+Shift+ArrowRight');
    const selectedRight = await page.evaluate(() => window.getSelection()!.toString().trim());
    expect(selectedRight).toBe(longText);

    // Collapse to the item end, then walk back: wrapped-line start, then item start.
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ControlOrMeta+Shift+ArrowLeft');
    await page.keyboard.press('ControlOrMeta+Shift+ArrowLeft');
    const selectedLeft = await page.evaluate(() => window.getSelection()!.toString().trim());
    expect(selectedLeft).toBe(longText);
  });
});

// ---------------------------------------------------------------------------
// Backtick wraps a selection in inline code
// ---------------------------------------------------------------------------

test.describe('Backtick wrap', () => {
  test('pressing ` wraps a single-line selection in inline code, and with no selection inserts a literal backtick', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');

    // Triple-click selects the whole (single-line) paragraph; the backtick wraps it instead of replacing it.
    await openMarkdown('Hello world here.\n', 'backtick.md');
    await editor.locator('p', { hasText: 'Hello world here' }).click({ clickCount: 3 });
    await expect.poll(() => page.evaluate(() => window.getSelection()!.toString().trim()))
      .toBe('Hello world here.');
    await page.keyboard.type('`');
    await expect(editor.locator('code')).toHaveCount(1);
    await expect(editor.locator('code')).toHaveText('Hello world here.');
    await expect(editor).not.toContainText('`');

    await openMarkdown('Plain.\n', 'backtick2.md');
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.type('`');
    await expect(editor).toContainText('Plain.`');
    await expect(editor.locator('code')).toHaveCount(0);
  });
});

// ---------------------------------------------------------------------------
// Copying from within a code fence yields plain text (no ``` gates)
// ---------------------------------------------------------------------------

test.describe('Code fence copy', { tag: '@clipboard' }, () => {
  test('copying code alone is plain text and pastes into prose as such, while code copied with other text keeps its fence', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');
    // Positions: heading 0..7 ("Title" at 1..6), code block 7..34 (text 8..33),
    // then the "After." paragraph, whose text starts at 35.
    await openMarkdown('# Title\n\n```\nconst x = 1;\nconst y = 2;\n```\n\nAfter.\n', 'code.md');

    const copyWith = async (select: string) => {
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await editor.evaluate((el, s) => {
        const ed = (el as any).editor;
        ed.commands.focus();
        new Function('ed', s)(ed);
      }, select);
      await page.keyboard.press('ControlOrMeta+c');
      return page.evaluate(() => navigator.clipboard.readText());
    };

    // Triple-click inside the block selects its interior.
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await editor.locator('pre').click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');
    const interior = await page.evaluate(() => navigator.clipboard.readText());
    expect(interior).not.toContain('```');
    expect(interior).toContain('const x = 1;');

    // The whole block as a NodeSelection.
    expect(await copyWith('ed.commands.setNodeSelection(7)')).toBe('const x = 1;\nconst y = 2;');
    // A drag from the end of the heading line, across the whole block, to the start
    // of the next line: the slice holds empty heading/paragraph shells but no text.
    expect(await copyWith('ed.commands.setTextSelection({ from: 6, to: 35 })'))
      .toBe('const x = 1;\nconst y = 2;');
    // Text outside the block is selected too: Markdown, fence and all.
    expect(await copyWith('ed.commands.setTextSelection({ from: 2, to: 24 })'))
      .toBe('# itle\n\n```\nconst x = 1;\ncon\n```');

    // Code copied from a fence and pasted into prose stays plain text, not a new code block.
    await openMarkdown('Intro line.\n\n```\nhello world\n```\n', 'code2.md');
    await expect(editor.locator('pre')).toHaveCount(1);
    await editor.locator('pre').click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');
    await editor.locator('p', { hasText: 'Intro line' }).click();
    await page.keyboard.press('End');
    await page.keyboard.type(' ');
    await page.keyboard.press('ControlOrMeta+v');
    await expect(editor.locator('p', { hasText: 'Intro line. hello world' })).toBeVisible({ timeout: 3000 });
    await expect(editor.locator('pre')).toHaveCount(1);
  });

  test('copying part or all of an inline code span is verbatim text, and so is a copy of the rest of its line', async () => {
    ({ app, page } = await launchApp());
    // Positions: "Use " is 1..5, the code span "like this" 5..14, " here." after it.
    await openMarkdown('Use `like this` here.\n\nTarget:\n', 'inline.md');
    const editor = page.locator('.tiptap');
    await expect(editor.locator('code')).toHaveText('like this', { timeout: 5000 });

    const copyRange = async (from: number, to: number) => {
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await editor.evaluate((el, r) => {
        const ed = (el as any).editor;
        ed.commands.focus();
        ed.commands.setTextSelection(r);
      }, { from, to });
      await page.keyboard.press('ControlOrMeta+c');
      return page.evaluate(() => navigator.clipboard.readText());
    };

    expect(await copyRange(7, 12)).toBe('ke th');
    expect(await copyRange(5, 14)).toBe('like this');

    // Pasting it back lands as plain text, not a second code span.
    // End of "Target:" (its paragraph opens at 21, text 22..29).
    await editor.evaluate((el) => (el as any).editor.chain().focus().setTextSelection(29).run());
    await page.keyboard.press('ControlOrMeta+v');
    await expect(editor.locator('p').nth(1)).toHaveText('Target:like this', { timeout: 3000 });
    await expect(editor.locator('code')).toHaveCount(1);

    // Selecting outside the span too: still no backticks in the plain text.
    expect(await copyRange(2, 10)).toBe('se like ');
  });
});

// ---------------------------------------------------------------------------
// Pasting an indented (Obsidian) mixed list stays a list, not a code fence
// ---------------------------------------------------------------------------

// Dispatch a synthetic paste carrying text/plain plus a <pre> text/html -- the worst
// case, which would render as a code fence if handlePaste took the HTML path.
async function pasteWithPreHtml(plain: string) {
  await page.locator('.tiptap:visible').evaluate((el, text) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', text);
    dt.setData('text/html', '<pre>' + text + '</pre>');
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, plain);
}

test.describe('Indented list paste', () => {
  test('pasting a tab-indented mixed bullet/task list yields a list, not a code block', { tag: '@clipboard' }, async () => {
    ({ app, page } = await launchApp());
    await openMarkdown('Start.\n', 'obsidian.md');
    const editor = page.locator('.tiptap');

    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    // Every line shares a leading tab (as when copying a nested Obsidian sub-tree);
    // markdown-it would otherwise read the uniform indent as an indented code block.
    await page.evaluate(() =>
      navigator.clipboard.writeText('\t- item one\n\t- [ ] task two\n\t- item three'));
    await page.keyboard.press('ControlOrMeta+v');

    await expect(editor).toContainText('item one', { timeout: 3000 });
    await expect(editor.locator('pre')).toHaveCount(0);
    await expect(editor.locator('li')).toHaveCount(3);
    await expect(editor.locator('li[data-checked="false"]')).toHaveCount(1);
  });

  // The real Obsidian case: the clipboard carries text/plain AND text/html, and
  // handlePaste must route list-shaped plain text through the file-load pipeline.
  test('a list pasted with text/html present stays a clean nested list, and merges into an existing bullet', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');

    await openMarkdown('Start.\n', 'obsidian2.md');
    await editor.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await pasteWithPreHtml([
      '- Questions',
      '    - 1. SIS & roster sync?',
      '        - Focus -',
      '        - GC.',
      '    - 2. All students have Google accounts? - Yes.',
      '- Notes',
    ].join('\n'));

    await expect(editor).toContainText('SIS & roster sync?', { timeout: 3000 });
    await expect(editor.locator('pre')).toHaveCount(0);
    // "- 1. x" stayed a literal bullet -- no ordered list, and the "1." reads inline
    // with its text rather than being split into a separate empty bullet + "1." item.
    await expect(editor.locator('ol')).toHaveCount(0);
    await expect(editor).toContainText('1. SIS & roster sync?');
    await expect(editor.locator('li p:empty')).toHaveCount(0);
    // No spurious hard break before a nested sub-list. A real <br> lacks the trailing-break class.
    await expect(editor.locator('li p br:not(.ProseMirror-trailingBreak)')).toHaveCount(0);
    const questionsText = await editor.evaluate((root) =>
      [...root.querySelectorAll('li > p')].find((p) => p.textContent?.includes('Questions'))?.textContent,
    );
    expect(questionsText).toBe('Questions');
    // Nesting preserved: "Focus" sits three lists deep (Questions > SIS > Focus).
    const focusDepth = await editor.evaluate((root) => {
      const li = [...root.querySelectorAll('li')].find(
        (el) => el.querySelector(':scope > p')?.textContent?.trim() === 'Focus -',
      );
      let depth = 0;
      for (let n = li?.parentElement; n && n !== root; n = n.parentElement) {
        if (n.tagName === 'UL') depth++;
      }
      return depth;
    });
    expect(focusDepth).toBe(3);

    // With the cursor on a fresh bullet below "existing", the pasted items join that
    // SAME list. (Exact item boundaries are left to ProseMirror's list-paste merging.)
    await openMarkdown('- existing\n', 'merge.md');
    await expect(editor.locator('li')).toHaveText(['existing']);
    await editor.locator('li').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await pasteWithPreHtml('- pasted one\n- pasted two');
    await expect(editor).toContainText('pasted two', { timeout: 3000 });
    await expect(editor.locator(':scope > ul')).toHaveCount(1);
    await expect(editor.locator('pre')).toHaveCount(0);
    await expect(editor).toContainText('existing');
    await expect(editor).toContainText('pasted one');
  });
});

// ---------------------------------------------------------------------------
// A document never begins with a code fence
// ---------------------------------------------------------------------------

test.describe('Leading code fence guard', () => {
  test('a file starting with a code block gets an empty paragraph above it', async () => {
    ({ app, page } = await launchApp());
    await openMarkdown('```\ncode line\n```\n', 'leadingcode.md');
    const editor = page.locator('.tiptap');
    await expect(editor).toContainText('code line', { timeout: 5000 });

    // The code block still renders, but a paragraph now sits above it so the
    // cursor can be placed before the fence.
    await expect(editor.locator('pre')).toHaveCount(1);
    const firstTag = await editor.evaluate((el) => el.firstElementChild?.tagName);
    expect(firstTag).toBe('P');
    const firstText = await editor.evaluate((el) => el.firstElementChild?.textContent);
    expect(firstText).toBe('');
  });
});

// ---------------------------------------------------------------------------
// Task list editing: Enter, checkbox hit area, backspace, clipboard
// ---------------------------------------------------------------------------

// Open a markdown file and wait for it to render. Returns the file path.
async function openMarkdown(content: string, name = 'tasks.md'): Promise<string> {
  const tmpFile = path.join(makeTmpDir(), name);
  fs.writeFileSync(tmpFile, content);
  await app.evaluate(({ BrowserWindow }, fp) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', fp);
  }, tmpFile);
  // Tests that open several files act on `.tiptap:visible`, so the new tab must be the shown one.
  await expect(page.locator('.tab.active')).toContainText(name, { timeout: 5000 });
  await expect(page.locator('.tiptap:visible').locator('li, p').first()).toBeVisible({ timeout: 5000 });
  return tmpFile;
}

async function saveAndRead(tmpFile: string): Promise<string> {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('save-file');
  });
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
  return fs.readFileSync(tmpFile, 'utf-8');
}

test.describe('Enter inside a task item', () => {
  test('Enter splits a checked task so the check follows the text: middle keeps both checked, start and end add an unchecked task', async () => {
    ({ app, page } = await launchApp());
    const firstItem = page.locator('.tiptap:visible li p').first();

    let tmpFile = await openMarkdown('- [x] alpha beta\n', 'middle.md');
    await firstItem.click();
    await page.keyboard.press('ControlOrMeta+ArrowLeft');
    for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
    // Let ProseMirror observe the native arrow-key selection before the keymap runs.
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    expect(await saveAndRead(tmpFile)).toBe('- [x] alpha\n- [x]  beta\n');

    // At the START, the blank line pushed above is a fresh unchecked task.
    tmpFile = await openMarkdown('- [x] alpha beta\n', 'start.md');
    await firstItem.click();
    await page.keyboard.press('ControlOrMeta+ArrowLeft');
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    expect(await saveAndRead(tmpFile)).toBe('- [ ] \n- [x] alpha beta\n');

    tmpFile = await openMarkdown('- [x] alpha beta\n', 'end.md');
    await firstItem.click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.waitForTimeout(150);
    await page.keyboard.press('Enter');
    await page.keyboard.type('next thing');
    expect(await saveAndRead(tmpFile)).toBe('- [x] alpha beta\n- [ ] next thing\n');
  });
});

test.describe('Checkbox click target', () => {
  test('clicking the checkbox toggles it; clicking the first character of the text places the cursor instead', async () => {
    ({ app, page } = await launchApp());
    const li = page.locator('.tiptap:visible li').first();

    let tmpFile = await openMarkdown('- [ ] first task\n', 'box.md');
    let box = (await li.boundingBox())!;
    // The checkbox is drawn at left:-18px, top:5px, 14x14 (see index.css).
    await page.mouse.click(box.x - 11, box.y + 12);
    await expect(li).toHaveAttribute('data-checked', 'true', { timeout: 2000 });
    expect(await saveAndRead(tmpFile)).toBe('- [x] first task\n');

    tmpFile = await openMarkdown('- [ ] first task\n', 'text.md');
    box = (await li.boundingBox())!;
    await page.mouse.click(box.x + 2, box.y + 12);
    await page.waitForTimeout(150);
    await page.keyboard.type('X');
    await expect(li).toHaveAttribute('data-checked', 'false');
    expect(await saveAndRead(tmpFile)).toBe('- [ ] Xfirst task\n');
  });
});

test.describe('Backspace on an empty list item', () => {
  test('an empty middle item is deleted joining the item above, at any nesting, while the FIRST item still outdents', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');

    // The list is NOT split and "one" is NOT demoted to a paragraph.
    let tmpFile = await openMarkdown('- one\n- \n- three\n', 'flat.md');
    await editor.locator(':scope > ul > li p').first().click();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    await page.keyboard.press('Backspace');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe('- one!\n- three\n');

    tmpFile = await openMarkdown('- parent\n  - one\n  - \n  - three\n', 'nested.md');
    await editor.locator('li li p').first().click();
    await page.keyboard.press('ArrowDown');
    await page.waitForTimeout(150);
    await page.keyboard.press('Backspace');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe('- parent\n  - one!\n  - three\n');

    // Empty the first sub-item by selecting its text and deleting it.
    await openMarkdown('- parent\n  - one\n  - three\n', 'first.md');
    await editor.locator('li li p').first().click();
    await page.keyboard.press('ControlOrMeta+ArrowLeft');
    await page.keyboard.press('Shift+ControlOrMeta+ArrowRight');
    await page.waitForTimeout(150);
    await page.keyboard.press('Backspace');
    await expect(editor.locator('li li')).toHaveCount(2);
    await page.keyboard.press('Backspace');
    // Lifted out of the sublist, not removed -- there is no item above it to join to.
    await expect(editor.locator('li')).toHaveCount(3);
    await expect(editor.locator('li li')).toHaveCount(1);
  });
});

test.describe('Copying a task item', { tag: '@clipboard' }, () => {
  test('copying one nested task yields its text alone, and several tasks keep their "- [ ]" markers', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');

    await openMarkdown('- [ ] parent task\n  - [x] nested **bold** task\n', 'nested.md');
    await editor.locator('li li p').first().click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');
    // The slice carries the ancestor item too, so a marker-emitting serializer
    // once produced "- [ ] - [x] nested **bold** task".
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('nested bold task');

    await openMarkdown('- [ ] one\n- [x] two\n', 'several.md');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('- [ ] one\n- [x] two');
  });
});

test.describe('Copied text', { tag: '@clipboard' }, () => {
  test('a multi-line copy puts Markdown on text/plain beside rich HTML, Cmd+V in MDE pastes the rich version, and Cmd+Shift+V the Markdown source', async () => {
    ({ app, page } = await launchApp());
    const source = [
      '# Heading',
      '',
      'Some **bold**, *italic*, ~~struck~~, ==marked== and [a link](https://example.com).\\',
      'Second line `code` with snake_case and a [bracket].',
      '',
      '> Quoted line.',
      '',
      '1. first',
      '2. second',
      '',
      '- [x] done task',
      '  - nested',
      '',
      '---',
      '',
      'End.',
    ].join('\n');
    await openMarkdown(`${source}\n`, 'plain.md');
    const editor = page.locator('.tiptap:visible');
    await expect(editor.locator('strong')).toHaveText('bold', { timeout: 5000 });

    await editor.locator('p', { hasText: 'Quoted' }).click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');

    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(source);
    const html = await app.evaluate(({ clipboard }) => clipboard.readHTML());
    expect(html).toMatch(/<strong>bold<\/strong>/);
    expect(html).toMatch(/<a [^>]*href="https:\/\/example.com"/);

    const target = await openMarkdown('Target.\n', 'target.md');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+v');
    await expect(editor.locator('li[data-checked="true"] li')).toHaveText('nested', { timeout: 3000 });
    expect((await saveAndRead(target)).trim()).toBe(source);

    await openMarkdown('Target.\n', 'target2.md');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+Shift+v');
    await expect(editor).toContainText('# Heading', { timeout: 3000 });
    await expect(editor).toContainText('- [x] done task');
    await expect(editor.locator('h1, strong, li')).toHaveCount(0);

    // A copied list pastes from its HTML too, not through the list-paste interceptor: the
    // Markdown has no outer bullet here, so only the HTML can bring it back.
    await openMarkdown('- 1. one\n  2. two\n', 'numbered.md');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('1. one\n2. two');
    await openMarkdown('Target.\n', 'target3.md');
    await editor.click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('ControlOrMeta+v');
    await expect(editor).toContainText('two', { timeout: 3000 });
    await expect(editor.locator('ul > li > ol > li')).toHaveText(['one', 'two']);
  });

  test('a multi-line copy that starts or ends partway through a structure is still clean Markdown', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');
    // Copies from just before `from` to just after `to`; `edge` instead starts at the END of
    // `from`'s line and stops at the START of `to`'s.
    const copySpan = async (from: string, to: string, edge = false) => {
      await page.evaluate(() => navigator.clipboard.writeText(''));
      await editor.evaluate((el, o) => {
        const ed = (el as any).editor;
        const range: { from?: number; to?: number } = {};
        ed.state.doc.descendants((node: any, pos: number) => {
          if (!node.isTextblock) return;
          const a = node.textContent.indexOf(o.from);
          const b = node.textContent.indexOf(o.to);
          if (a >= 0 && range.from === undefined) range.from = o.edge ? pos + 1 + node.content.size : pos + 1 + a;
          if (b >= 0 && range.to === undefined) range.to = o.edge ? pos + 1 : pos + 1 + b + o.to.length;
        });
        if (range.from === undefined || range.to === undefined) throw new Error('copySpan: text not found');
        ed.chain().focus().setTextSelection(range).run();
      }, { from, to, edge });
      await page.keyboard.press('ControlOrMeta+c');
      return page.evaluate(() => navigator.clipboard.readText());
    };

    await openMarkdown([
      'Intro.', '', '* top', '  * mid', '    * [ ] deep one', '    * [x] deep two', '  * mid two', '* last', '', '## Next', '',
      '| A | B |', '| :-- | --- |', '| uno | dos |', '| tres | cuatro |', '| cinco | seis |', '', 'After.', '',
    ].join('\n'), 'partial.md');
    await expect(editor.locator('td').first()).toBeVisible();

    // The file's own `*` bullets, and no markers for the parents the selection left out.
    expect(await copySpan('deep one', 'deep two')).toBe('* [ ] deep one\n* [x] deep two');
    expect(await copySpan('one', 'deep two')).toBe('* [ ] one\n* [x] deep two');
    expect(await copySpan('deep two', 'last')).toBe('* [x] deep two\n* mid two\n* last');
    // An item with its sublist is several lines, so it keeps its own marker.
    expect(await copySpan('mid', 'deep two')).toBe('* mid\n  * [ ] deep one\n  * [x] deep two');
    // Lines only touched at their edge leave nothing behind; what's left is one line, so literal.
    expect(await copySpan('mid two', 'Next', true)).toBe('last');
    expect(await copySpan('Intro.', 'mid two', true)).toBe('* top\n  * mid\n    * [ ] deep one\n    * [x] deep two');
    // Out of a table from partway through a body row: nothing is dropped or shifted a column.
    expect(await copySpan('cuatro', 'After.')).toBe('|  | cuatro |\n| --- | --- |\n| cinco | seis |\n\nAfter.');
    expect(await copySpan('Next', 'uno')).toBe('## Next\n\n| A | B |\n| :--- | --- |\n| uno |  |');
  });

  test('Copy as Markdown (Edit menu or right-click) copies the selection\'s source, right-click Copy matches Cmd+C, and no selection shows no menu', async () => {
    ({ app, page } = await launchApp());
    const editor = page.locator('.tiptap:visible');
    const clip = () => page.evaluate(() => navigator.clipboard.readText());

    const md = '# Heading\n\nSome **bold** and [a link](https://example.com).\n\n- one\n- [x] two\n  - [ ] nested **bold** task\n';
    await openMarkdown(md, 'copy-md.md');
    await expect(editor.locator('strong').first()).toHaveText('bold', { timeout: 5000 });
    await editor.locator('h1').click();
    await page.keyboard.press('ControlOrMeta+a');
    await page.evaluate(() => navigator.clipboard.writeText(''));
    await clickMenuItem(app, 'Edit', 'Copy as Markdown');
    await expect.poll(clip).toBe(md.trimEnd());
    // Text inside one nested item: its Markdown, without any item's "- [ ]" marker.
    await editor.locator('li li p').click({ clickCount: 3 });
    await clickMenuItem(app, 'Edit', 'Copy as Markdown');
    await expect.poll(clip).toBe('nested **bold** task');

    await openMarkdown('Some **bold** text.\n\nOther line.\n', 'ctx.md');
    const para = editor.locator('p', { hasText: 'Some' });
    await expect(editor.locator('strong')).toHaveText('bold', { timeout: 5000 });
    await para.click({ clickCount: 3 });
    await para.click({ button: 'right' });
    await page.locator('.qa-text-copy-markdown').click();
    await expect(page.locator('.qa-text-menu')).toHaveCount(0);
    await expect.poll(clip).toBe('Some **bold** text.');

    await para.click({ button: 'right' });
    await page.locator('.qa-text-copy').click();
    await expect.poll(clip).toBe('Some bold text.');

    await editor.locator('p', { hasText: 'Other' }).click();
    await editor.locator('p', { hasText: 'Other' }).click({ button: 'right' });
    await expect(page.locator('.qa-text-menu')).toHaveCount(0);
  });
});

test.describe('Tilde escaping', { tag: '@clipboard' }, () => {
  test('a lone ~ is neither escaped on save nor on copy, while a literal ~~ stays escaped so it is not a strikethrough', async () => {
    ({ app, page } = await launchApp());
    const para = page.locator('.tiptap:visible p').first();

    let tmpFile = await openMarkdown('approx ~5 items\n', 'lone.md');
    await para.click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type(' here');
    expect(await saveAndRead(tmpFile)).toBe('approx ~5 items here\n');
    await para.click({ clickCount: 3 });
    await page.keyboard.press('ControlOrMeta+c');
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('approx ~5 items here');

    // Round-trips: the escaped pair is text, the unescaped pair is a strike mark.
    tmpFile = await openMarkdown('literal \\~\\~notstruck\\~\\~ and ~~struck~~ here\n', 'double.md');
    await expect(page.locator('.tiptap:visible s')).toHaveText('struck');
    await expect(para).toContainText('~~notstruck~~');
    await para.click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe('literal \\~\\~notstruck\\~\\~ and ~~struck~~ here!\n');
  });
});

test.describe('Highlights and text colors', () => {
  // Select "beta" in a first paragraph of "alpha beta".
  async function selectBeta() {
    await page.locator('.tiptap:visible p').first().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowLeft');
    await expect.poll(() => page.evaluate(() => window.getSelection()!.toString())).toBe('beta');
  }

  test('colors and highlights nest with links and code and round-trip unchanged; unknown colors and prose == stay literal', async () => {
    ({ app, page } = await launchApp());
    const ed = page.locator('.tiptap:visible');
    const source = [
      '=={blue}blue hl== and ==plain hl== and =={yellow}named yellow==',
      '[red text]{red} and **bold [red]{red}**',
      'x [see [docs](a.md) here]{red} y',
      '=={purple}see [docs](b.md) here==',
      '[read the [docs]{green}](c.md)',
      '==a `code` b== and [c `d`]{orange}',
      'end',
    ].join('\n\n') + '\n';
    let tmpFile = await openMarkdown(source, 'nesting.md');

    await expect(ed.locator('mark[data-color="blue"]')).toHaveText('blue hl');
    await expect(ed.locator('mark:not([data-color])')).toHaveText(['plain hl', 'a code b']);
    await expect(ed.locator('mark[data-color="yellow"]')).toHaveText('named yellow');
    await expect(ed.locator('span[data-text-color="red"] strong')).toHaveText('red');
    await expect(ed.locator('span[data-text-color="red"] a[href="a.md"]')).toHaveText('docs');
    // ONE continuous highlight element with the link inside it, not three pieces around it.
    await expect(ed.locator('mark[data-color="purple"]')).toHaveCount(1);
    await expect(ed.locator('mark[data-color="purple"] a[href="b.md"]')).toHaveText('docs');
    // A colored span inside link text leaves it a link: every word still carries the href.
    await expect(ed.locator('a[href="c.md"]')).toHaveText(['read the ', 'docs']);
    await expect(ed.locator('span[data-text-color="green"] a[href="c.md"]')).toHaveText('docs');
    // Inline code keeps the highlight / color around it instead of excluding it.
    await expect(ed.locator('mark code')).toHaveText('code');
    await expect(ed.locator('span[data-text-color="orange"] code')).toHaveText('d');

    await ed.locator('p').last().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe(source.replace(/end\n$/, 'end!\n'));

    await openMarkdown('unknown [x]{chartreuse} stays\n', 'unknown.md');
    await expect(ed.locator('p').first()).toHaveText('unknown [x]{chartreuse} stays');
    await expect(ed.locator('span[data-text-color]')).toHaveCount(0);

    // Typed `==` is escaped on save so it never reloads as a highlight; spaced `==`
    // can never open or close one, so it is left alone.
    tmpFile = await openMarkdown('x\n', 'typed.md');
    await ed.locator('p').first().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('a==b==c and p == q');
    const saved = await saveAndRead(tmpFile);
    expect(saved).toBe('xa\\=\\=b\\=\\=c and p == q\n');
    await openMarkdown(saved, 'reloaded.md');
    await expect(ed.locator('p').first()).toHaveText('xa==b==c and p == q');
    await expect(ed.locator('mark')).toHaveCount(0);
  });

  test('the highlight toggle and the palette menus set and clear text and highlight colors, saved as MDE syntax', async () => {
    ({ app, page } = await launchApp());

    let tmpFile = await openMarkdown('alpha beta\n', 'toggle.md');
    await selectBeta();
    await page.locator('.qa-highlight-toggle').click();
    expect(await saveAndRead(tmpFile)).toBe('alpha ==beta==\n');

    tmpFile = await openMarkdown('alpha beta\n', 'palette.md');
    await selectBeta();
    await page.locator('.qa-text-color-btn').click();
    await page.locator('.qa-text-color-menu .qa-swatch-red').click();
    await expect(page.locator('.qa-text-color-menu')).toHaveCount(0);
    await expect(page.locator('.tab.active .tab-dirty-dot')).toHaveCount(1);
    expect(await saveAndRead(tmpFile)).toBe('alpha [beta]{red}\n');

    await page.locator('.qa-highlight-btn').click();
    await page.locator('.qa-highlight-menu .qa-swatch-blue').click();
    expect(await saveAndRead(tmpFile)).toBe('alpha =={blue}[beta]{red}==\n');

    // Picking yellow is the plain highlight, not a named one.
    await page.locator('.qa-highlight-btn').click();
    await page.locator('.qa-highlight-menu .qa-swatch-yellow').click();
    expect(await saveAndRead(tmpFile)).toBe('alpha ==[beta]{red}==\n');

    await page.locator('.qa-text-color-btn').click();
    await page.locator('.qa-text-color-menu .qa-swatch-none').click();
    await page.locator('.qa-highlight-btn').click();
    await page.locator('.qa-highlight-menu .qa-swatch-none').click();
    expect(await saveAndRead(tmpFile)).toBe('alpha beta\n');
  });

  test('a link inside color keeps link styling and follows on Cmd+click; palette shades and native scrollbars follow the theme', async () => {
    ({ app, page } = await launchApp());
    const ed = page.locator('.tiptap:visible');

    const tmpFile = await openMarkdown('[plain](a.md) then [red [inred](a.md) text]{red} then =={blue}[inhl](a.md)==\n', 'links.md');
    fs.writeFileSync(path.join(path.dirname(tmpFile), 'a.md'), '# Target\n\nHello from a.\n');
    const style = (sel: string) => ed.locator(sel).evaluate(el => {
      const s = getComputedStyle(el);
      return `${s.color} ${s.textDecorationLine}`;
    });
    const plain = await style('a:text("plain")');
    expect(plain).toContain('underline');
    expect(await style('span[data-text-color="red"] a')).toBe(plain);
    expect(await style('mark[data-color="blue"] a')).toBe(plain);
    await ed.locator('span[data-text-color="red"] a').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.locator('.tab')).toHaveCount(2);
    await expect(ed).toContainText('Hello from a.');

    await openMarkdown('=={blue}blue== and [red]{red}\n', 'theme.md');
    const luminance = (sel: string, prop: 'backgroundColor' | 'color') => page.locator(sel).first().evaluate((el, p) => {
      const [r, g, b] = getComputedStyle(el)[p as 'color'].match(/\d+/g)!.map(Number);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    }, prop);
    // Also returns the computed color-scheme: without one, Chromium draws legacy
    // (always-shown) macOS scrollbars bright white in dark mode.
    const setTheme = (t: string) => page.evaluate(th => {
      document.documentElement.setAttribute('data-theme', th);
      return getComputedStyle(document.documentElement).colorScheme;
    }, t);
    const measure = async () => ({
      mark: await luminance('.tiptap:visible mark', 'backgroundColor'),
      swatch: await luminance('.qa-highlight-menu .qa-swatch-blue', 'backgroundColor'),
      text: await luminance('.tiptap:visible span[data-text-color]', 'color'),
    });

    await page.locator('.qa-highlight-btn').click();
    expect(await setTheme('light')).toBe('light');
    const light = await measure();
    expect(await setTheme('dark')).toBe('dark');
    const dark = await measure();

    // Pale highlight in light mode, deep one in dark mode; text colors go the other way.
    expect(dark.mark).toBeLessThan(light.mark - 60);
    expect(dark.swatch).toBeLessThan(light.swatch - 60);
    expect(dark.text).toBeGreaterThan(light.text + 30);
  });
});

test.describe('Paragraph spacing', () => {
  test('paragraph-to-paragraph gap is double the gap under a heading', async () => {
    ({ app, page } = await launchApp());
    await openMarkdown('# Title\n\nUnder heading.\n\nSecond paragraph.\n\n- a list item\n\nAfter the list.\n');

    const margins = await page.evaluate(() => {
      const paras = Array.from(document.querySelectorAll('.tiptap > p')) as HTMLElement[];
      const top = (el: HTMLElement) => parseFloat(getComputedStyle(el).marginTop);
      return {
        underHeading: top(paras[0]),
        betweenParas: top(paras[1]),
        afterList: top(paras[2]),
      };
    });

    expect(margins.betweenParas).toBeCloseTo(margins.underHeading * 2, 1);
    expect(margins.afterList).toBeCloseTo(margins.betweenParas, 1);
  });
});

test.describe('Save guard against our own writes', () => {
  test('a write matching the file, or an autosave queued before a manual save, is not a conflict', async () => {
    ({ app, page } = await launchApp());

    // The guard stops us clobbering a version the user has not seen. When the bytes on
    // disk are IDENTICAL to what we were about to write, a stale hash must not conflict.
    const guardFile = path.join(makeTmpDir(), 'guard.md');
    fs.writeFileSync(guardFile, '# Same\n');
    const same = await page.evaluate(
      (fp) => window.mde.writeFileIfUnchanged(fp, '# Same\n', 'stalehash'),
      guardFile
    );
    expect(same.conflict).toBe(false);
    expect(fs.readFileSync(guardFile, 'utf-8')).toBe('# Same\n');
    // ...but a genuine divergence still refuses the write.
    const diverged = await page.evaluate(
      (fp) => window.mde.writeFileIfUnchanged(fp, '# Clobbered\n', 'stalehash'),
      guardFile
    );
    expect(diverged.conflict).toBe(true);
    expect(fs.readFileSync(guardFile, 'utf-8')).toBe('# Same\n');

    // Cmd+S while an autosave is pending: the queued timer must not quote the hash
    // from before our own save, or the guard raises a banner on a file nothing touched.
    const wasOn = await page.evaluate(() => window.mde.getAutosave());
    try {
      await page.evaluate(() => window.mde.setAutosave(true));
      const tmpFile = await openMarkdown('start\n', 'autosave.md');
      const editor = page.locator('.tiptap');

      await editor.click();
      await page.keyboard.press('ControlOrMeta+ArrowRight');
      await page.keyboard.type(' one');
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.send('save-file');
      });
      await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
      // More typing, so the autosave that follows has genuinely new content to write.
      await page.keyboard.type(' two');
      await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);

      // The autosave (1s debounce) must land, not conflict.
      await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });
      await expect(page.locator('.conflict-banner')).toHaveCount(0);
      expect(fs.readFileSync(tmpFile, 'utf-8')).toBe('start one two\n');
    } finally {
      await page.evaluate((on) => window.mde.setAutosave(on), wasOn);
    }
  });
});

test.describe('Code fences are not list structure', () => {
  test('a list inside a code fence does not get a {LIST_SEPARATOR} placeholder', async () => {
    // splitLooseLists inserts a placeholder to break loose lists apart. Inside a fence
    // that text is the user's code sample -- it showed up in the editor and was written
    // straight back to their file on save.
    ({ app, page } = await launchApp());
    const source = '# Doc\n\n```\n- one\n\n- two\n```\n\n- real one\n\n- real two\n';
    const tmpFile = await openMarkdown(source, 'fenced.md');

    await expect(page.locator('.tiptap pre')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('.tiptap')).not.toContainText('LIST_SEPARATOR');
    // The loose list OUTSIDE the fence still splits into two lists.
    await expect(page.locator('.tiptap > ul')).toHaveCount(2);

    await page.locator('.tiptap h1').click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe(source.replace('# Doc', '# Doc!'));
  });
});

test.describe('Sidebar layout', () => {
  test('the project header stays pinned flush with the top of the scroll area while the file list scrolls', async () => {
    ({ app, page } = await launchApp());
    const tmpDir = makeTmpDir();
    for (let i = 0; i < 60; i++) {
      fs.writeFileSync(path.join(tmpDir, `file-${String(i).padStart(2, '0')}.md`), `# ${i}\n`);
    }
    await openProject(tmpDir);

    const header = page.locator('.tree-root-header');
    await expect(header).toBeVisible({ timeout: 5000 });

    const offsets = await page.evaluate(async () => {
      const scroller = document.querySelector('.sidebar-content') as HTMLElement;
      const head = document.querySelector('.tree-root-header') as HTMLElement;
      scroller.scrollTop = 300;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {
        scrolled: scroller.scrollTop,
        gap: head.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
      };
    });

    expect(offsets.scrolled).toBeGreaterThan(0); // the list really did scroll
    // Zero, not merely "did not scroll away": a scrollport padding-top once left a
    // transparent band above the pinned header that file rows visibly scrolled through.
    expect(offsets.gap).toBe(0);
    await expect(header).toBeVisible();
  });
});

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

// A 1x1 PNG.
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test.describe('Images', () => {
  test('clicking an image in the explorer shows it read-only and scaled to fit without touching the file, or an error if it cannot be decoded', async () => {
    ({ app, page } = await launchApp());
    const tmpDir = makeTmpDir();
    const pngPath = path.join(tmpDir, 'dot.png');
    const svgPath = path.join(tmpDir, 'wide.svg');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="4000" height="1000"><rect width="4000" height="1000" fill="red"/></svg>';
    fs.writeFileSync(pngPath, PNG_BYTES);
    fs.writeFileSync(svgPath, svg);
    fs.writeFileSync(path.join(tmpDir, 'broken.png'), 'not an image');
    await openProject(tmpDir);

    await page.locator('.sidebar .tree-name').filter({ hasText: /^dot\.png$/ }).click();
    const img = page.locator('.qa-image-preview img');
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), { timeout: 5000 }).toBe(1);
    await expect(page.locator('.tab.active')).toContainText('dot.png');
    await expect(page.locator('.qa-tree-file-image .qa-tree-file-icon').first()).toHaveClass(/bi-file-earmark-image/);
    await expect(page.locator('.ProseMirror:visible')).toHaveCount(0);
    await expect(page.locator('.toolbar')).toHaveCount(0);
    await expect(page.locator('.qa-import-bar')).toHaveCount(0);

    // A single click is tentative, so the next image replaces this tab rather than adding one.
    await page.locator('.sidebar .tree-name').filter({ hasText: /^wide\.svg$/ }).click();
    await expect(page.locator('.tab')).toHaveCount(1);
    await expect(page.locator('.tab.active')).toContainText('wide.svg');
    await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), { timeout: 5000 }).toBe(4000);
    const fit = await img.evaluate((el: HTMLImageElement) => ({ img: el.getBoundingClientRect().width, pane: el.parentElement!.getBoundingClientRect().width }));
    expect(fit.img).toBeGreaterThan(0);
    expect(fit.img).toBeLessThanOrEqual(fit.pane);

    expect(fs.readFileSync(pngPath)).toEqual(PNG_BYTES);
    expect(fs.readFileSync(svgPath, 'utf8')).toBe(svg);

    await page.locator('.sidebar .tree-name').filter({ hasText: /^broken\.png$/ }).click();
    await expect(page.locator('.qa-image-preview-error')).toContainText('broken.png', { timeout: 5000 });
    await expect(page.locator('.qa-image-preview img')).toHaveCount(0);
  });

  test('every form of image reference, and image syntax inside code, survives load, edit, and save byte-for-byte', async () => {
    ({ app, page } = await launchApp());
    const ed = page.locator('.tiptap:visible');
    const appendBang = async () => {
      await ed.locator('p').last().click();
      await page.keyboard.press('ControlOrMeta+ArrowRight');
      await page.keyboard.type('!');
    };

    // Each of these is one markdown-it would normalize if rebuilt from attrs: angle brackets
    // and a space, non-ASCII, an entity, a title, inline markup in the alt, a link wrapper.
    let source = [
      '# Gallery',
      '![a cat](cat.png)',
      'Text before ![inline *pic*_x_](img/a.png "A title") and after.',
      '![spaced](<my cat.png>) and ![accent](café.png) and ![amp](a&amp;b.png)',
      '[![badge](https://example.com/badge.svg)](https://example.com)',
      '> ![quoted](q.png)',
      '- ![in a list](l.png)\n- [ ] ![in a task](t.png)',
      '| a | b |\n| --- | --- |\n| ![cell](c.png) | x |',
      '![remote](https://example.com/x.png)',
      'end',
    ].join('\n\n') + '\n';
    let tmpFile = await openMarkdown(source, 'gallery.md');
    await expect(ed.locator('.image-node')).toHaveCount(11);
    await appendBang();
    expect(await saveAndRead(tmpFile)).toBe(source.replace(/end\n$/, 'end!\n'));

    source = 'Write `![alt](path.png)` inline.\n\n```markdown\n![a cat](cat.png)\n```\n\nend\n';
    tmpFile = await openMarkdown(source, 'syntax-guide.md');
    await expect(ed.locator('code').first()).toHaveText('![alt](path.png)');
    await expect(ed.locator('.image-node')).toHaveCount(0);
    await appendBang();
    expect(await saveAndRead(tmpFile)).toBe(source.replace(/end\n$/, 'end!\n'));
  });

  test('image paths resolve from the document folder, including ../; missing, Obsidian-only, and non-image references show why and save unchanged', async () => {
    ({ app, page } = await launchApp());
    const ed = page.locator('.tiptap:visible');
    const missing = ed.locator('.qa-image-missing');
    const openAt = async (file: string, source: string) => {
      fs.writeFileSync(file, source);
      await openFile(file);
      await expect(page.locator('.tab.active')).toContainText(path.basename(file), { timeout: 5000 });
    };

    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, 'pics'));
    fs.writeFileSync(path.join(dir, 'pics', 'dot one.png'), PNG_BYTES);
    await openAt(path.join(dir, 'relative.md'), '![a dot](<pics/dot one.png>)\n\n![a dot](./pics/dot%20one.png)\n');
    const imgs = ed.locator('.image-node img');
    await expect(imgs).toHaveCount(2, { timeout: 5000 });
    await expect.poll(() => imgs.evaluateAll(els => els.map(e => (e as HTMLImageElement).naturalWidth))).toEqual([1, 1]);
    await expect(missing).toHaveCount(0);

    const tmpFile = await openMarkdown('![gone](nope/missing.png)\n\nend\n', 'missing.md');
    await expect(missing).toHaveCount(1, { timeout: 5000 });
    await expect(missing).toContainText("nope/missing.png can't be found");
    await ed.locator('p').last().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');
    expect(await saveAndRead(tmpFile)).toBe('![gone](nope/missing.png)\n\nend!\n');

    // An Obsidian-style vault: the note is two folders down, attachments live at the root.
    // Wikilink embeds and shortest-path links are vault-wide lookups MDE doesn't do; they must
    // still survive an edit and a save byte-for-byte.
    const vault = makeTmpDir();
    fs.mkdirSync(path.join(vault, 'attachments'));
    fs.mkdirSync(path.join(vault, 'docs', 'blah'), { recursive: true });
    fs.writeFileSync(path.join(vault, 'attachments', '2026-0916-progress-1.png'), PNG_BYTES);
    const file = path.join(vault, 'docs', 'blah', 'progress.md');
    const source = [
      '![progress](../../attachments/2026-0916-progress-1.png)',
      '![[2026-0916-progress-1.png]]',
      '![](2026-0916-progress-1.png)',
      'See [[Some Note|the alias]], [[my_note#A Heading]] and ![[diagram 2.png|300]].',
      'end',
    ].join('\n\n') + '\n';
    await openAt(file, source);
    const img = ed.locator('.image-node img').first();
    await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 5000 }).toBe(1);
    await expect(ed.locator('p').nth(1)).toHaveText('![[2026-0916-progress-1.png]]');
    await expect(missing).toHaveCount(1);
    await expect(missing).toContainText("2026-0916-progress-1.png can't be found");
    await ed.locator('p').last().click();
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await page.keyboard.type('!');
    expect(await saveAndRead(file)).toBe(source.replace(/end\n$/, 'end!\n'));

    // A file that is there but is not an image says so, rather than "not found".
    const brokenDir = makeTmpDir();
    fs.writeFileSync(path.join(brokenDir, 'broken.png'), 'not really a png');
    await openAt(path.join(brokenDir, 'notimage.md'), '![x](broken.png)\n');
    await expect(missing).toContainText("broken.png can't be displayed", { timeout: 5000 });
  });

  // Big enough to click, unlike the 1x1 PNG.
  const BOX_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"><rect width="120" height="80" fill="teal"/></svg>';
  const boxImgs = () => page.locator('.tiptap:visible .image-node img');

  // Opens `name` beside a pics/box one.svg and waits for every image in it to decode.
  async function openBoxDoc(source: string, name: string): Promise<string> {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, 'pics'));
    fs.writeFileSync(path.join(dir, 'pics', 'box one.svg'), BOX_SVG);
    const file = path.join(dir, name);
    fs.writeFileSync(file, source);
    await openFile(file);
    await expect(page.locator('.tab.active')).toContainText(name, { timeout: 5000 });
    await expect.poll(() => boxImgs().evaluateAll(els => els.length > 0 && els.every(e => (e as HTMLImageElement).naturalWidth === 120)), { timeout: 5000 }).toBe(true);
    return file;
  }

  test('selecting an image shows its path in the corner; right-clicking reveals its file, and Remove deletes only that reference', async () => {
    ({ app, page } = await launchApp());
    await openBoxDoc('Before ![a box](<pics/box one.svg>) after\n', 'select.md');
    const label = page.locator('.qa-image-path');
    await expect(label).toBeHidden();

    await boxImgs().click();
    await expect(label).toBeVisible();
    await expect(label).toHaveText('pics/box one.svg');
    await page.keyboard.press('ControlOrMeta+ArrowRight');
    await expect(label).toBeHidden();
    // The headless window never has focus, so ProseMirror ignores native caret moves; place the
    // caret just before the image through the editor, then let ArrowRight step onto it.
    await page.locator('.tiptap:visible').evaluate((el) => (el as any).editor.commands.setTextSelection(8));
    await page.keyboard.press('ArrowRight');
    await expect(label).toBeVisible();

    const file = await openBoxDoc('Before ![a box](<pics/box one.svg>) after\n\n![gone](nope.png)\n', 'menu.md');
    await app.evaluate(({ shell }) => {
      (globalThis as Record<string, unknown>).__revealed = [];
      shell.showItemInFolder = (p: string) => {
        (((globalThis as Record<string, unknown>).__revealed) as string[]).push(p);
      };
    });
    await boxImgs().click({ button: 'right' });
    await page.locator('.qa-image-reveal').click();
    const revealed = await app.evaluate(() => (globalThis as Record<string, unknown>).__revealed);
    expect(revealed).toEqual([path.join(path.dirname(file), 'pics', 'box one.svg')]);
    await expect(page.locator('.qa-image-menu')).toHaveCount(0);

    // A missing image has no file to reveal, but can still be removed.
    await page.locator('.tiptap:visible .qa-image-missing').click({ button: 'right' });
    await expect(page.locator('.qa-image-menu')).toBeVisible();
    await expect(page.locator('.qa-image-reveal')).toHaveCount(0);
    await page.keyboard.press('Escape');

    await boxImgs().click({ button: 'right' });
    await page.locator('.qa-image-remove').click();
    await page.locator('.qa-delete-image-keep').click();
    await expect(page.locator('.tiptap:visible .image-node')).toHaveCount(1);
    expect(await saveAndRead(file)).toBe('Before  after\n\n![gone](nope.png)\n');
  });

  test('deleting the last reference to an image on disk asks first (Cancel, Delete File, Keep File); a missing or still-shown file does not ask', async () => {
    ({ app, page } = await launchApp());
    // Records shell.trashItem calls instead of touching the real Trash.
    await app.evaluate(({ shell }) => {
      const trashed: string[] = (globalThis as any).__trashed = [];
      shell.trashItem = async (p: string) => { trashed.push(p); };
    });
    const trashed = () => app.evaluate(() => (globalThis as any).__trashed as string[]);
    const nodes = page.locator('.tiptap:visible .image-node');
    const dialog = page.locator('.qa-delete-image');
    const BOX_DOC = 'Before ![a box](<pics/box one.svg>) after\n';

    await openBoxDoc(BOX_DOC, 'cancel.md');
    await boxImgs().click();
    await page.keyboard.press('Backspace');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('pics/box one.svg');
    await expect(nodes).toHaveCount(1);
    await page.locator('.qa-delete-image-cancel').click();
    await expect(dialog).toHaveCount(0);
    await expect(boxImgs()).toHaveCount(1);
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
    expect(await trashed()).toEqual([]);

    let file = await openBoxDoc(BOX_DOC, 'keep.md');
    await boxImgs().click();
    await page.keyboard.press('Backspace');
    await page.locator('.qa-delete-image-keep').click();
    await expect(nodes).toHaveCount(0);
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    expect(await saveAndRead(file)).toBe('Before  after\n');
    expect(await trashed()).toEqual([]);

    file = await openBoxDoc(BOX_DOC, 'trash.md');
    await boxImgs().click();
    await page.keyboard.press('Backspace');
    await page.locator('.qa-delete-image-trash').click();
    await expect(nodes).toHaveCount(0);
    const trashedBox = [path.join(path.dirname(file), 'pics', 'box one.svg')];
    await expect.poll(trashed).toEqual(trashedBox);
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    expect(await saveAndRead(file)).toBe('Before  after\n');

    // The missing one first, then one of the two references to the same file.
    file = await openBoxDoc('A ![a box](<pics/box one.svg>) B ![again](pics/box%20one.svg) C ![gone](nope.png) D\n', 'shared.md');
    await page.locator('.tiptap:visible .qa-image-missing').click({ button: 'right' });
    await page.locator('.qa-image-remove').click();
    await boxImgs().first().click({ button: 'right' });
    await page.locator('.qa-image-remove').click();
    await expect(nodes).toHaveCount(1);
    await expect(dialog).toHaveCount(0);
    // The last reference does ask.
    await boxImgs().click({ button: 'right' });
    await page.locator('.qa-image-remove').click();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await saveAndRead(file)).toBe('A  B ![again](pics/box%20one.svg) C  D\n');
    expect(await trashed()).toEqual(trashedBox);
  });
});

test.describe('Pasting images', () => {
  // Dispatches a paste at the end of the document. `files` are PNGs by name.
  async function paste(clip: { html?: string; text?: string; files?: string[] }) {
    const ed = page.locator('.tiptap:visible');
    // A click can't place the caret: the headless window never has focus (see the Images tests).
    // focus() lands in a requestAnimationFrame; wait it out, or it steals focus back from the dialog
    // and a later fill() types into the document instead of the folder field.
    await ed.evaluate((el) => new Promise<void>((resolve) => {
      (el as any).editor.commands.focus('end');
      requestAnimationFrame(() => resolve());
    }));
    await ed.evaluate((el, { clip, png }) => {
      const dt = new DataTransfer();
      if (clip.html) dt.setData('text/html', clip.html);
      if (clip.text) dt.setData('text/plain', clip.text);
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      for (const name of clip.files || []) dt.items.add(new File([bytes], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, { clip, png: PNG_BYTES.toString('base64') });
  }

  const pngsIn = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

  test('a pasted screenshot is saved to images/ beside the document, a chosen folder, or a ../ folder, never overwriting a file', async () => {
    ({ app, page } = await launchApp());
    const img = page.locator('.tiptap:visible .image-node img');

    let file = await openMarkdown('Shot:\n', 'notes.md');
    const imagesDir = path.join(path.dirname(file), 'images');
    // Cancel first: nothing inserted, nothing written.
    await paste({ files: ['image.png'] });
    await expect(page.locator('.qa-paste-images-folder')).toHaveValue('images');
    await page.locator('.qa-paste-images-cancel').click();
    await expect(page.locator('.qa-paste-images')).toHaveCount(0);
    await expect(page.locator('.tiptap:visible .image-node')).toHaveCount(0);
    expect(fs.existsSync(imagesDir)).toBe(false);

    await paste({ files: ['image.png'] });
    await page.locator('.qa-paste-images-save').click();
    await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 5000 }).toBe(1);
    const [saved] = pngsIn(imagesDir);
    expect(saved).toMatch(/^pasted-\d{4}-\d{2}-\d{2}-\d{6}\.png$/);
    expect(fs.readFileSync(path.join(imagesDir, saved))).toEqual(PNG_BYTES);
    expect(await saveAndRead(file)).toBe(`Shot:![](images/${saved})\n`);

    file = await openMarkdown('x\n', 'existing.md');
    const dir = path.join(path.dirname(file), 'my pics');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'diagram.png'), 'original');
    await paste({ files: ['diagram.png'] });
    await page.locator('.qa-paste-images-folder').fill('my pics');
    await page.locator('.qa-paste-images-folder').press('Enter');
    await expect(img).toHaveCount(1);
    expect(pngsIn(dir)).toEqual(['diagram-2.png', 'diagram.png']);
    expect(fs.readFileSync(path.join(dir, 'diagram.png'), 'utf8')).toBe('original');
    expect(await saveAndRead(file)).toBe('x![](<my pics/diagram-2.png>)\n');

    const vault = makeTmpDir();
    fs.mkdirSync(path.join(vault, 'docs', 'blah'), { recursive: true });
    file = path.join(vault, 'docs', 'blah', 'progress.md');
    fs.writeFileSync(file, 'x\n');
    await openFile(file);
    await expect(page.locator('.tab.active')).toContainText('progress.md', { timeout: 5000 });
    await expect(page.locator('.tiptap:visible p')).toHaveText('x', { timeout: 5000 });
    await paste({ files: ['chart.png'] });
    await page.locator('.qa-paste-images-folder').fill('../../attachments');
    await page.locator('.qa-paste-images-save').click();
    await expect.poll(() => img.evaluate((e) => (e as HTMLImageElement).naturalWidth), { timeout: 5000 }).toBe(1);
    expect(pngsIn(path.join(vault, 'attachments'))).toEqual(['chart.png']);
    expect(await saveAndRead(file)).toBe('x![](../../attachments/chart.png)\n');
  });

  test('pasted web content can keep its images as links, drop them, or download them; an image copied within MDE pastes without asking', async () => {
    const http = await import('http');
    const server = http.createServer((req, res) => {
      if (req.url === '/pics/remote%20dot.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end(PNG_BYTES); } else { res.writeHead(404); res.end(); }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const dataUri = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
    try {
      ({ app, page } = await launchApp());

      let file = await openMarkdown('start\n', 'links.md');
      const html = `<p>Look <img src="${dataUri}" alt="embedded"> at <img src="https://example.invalid/cat.png" alt="cat"></p>`;
      await paste({ html, text: 'Look at' });
      await expect(page.locator('.qa-paste-images')).toContainText('only be saved or removed');
      await page.locator('.qa-paste-images-links').click();
      await expect(page.locator('.tiptap:visible')).toContainText('Look');
      // The embedded image is dropped, never inlined as a data: URL.
      expect(await saveAndRead(file)).toBe('startLook at ![cat](https://example.invalid/cat.png)\n');

      await paste({ html, text: 'Look at' });
      await page.locator('.qa-paste-images-remove').click();
      await expect(page.locator('.tiptap:visible .image-node')).toHaveCount(1);
      expect(await saveAndRead(file)).toBe('startLook at ![cat](https://example.invalid/cat.png)Look at\n');
      expect(fs.existsSync(path.join(path.dirname(file), 'images'))).toBe(false);

      file = await openMarkdown('start\n', 'download.md');
      await paste({
        html: `<p>A <img src="${base}/pics/remote%20dot.png" alt="r"> B <img src="${dataUri}" alt="e"> C <img src="${base}/missing.png" alt="m"></p>`,
        text: 'A B C',
      });
      await page.locator('.qa-paste-images-folder').fill('assets');
      await page.locator('.qa-paste-images-save').click();
      await expect(page.locator('.toast')).toContainText('1 image could not be saved');
      const assets = path.join(path.dirname(file), 'assets');
      const files = pngsIn(assets);
      expect(files).toHaveLength(2);
      expect(files).toContain('remote-dot.png');
      const embedded = files.find((f) => f !== 'remote-dot.png')!;
      expect(embedded).toMatch(/^pasted-.*-2\.png$/);
      expect(await saveAndRead(file)).toBe(`startA ![r](assets/remote-dot.png) B ![e](assets/${embedded}) C ![m](${base}/missing.png)\n`);

      file = await openMarkdown('start\n', 'internal.md');
      await paste({ html: '<p data-pm-slice="1 1 []"><img src="https://example.invalid/cat.png" alt="cat"></p>', text: '' });
      await expect(page.locator('.tiptap:visible .image-node')).toHaveCount(1);
      await expect(page.locator('.qa-paste-images')).toHaveCount(0);
      expect(await saveAndRead(file)).toBe('start![cat](https://example.invalid/cat.png)\n');
    } finally {
      server.close();
    }
  });

  // Fires a drag event carrying the named PNG files (or a .md file) at the given point.
  async function dragFiles(type: 'dragenter' | 'dragleave' | 'drop', names: string[], at: { x: number; y: number }) {
    await page.evaluate(({ type, names, at, png }) => {
      const dt = new DataTransfer();
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
      for (const name of names) dt.items.add(new File([bytes], name, { type: name.endsWith('.png') ? 'image/png' : 'text/markdown' }));
      const target = document.elementFromPoint(at.x, at.y)!;
      target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, clientX: at.x, clientY: at.y, bubbles: true, cancelable: true }));
    }, { type, names, at, png: PNG_BYTES.toString('base64') });
  }

  test('a dropped image file or the toolbar Insert Image picker takes the paste dialog and copies the image in where it was put', async () => {
    ({ app, page } = await launchApp());
    const img = page.locator('.tiptap:visible .image-node img');

    let file = await openMarkdown('first\n\nsecond\n', 'dropped.md');
    const box = (await page.locator('.tiptap:visible p').first().boundingBox())!;
    const at = { x: box.x + box.width - 2, y: box.y + box.height / 2 };
    // Dragging only images shows the drop cursor, not the full-window "Drop to open" wash.
    await dragFiles('dragenter', ['dot.png'], at);
    await expect(page.locator('.drop-overlay')).toHaveCount(0);
    await dragFiles('dragleave', ['dot.png'], at);
    await dragFiles('dragenter', ['other.md'], at);
    await expect(page.locator('.drop-overlay')).toHaveCount(1);
    await dragFiles('drop', ['dot.png'], at);
    await expect(page.locator('.drop-overlay')).toHaveCount(0);
    await page.locator('.qa-paste-images-save').click();
    await expect(img).toHaveCount(1);
    // saveAndRead waits for the dirty dot to CLEAR, so it must have appeared first.
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    expect(pngsIn(path.join(path.dirname(file), 'images'))).toEqual(['dot.png']);
    expect(await saveAndRead(file)).toBe('first![](images/dot.png)\n\nsecond\n');

    file = await openMarkdown('first\n\nsecond\n', 'picked.md');
    const docDir = path.dirname(file);
    const elsewhere = makeTmpDir();
    fs.writeFileSync(path.join(elsewhere, 'chart one.png'), PNG_BYTES);
    // The stub records the folder the picker opened in, and answers with whatever is queued.
    await app.evaluate(({ dialog }) => {
      const g = globalThis as any;
      g.pickerOpenedIn = [];
      g.pickerAnswers = [];
      dialog.showOpenDialog = (async (_win: unknown, opts: Electron.OpenDialogOptions) => {
        g.pickerOpenedIn.push(opts.defaultPath);
        const filePaths = g.pickerAnswers.shift();
        return { canceled: !filePaths, filePaths: filePaths || [] };
      }) as any;
    });
    await page.locator('.tiptap:visible').evaluate((el) => (el as any).editor.commands.setTextSelection(6));
    // Cancelling the picker asks nothing more.
    await page.locator('.qa-insert-image').click();
    await expect.poll(() => app.evaluate(() => (globalThis as any).pickerOpenedIn)).toEqual([docDir]);
    await expect(page.locator('.qa-paste-images')).toHaveCount(0);

    await app.evaluate((_e, p) => { (globalThis as any).pickerAnswers.push([p]); }, path.join(elsewhere, 'chart one.png'));
    await page.locator('.qa-insert-image').click();
    await page.locator('.qa-paste-images-save').click();
    await expect(img).toHaveCount(1);
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    expect(fs.readdirSync(elsewhere)).toEqual(['chart one.png']);
    expect(fs.readFileSync(path.join(docDir, 'images', 'chart-one.png'))).toEqual(PNG_BYTES);
    expect(await saveAndRead(file)).toBe('first![](images/chart-one.png)\n\nsecond\n');
  });
});
