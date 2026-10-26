import { test, expect } from '@playwright/test';
import { launchApp } from './electron-helpers';
import { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

let app: ElectronApplication;
let page: Page;
let tmpDirs: string[] = [];

test.afterEach(async () => {
  if (app) await app.close();
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

// Each file gets its own name, so waiting on the active tab proves the new one is shown.
async function openMarkdown(content: string, name: string): Promise<string> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  tmpDirs.push(tmpDir);
  const tmpFile = path.join(tmpDir, name);
  fs.writeFileSync(tmpFile, content);
  await reopen(tmpFile);
  return tmpFile;
}

async function reopen(tmpFile: string) {
  await app.evaluate(({ BrowserWindow }, fp) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-file', fp);
  }, tmpFile);
  await expect(page.locator('.tab.active')).toContainText(path.basename(tmpFile), { timeout: 5000 });
}

const editor = () => page.locator('.tiptap:visible');

test('an arrow-selected HR shows its outline, and Enter at a parent\'s end or on an empty nested item adds child items, never a bare paragraph', async () => {
  ({ app, page } = await launchApp());

  await openMarkdown('above\n\n---\n\nbelow\n', 'hr.md');
  await editor().locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowDown');
  await expect(editor().locator('hr')).toHaveClass(/ProseMirror-selectednode/, { timeout: 2000 });

  // "new item" becomes the first child in the sublist, before child1.
  await openMarkdown('- parent\n  - child1\n  - child2\n', 'parent.md');
  const parentP = editor().locator(':scope > ul > li > p').first();
  await expect(parentP).toHaveText('parent');
  await parentP.click({ position: { x: 50, y: 10 } });
  await page.keyboard.press('End');
  await page.waitForTimeout(50);
  await page.keyboard.press('Enter');
  await page.keyboard.type('new item');
  await expect(editor().locator('li > ul > li > p')).toHaveText(['new item', 'child1', 'child2'], { timeout: 2000 });

  // Two Enters after child1 make two empty sibling items, with no bare <p> in the parent <li>.
  await openMarkdown('- parent\n  - child1\n  - child2\n', 'empty.md');
  const child1P = editor().locator('li > ul > li > p').first();
  await expect(child1P).toHaveText('child1');
  await child1P.click({ clickCount: 3 });
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect(editor().locator('li > ul > li')).toHaveCount(4);
  await expect(editor().locator('li > p + p')).toHaveCount(0);
});

test('Cmd+. folds and unfolds an item with children, and does nothing on a childless one', async () => {
  ({ app, page } = await launchApp());
  await openMarkdown('- parent\n  - child1\n  - child2\n- sibling\n', 'fold.md');

  const parentLi = editor().locator('li').first();
  const childList = parentLi.locator('ul');
  await parentLi.locator('p').first().click();
  await page.keyboard.press('ControlOrMeta+.');
  await expect(parentLi).toHaveClass(/folded/, { timeout: 2000 });
  await expect(childList).toBeHidden();
  await expect(editor()).toContainText('sibling');

  await page.keyboard.press('ControlOrMeta+.');
  await expect(parentLi).not.toHaveClass(/folded/, { timeout: 2000 });
  await expect(childList).toBeVisible();

  await editor().locator('li > ul > li > p').first().click({ position: { x: 20, y: 8 } });
  await page.waitForTimeout(100);
  await page.keyboard.press('ControlOrMeta+.');
  await page.waitForTimeout(100);
  await expect(editor().locator('li.folded')).toHaveCount(0);
});

test('a loose list with nested items splits into two lists and saves the blank line between them', async () => {
  ({ app, page } = await launchApp());
  const tmpFile = await openMarkdown('- item 1\n\n  - item 2\n    - item 3\n  - item 4\n\n- item 5\n', 'loose.md');
  await page.waitForTimeout(300);

  const lists = editor().locator(':scope > ul');
  await expect(lists).toHaveCount(2);
  await expect(lists.first()).toContainText('item 1');
  await expect(lists.first()).toContainText('item 4');
  await expect(lists.last()).toContainText('item 5');
  await expect(editor().locator(':scope > ul + p + ul')).toHaveCount(1);

  await editor().click();
  await page.keyboard.press('End');
  await page.keyboard.type(' ');
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('save-file');
  });
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(0, { timeout: 5000 });

  const saved = fs.readFileSync(tmpFile, 'utf-8');
  expect(saved).toMatch(/item 1/);
  expect(saved).toMatch(/item 4\n\n.*item 5/s);
});

test('a fold is restored on reopen, including on bold and special-character items, and survives an external change', async () => {
  ({ app, page } = await launchApp());
  const folded = () => editor().locator('li.folded');
  const foldFirst = async () => {
    await editor().locator(':scope > ul > li > p').first().click({ position: { x: 20, y: 8 } });
    await page.keyboard.press('ControlOrMeta+.');
    await expect(folded()).toHaveCount(1, { timeout: 2000 });
  };

  const parents = {
    'plain.md': 'parent',
    'bold.md': '**bold parent**',
    'special.md': '**True WYSIWYG** -- like Obsidian > & . ! ( \\\\, formatted text',
  };
  for (const [name, parent] of Object.entries(parents)) {
    const tmpFile = await openMarkdown(`- ${parent}\n  - child1\n  - child2\n- sibling\n`, name);
    await foldFirst();
    // Cmd+W is a menu accelerator that a synthetic keypress never reaches.
    await page.locator('.tab', { hasText: name }).locator('.tab-close').click();
    await expect(page.locator('.tab', { hasText: name })).toHaveCount(0);
    await reopen(tmpFile);
    await page.waitForTimeout(500);
    await expect(folded(), name).toHaveCount(1, { timeout: 2000 });
    await expect(editor().locator('li.folded > ul')).toBeHidden();
    await expect(editor()).toContainText('sibling');
  }

  // Change only the sibling on disk, keeping parent and children intact.
  const tmpFile = await openMarkdown('- parent\n  - child1\n  - child2\n- sibling\n', 'external.md');
  await foldFirst();
  await page.waitForTimeout(1100);
  fs.writeFileSync(tmpFile, '- parent\n  - child1\n  - child2\n- changed sibling\n');
  await expect(editor()).toContainText('changed sibling', { timeout: 10000 });
  await expect(folded()).toHaveCount(1, { timeout: 2000 });
  await expect(editor().locator('li.folded > ul')).toBeHidden();
});
