import { test, expect } from '@playwright/test';
import { launchApp, clickMenuItem } from './electron-helpers';
import { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

// The window around the document: what stands between unsaved work and an unload, and the
// menu bar and native theme.

let app: ElectronApplication;
let page: Page;
let tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  tmpDirs.push(dir);
  return dir;
}

test.afterEach(async () => {
  if (app) {
    // A test that failed while answering Cancel would otherwise veto its own teardown. Rejects
    // when the test itself quit the app.
    await answerMessageBoxes(DISCARD).catch(() => undefined);
    await app.close();
  }
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
});

const DISCARD = 0;
const CANCEL = 1;

async function answerMessageBoxes(response: number): Promise<void> {
  await app.evaluate((_electron, r) => { (globalThis as any).__messageBoxResponse = r; }, response);
}

function messageBoxes(): Promise<string[]> {
  return app.evaluate(() => (globalThis as any).__messageBoxes as string[]);
}

async function openWithUnsavedEdit(): Promise<string> {
  const file = path.join(makeTmpDir(), 'draft.md');
  fs.writeFileSync(file, 'Original.\n');
  await app.evaluate(({ BrowserWindow }, p) => BrowserWindow.getAllWindows()[0].webContents.send('open-file', p), file);
  await expect(page.locator('.tiptap')).toContainText('Original.');
  await page.locator('.tiptap').click();
  await page.keyboard.type('PRECIOUS ');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
  return file;
}

async function expectWorkIntact(): Promise<void> {
  // Outlasts an unload that was going to happen anyway.
  await page.waitForTimeout(500);
  expect(page.isClosed()).toBe(false);
  await expect(page.locator('.tiptap')).toContainText('PRECIOUS');
  await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
}

test.describe('Unsaved work', () => {
  test('closing a window asks before discarding unsaved changes: Cancel keeps the work, Close Anyway closes, and a clean window closes without asking', async () => {
    ({ app, page } = await launchApp());

    const opened = app.waitForEvent('window');
    await page.evaluate(dir => window.mde.openFolderInNewWindow(dir), makeTmpDir());
    const clean = await opened;
    await clean.waitForSelector('.app');
    const cleanClosed = clean.waitForEvent('close');
    await clean.evaluate(() => window.mde.closeWindow());
    await cleanClosed;
    expect(await messageBoxes()).toEqual([]);

    await openWithUnsavedEdit();
    await answerMessageBoxes(CANCEL);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await expectWorkIntact();
    expect(await messageBoxes()).toEqual([expect.stringContaining('unsaved changes')]);

    await answerMessageBoxes(DISCARD);
    const closed = page.waitForEvent('close');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await closed;
  });

  test('once saved, the window closes without asking', async () => {
    ({ app, page } = await launchApp());
    const file = await openWithUnsavedEdit();
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('save-file'));
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
    expect(fs.readFileSync(file, 'utf-8')).toContain('PRECIOUS');

    // Would veto the close if it were (wrongly) asked.
    await answerMessageBoxes(CANCEL);
    const closed = page.waitForEvent('close');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await closed;
  });

  test('View > Reload asks before discarding unsaved changes', async () => {
    ({ app, page } = await launchApp());
    await openWithUnsavedEdit();

    await answerMessageBoxes(CANCEL);
    await clickMenuItem(app, 'View', 'Reload');
    await expectWorkIntact();
    expect(await messageBoxes()).toHaveLength(1);

    await answerMessageBoxes(DISCARD);
    await clickMenuItem(app, 'View', 'Reload');
    await expect(page.locator('.tab')).toHaveCount(0);
    await page.waitForSelector('.app');

    // The reloaded window holds nothing unsaved, so it closes without asking.
    await answerMessageBoxes(CANCEL);
    const closed = page.waitForEvent('close');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await closed;
  });

  test('quitting asks before discarding unsaved changes, once however many windows have them', async () => {
    ({ app, page } = await launchApp());
    await openWithUnsavedEdit();
    const opened = app.waitForEvent('window');
    await page.evaluate(dir => window.mde.openFolderInNewWindow(dir), makeTmpDir());
    const second = await opened;
    await second.waitForSelector('.app');
    const secondFile = path.join(makeTmpDir(), 'second.md');
    fs.writeFileSync(secondFile, 'Second.\n');
    await (await app.browserWindow(second)).evaluate((w, p) => w.webContents.send('open-file', p), secondFile);
    await expect(second.locator('.tiptap')).toContainText('Second.');
    await second.locator('.tiptap').click();
    await second.keyboard.type('ALSO ');
    await expect(second.locator('.tab-dirty-dot')).toHaveCount(1);

    await answerMessageBoxes(CANCEL);
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await second.waitForTimeout(500);
    expect(page.isClosed()).toBe(false);
    expect(second.isClosed()).toBe(false);
    expect(await messageBoxes()).toEqual([expect.stringContaining('Quit anyway')]);

    await answerMessageBoxes(DISCARD);
    const exited = app.waitForEvent('close');
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await exited;
  });

  test('a Windows shutdown or sign-out is held back while there are unsaved changes, and only then', async () => {
    ({ app, page } = await launchApp());
    const sessionEndBlocked = () => app.evaluate(({ BrowserWindow }) => {
      let blocked = false;
      BrowserWindow.getAllWindows()[0].emit('query-session-end', { preventDefault: () => { blocked = true; } });
      return blocked;
    });
    expect(await sessionEndBlocked()).toBe(false);
    await openWithUnsavedEdit();
    expect(await sessionEndBlocked()).toBe(true);
  });

  test('an edit typed while Save As is writing stays unsaved, and the next save keeps it', async () => {
    ({ app, page } = await launchApp());
    await openWithUnsavedEdit();
    const copy = path.join(makeTmpDir(), 'copy.md');
    // Answers the save dialog, and holds the first write open until __releaseWrite is called.
    await app.evaluate(({ ipcMain }, target) => {
      const g = globalThis as any;
      ipcMain.removeHandler('show-save-dialog');
      ipcMain.handle('show-save-dialog', () => target);
      const write = (ipcMain as any)._invokeHandlers.get('write-file-if-unchanged');
      ipcMain.removeHandler('write-file-if-unchanged');
      ipcMain.handle('write-file-if-unchanged', async (...args) => {
        const result = await write(...args);
        if (!g.__releaseWrite) await new Promise<void>(resolve => { g.__releaseWrite = resolve; });
        return result;
      });
      g.__isWriting = () => g.__releaseWrite !== undefined;
    }, copy);

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('save-file-as'));
    await expect.poll(() => app.evaluate(() => (globalThis as any).__isWriting())).toBe(true);
    await page.keyboard.type('LATE ');
    await expect(page.locator('.tiptap')).toContainText('LATE');
    await app.evaluate(() => (globalThis as any).__releaseWrite());

    await expect(page.locator('.tab.active')).toContainText('copy.md');
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(1);
    expect(fs.readFileSync(copy, 'utf-8')).not.toContain('LATE');
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('save-file'));
    await expect(page.locator('.tab-dirty-dot')).toHaveCount(0);
    expect(fs.readFileSync(copy, 'utf-8')).toContain('LATE');
  });
});

test.describe('Native theme', () => {
  test('the theme setting drives the native theme, now and on the next launch', async () => {
    const themeSource = () => app.evaluate(({ nativeTheme }) => nativeTheme.themeSource);
    ({ app, page } = await launchApp());
    try {
      expect(await themeSource()).toBe('system');
      await page.evaluate(() => window.mde.setTheme('dark'));
      expect(await themeSource()).toBe('dark');
      await app.close();

      ({ app, page } = await launchApp());
      expect(await themeSource()).toBe('dark');
      await page.evaluate(() => window.mde.setTheme('light'));
      expect(await themeSource()).toBe('light');
    } finally {
      await page.evaluate(() => window.mde.setTheme('system'));
    }
  });

  test('on Windows the menu bar is visible and follows the theme', async () => {
    test.skip(process.platform !== 'win32', 'macOS draws the menu bar outside the window');
    ({ app, page } = await launchApp());
    // Mean brightness (0-255) of an empty stretch of the menu bar, photographed from the real window.
    const menuBarBrightness = () => app.evaluate(async ({ BrowserWindow, desktopCapturer }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const bounds = win.getBounds();
      const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: bounds.width, height: bounds.height } });
      const source = sources.find(s => s.id === win.getMediaSourceId());
      if (!source) throw new Error('The app window could not be captured');
      const { width } = source.thumbnail.getSize();
      const bitmap = source.thumbnail.toBitmap();
      const y = win.getContentBounds().y - bounds.y - 6;
      let total = 0, count = 0;
      for (let x = Math.floor(width * 0.6); x < Math.floor(width * 0.9); x++) {
        const i = (y * width + x) * 4;
        total += bitmap[i] + bitmap[i + 1] + bitmap[i + 2];
        count += 3;
      }
      return total / count;
    });
    try {
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive());
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMenuBarVisible())).toBe(true);
      await page.evaluate(() => window.mde.setTheme('dark'));
      await expect.poll(menuBarBrightness, { timeout: 5000 }).toBeLessThan(90);
      await page.evaluate(() => window.mde.setTheme('light'));
      await expect.poll(menuBarBrightness, { timeout: 5000 }).toBeGreaterThan(180);
    } finally {
      await page.evaluate(() => window.mde.setTheme('system'));
    }
  });
});

test.describe('Menu bar', () => {
  // Every item as "Menu > Item", plus every accelerator, a role's built-in one included.
  const readMenu = () => app.evaluate(({ Menu }) => {
    const plain = (s: string) => s.replace('&', '');
    const items: string[] = [];
    const accelerators: string[] = [];
    const walk = (list: Electron.MenuItem[], prefix: string) => {
      for (const item of list) {
        if (item.type === 'separator') continue;
        const label = prefix + plain(item.label);
        items.push(label);
        const accelerator = item.accelerator ?? (item as any).getDefaultRoleAccelerator();
        if (accelerator) accelerators.push(String(accelerator).replace('CommandOrControl', 'CmdOrCtrl').toLowerCase());
        if (item.submenu) walk(item.submenu.items, `${label} > `);
      }
    };
    walk(Menu.getApplicationMenu()!.items, '');
    return { items, accelerators };
  });

  // The last of two items to claim an accelerator silently wins it, e.g. the Window menu's own Close taking Ctrl+W from Close Tab.
  function expectNoSharedAccelerators(accelerators: string[]): void {
    expect(accelerators.filter((a, i) => accelerators.indexOf(a) !== i)).toEqual([]);
  }

  test('off macOS, Settings and Exit are in File, About is in Help, and no macOS-only item is left', async () => {
    ({ app, page } = await launchApp(['--menu-platform=win32']));
    const { items, accelerators } = await readMenu();
    expect(items.filter(i => !i.includes(' > '))).toEqual(['File', 'Edit', 'View', 'Tools', 'Help']);
    expect(items).toContain('File > Exit');
    expect(items).toContain('Help > About MDE');
    expect(items.filter(i => /Hide|Show All|Zoom$|Bring All/.test(i))).toEqual([]);
    expectNoSharedAccelerators(accelerators);

    await clickMenuItem(app, 'File', 'Settings...');
    await expect(page.locator('.settings-row').first()).toBeVisible();
  });

  test('this platform\'s menu lists Settings once, and no two items share an accelerator', async () => {
    ({ app, page } = await launchApp());
    const { items, accelerators } = await readMenu();
    expect(items.filter(i => i.endsWith(' > Settings...'))).toHaveLength(1);
    expectNoSharedAccelerators(accelerators);
  });
});
