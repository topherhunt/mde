import { _electron as electron, ElectronApplication, Page } from 'playwright';
import { expect } from '@playwright/test';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';

const APP_DIR = path.resolve(__dirname, '..');

function findWebpackMain(): string {
  // electron-forge puts webpack output under .webpack/<arch>/main or .webpack/main
  const candidates = [
    path.join(APP_DIR, '.webpack', 'arm64', 'main'),
    path.join(APP_DIR, '.webpack', 'x64', 'main'),
    path.join(APP_DIR, '.webpack', 'main'),
  ];
  for (const c of candidates) {
    const entry = path.join(c, 'index.cjs');
    if (fs.existsSync(entry)) return entry;
  }
  throw new Error(
    'Webpack main bundle not found. Run "npx electron-forge package" first.'
  );
}

/** The built status worker, for tests that import src/git/status.ts directly. */
export function builtStatusWorkerPath(): string {
  return path.join(path.dirname(findWebpackMain()), 'statusWorker.cjs');
}

/** Prefix of each worker's userData dir; global-setup.ts clears them before a run. */
export const TEST_USER_DATA_PREFIX = 'mde-test-userdata-';

// One userData dir per parallel slot: launches within a worker share it (so a relaunch sees what
// the last launch saved), but concurrent workers never race on the same mde-state.json.
function testUserDataDir(): string {
  const slot = process.env.TEST_PARALLEL_INDEX;
  if (slot === undefined) throw new Error('launchApp must run inside a Playwright worker');
  return path.join(os.tmpdir(), TEST_USER_DATA_PREFIX + slot);
}

export async function launchApp(
  extraArgs: string[] = []
): Promise<{ app: ElectronApplication; page: Page }> {
  const mainPath = findWebpackMain();

  const app = await electron.launch({
    args: [mainPath, '--test-headless', `--test-user-data=${testUserDataDir()}`, ...extraArgs],
  });

  // Never let a test open the user's browser or another app. URLs and paths are recorded for tests to assert on instead.
  await app.evaluate(({ shell }) => {
    const opened: string[] = (globalThis as any).__openedExternal = [];
    shell.openExternal = async (url: string) => { opened.push(url); };
    const openedPaths: string[] = (globalThis as any).__openedPaths = [];
    shell.openPath = async (p: string) => { openedPaths.push(p); return ''; };
  });

  // A native message box would hang the run. Each one is recorded and answered with __messageBoxResponse; 0 is the "discard" button, so teardown never blocks on a dirty buffer.
  await app.evaluate(({ dialog }) => {
    const g = globalThis as any;
    g.__messageBoxes = [];
    g.__messageBoxResponse = 0;
    dialog.showMessageBox = (async (...args: unknown[]) => {
      g.__messageBoxes.push((args[args.length - 1] as Electron.MessageBoxOptions).message);
      return { response: g.__messageBoxResponse, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });

  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForSelector('.app', { timeout: 10000 });

  return { app, page };
}

// Waits until the visible Markdown editor holds its file. The tab and an empty editor appear first and the text is read from disk after, so waiting on either alone can act on the empty document. Not for a file whose document is empty.
export async function waitForDocument(page: Page): Promise<void> {
  await expect.poll(() => page.evaluate(() => {
    const el = Array.from(document.querySelectorAll('.tiptap')).find((e) => (e as HTMLElement).offsetParent !== null) as any;
    const doc = el?.editor.state.doc;
    return !!doc && (doc.childCount > 1 || doc.firstChild.type.name !== 'paragraph' || doc.firstChild.content.size > 0);
  }), { message: 'the file has loaded into the editor', timeout: 5000 }).toBe(true);
}

// Clicks an application-menu item by its label path, e.g. ('File', 'Export', 'as .PDF'). The
// window and its webContents are passed as Electron's click arguments, since a headless window is never focused.
// An "&" in a label marks its Alt-key letter on Windows and is ignored.
export async function clickMenuItem(app: ElectronApplication, ...labels: string[]): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, labelPath) => {
    let items = Menu.getApplicationMenu()?.items ?? [];
    let item: Electron.MenuItem | undefined;
    for (const label of labelPath) {
      item = items.find(i => i.label.replace('&', '') === label);
      if (!item) throw new Error(`No menu item "${label}" on the path ${labelPath.join(' > ')}`);
      items = item.submenu ? item.submenu.items : [];
    }
    const win = BrowserWindow.getAllWindows()[0];
    (item!.click as (event: unknown, win: Electron.BrowserWindow, contents: Electron.WebContents) => void)(undefined, win, win.webContents);
  }, labels);
}

export function fixturePath(name: string): string {
  return path.resolve(__dirname, 'fixtures', name);
}
