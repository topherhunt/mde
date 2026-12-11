import { app, BrowserWindow, ipcMain, dialog, Menu, shell, nativeTheme, webContents, protocol, net } from 'electron';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as os from 'os';
import { resolveState, initRepo, adoptRepo, findParentRepo, setAuto } from './git/repo';
import { computeStatus, observeStatus, releaseStatusCache, stopStatusWorker, watchForSlowWalks } from './git/status';
import { logError } from './log';
import { preflight, seedIgnoreFile } from './git/guards';
import { createCheckpoint } from './git/checkpoint';
import { listCheckpoints, listFileCheckpoints, checkpointFiles, checkpointStats, statusCounts, diffFile } from './git/history';
import { restoreFile, restoreAll } from './git/restore';
import { setTitle } from './git/titles';
import {
  configureCheckpointer,
  initCheckpointer,
  watchRoot,
  unwatchRoot,
  markChange,
  noteCheckpoint,
  flushRoot,
  flushAll,
} from './git/checkpointer';
import { VcCheckpointResult, VcState, VcStatus } from './types';
import { isHiddenName, IMAGE_TYPES } from './utils/fileKinds';

declare const MAIN_WINDOW_WEBPACK_ENTRY: string;
declare const MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY: string;

// `mde-file://local/<path>` serves local images (IMAGE_TYPES) to the editor, the image tab, and the
// PDF export window (see utils/imageNode.ts), and PDFs to the import preview. Those types only:
// everything else the renderer reads goes through IPC.
protocol.registerSchemesAsPrivileged([
  { scheme: 'mde-file', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } },
]);

async function serveLocalFile(request: Request): Promise<Response> {
  let filePath = decodeURIComponent(new URL(request.url).pathname);
  if (/^\/[A-Za-z]:/.test(filePath)) filePath = filePath.slice(1);
  const ext = path.extname(filePath).toLowerCase();
  const type = ext === '.pdf' ? 'application/pdf' : IMAGE_TYPES[ext];
  if (!type) return new Response(null, { status: 415 });
  try {
    const bytes = await fs.promises.readFile(filePath);
    return new Response(bytes, { headers: { 'content-type': type, 'access-control-allow-origin': '*' } });
  } catch {
    return new Response(null, { status: 404 });
  }
}

// On Windows, Squirrel runs the app with special args during install/update/uninstall.
// We handle these to create/remove Start Menu shortcuts and register the .md "Open with"
// file association, then quit. Returns true if such an event was handled.
function handleSquirrelEvent(): boolean {
  if (process.platform !== 'win32' || process.argv.length < 2) return false;

  const squirrelEvent = process.argv[1];
  const appFolder = path.resolve(process.execPath, '..');
  const rootFolder = path.resolve(appFolder, '..');
  const updateExe = path.resolve(path.join(rootFolder, 'Update.exe'));
  const exeName = path.basename(process.execPath);
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { execSync, spawnSync } = require('child_process');

  const runUpdate = (args: string[]) => {
    try { spawnSync(updateExe, args, { detached: true }); } catch {}
  };

  // ProgId-based association: adds MDE to the "Open with" list for .md/.markdown
  // without hijacking the user's existing default handler.
  const progId = 'MDE.Markdown';
  const reg = (cmd: string) => { try { execSync(cmd); } catch {} };
  const registerAssoc = () => {
    const open = `"${process.execPath}" "%1"`;
    reg(`reg add "HKCU\\Software\\Classes\\${progId}" /ve /d "Markdown Document" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\${progId}\\DefaultIcon" /ve /d "${process.execPath},0" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\${progId}\\shell\\open\\command" /ve /d "${open}" /f`);
    reg(`reg add "HKCU\\Software\\Classes\\.md\\OpenWithProgids" /v "${progId}" /t REG_NONE /f`);
    reg(`reg add "HKCU\\Software\\Classes\\.markdown\\OpenWithProgids" /v "${progId}" /t REG_NONE /f`);
  };
  const unregisterAssoc = () => {
    reg(`reg delete "HKCU\\Software\\Classes\\${progId}" /f`);
    reg(`reg delete "HKCU\\Software\\Classes\\.md\\OpenWithProgids" /v "${progId}" /f`);
    reg(`reg delete "HKCU\\Software\\Classes\\.markdown\\OpenWithProgids" /v "${progId}" /f`);
  };

  switch (squirrelEvent) {
    case '--squirrel-install':
    case '--squirrel-updated':
      runUpdate([`--createShortcut=${exeName}`]);
      registerAssoc();
      app.quit();
      return true;
    case '--squirrel-uninstall':
      runUpdate([`--removeShortcut=${exeName}`]);
      unregisterAssoc();
      app.quit();
      return true;
    case '--squirrel-obsolete':
      app.quit();
      return true;
  }
  return false;
}

if (handleSquirrelEvent()) {
  // A Squirrel lifecycle event was handled; the app is quitting.
} else if (require('electron-squirrel-startup')) {
  app.quit();
}

interface WindowState {
  projectRoot: string | null;
  // A file queued to open once the renderer is ready. The renderer pulls this
  // via the `get-pending-file` IPC on mount, rather than us pushing `open-file`
  // on `did-finish-load` (which races the renderer registering its listener).
  pendingFile: string | null;
  // Whether any tab holds changes that are not on disk. Pushed by the renderer, so the guards
  // against discarding them are synchronous and work even if the renderer is wedged.
  unsaved: boolean;
}

const windowStates = new Map<BrowserWindow, WindowState>();

const isTest = process.argv.includes('--test-headless');

// Parallel test workers each pass their own userData dir, so they never share mde-state.json
// with each other or with the user's real one. Must run before anything reads the path.
const testUserDataArg = process.argv.find(a => a.startsWith('--test-user-data='));
if (testUserDataArg) app.setPath('userData', testUserDataArg.slice('--test-user-data='.length));

// Tests cannot wait ten minutes for a checkpoint. `--vc-eligibility-ms=N` and
// `--vc-poll-ms=N` collapse the whole cadence into milliseconds; both are absent in
// normal runs, leaving the defaults in checkpointer.ts untouched.
function numericArg(name: string): number | undefined {
  const prefix = `--${name}=`;
  const arg = process.argv.find(a => a.startsWith(prefix));
  if (!arg) return undefined;
  const value = Number(arg.slice(prefix.length));
  return Number.isFinite(value) ? value : undefined;
}

configureCheckpointer({
  eligibilityMs: numericArg('vc-eligibility-ms'),
  pollMs: numericArg('vc-poll-ms'),
});

// Once per folder per session: the suggestion to turn checkpoints off is not worth repeating.
const slowWarned = new Set<string>();
watchForSlowWalks({
  thresholdMs: numericArg('vc-slow-walk-ms'),
  onSlow: root => {
    if (slowWarned.has(root)) return;
    slowWarned.add(root);
    broadcast('vc-slow', { root });
  },
});

// `--self-test-status=<dir>`: walk <dir> on the status worker, print the result as JSON, exit,
// and open no window. tests/packaged.spec.ts runs it against the PACKAGED app -- the only
// place that proves the worker loads from inside app.asar, since Playwright cannot attach there.
const SELF_TEST_STATUS = '--self-test-status=';
const selfTestArg = process.argv.find(a => a.startsWith(SELF_TEST_STATUS));
const selfTestStatusDir = selfTestArg ? selfTestArg.slice(SELF_TEST_STATUS.length) : null;
if (selfTestStatusDir) {
  computeStatus(selfTestStatusDir).then(
    result => {
      process.stdout.write(JSON.stringify(result) + '\n');
      app.exit(0);
    },
    (err: Error) => {
      process.stderr.write(`self-test-status failed: ${err.message}\n`);
      app.exit(1);
    }
  );
}

const stateFilePath = path.join(app.getPath('userData'), 'mde-state.json');

function loadState(): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(stateFilePath, 'utf-8'));
  } catch {}
  return {};
}

function saveState(partial: Record<string, any>): void {
  try {
    const current = loadState();
    fs.writeFileSync(stateFilePath, JSON.stringify({ ...current, ...partial }), 'utf-8');
  } catch {}
}

// Folders with checkpoints switched off in Settings (attach state 'off'). Keyed by path, which
// is safe only because 'off' grants nothing: it stops MDE looking, and write mode still comes
// solely from the marker in .git/config.
function isVcOff(root: string): boolean {
  return (loadState().vcOff || []).includes(root);
}

function loadLastProjectRoot(): string | null {
  if (isTest) return null;
  const data = loadState();
  if (data.lastProjectRoot && fs.existsSync(data.lastProjectRoot)) {
    return data.lastProjectRoot;
  }
  return null;
}

function saveLastProjectRoot(root: string): void {
  saveState({ lastProjectRoot: root });
}

// Whether `win`'s unsaved changes may be thrown away: yes if it has none, else the user decides.
async function mayDiscard(win: BrowserWindow, action: 'Close' | 'Reload' | 'Quit'): Promise<boolean> {
  if (!windowStates.get(win)?.unsaved) return true;
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    buttons: [`${action} Anyway`, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    message: `You have unsaved changes. ${action} anyway and lose them?`,
  });
  return response === 0;
}

// On Windows/Linux there's no `open-file` event; a second launch (double-click a file,
// `mde .`) starts a new process. Route its path into the running instance instead.
if (process.platform !== 'darwin' && !isTest) {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
  } else {
    app.on('second-instance', (_event, argv, workingDir) => {
      const target = findCliPath(argv, workingDir);
      if (target) {
        openResolvedPath(target);
      } else {
        const win = BrowserWindow.getAllWindows()[0];
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
      }
    });
  }
}

function createWindow(projectRoot: string | null = null, pendingFile: string | null = null): BrowserWindow {
  const focused = BrowserWindow.getFocusedWindow();
  const savedBounds = isTest ? null : loadState().windowBounds;
  const [x, y] = focused
    ? focused.getPosition().map((v) => v + 30)
    : [savedBounds?.x, savedBounds?.y];

  const win = new BrowserWindow({
    height: savedBounds?.height || 800,
    width: savedBounds?.width || 800,
    x,
    y,
    minWidth: 600,
    minHeight: 400,
    show: !isTest,
    // macOS insets the traffic lights into the app's own title strip. Elsewhere the standard frame
    // stays: hiding the title bar hides the menu bar with it.
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 12, y: 12 } }
      : {}),
    webPreferences: {
      preload: MAIN_WINDOW_PRELOAD_WEBPACK_ENTRY,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const windowState: WindowState = { projectRoot, pendingFile, unsaved: false };
  windowStates.set(win, windowState);
  if (projectRoot) saveLastProjectRoot(projectRoot);

  const spellcheckEnabled = loadState().spellcheck !== false;
  win.webContents.session.setSpellCheckerEnabled(spellcheckEnabled);

  win.loadURL(MAIN_WINDOW_WEBPACK_ENTRY);

  let boundsTimer: ReturnType<typeof setTimeout> | null = null;
  const saveBounds = () => {
    if (boundsTimer) clearTimeout(boundsTimer);
    boundsTimer = setTimeout(() => {
      if (!win.isDestroyed() && !win.isMinimized()) {
        saveState({ windowBounds: win.getBounds() });
      }
    }, 500);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);

  win.on('close', (event) => {
    if (isQuitting || !windowState.unsaved) return;
    event.preventDefault();
    void mayDiscard(win, 'Close').then((ok) => {
      if (ok && !win.isDestroyed()) win.destroy();
    });
  });
  // Windows shutdown or sign-out, which never reaches 'close'.
  win.on('query-session-end', (event) => {
    if (windowState.unsaved) event.preventDefault();
  });

  // webContents is already destroyed by 'closed', so take its id now.
  const webContentsId = win.webContents.id;
  win.on('closed', () => {
    windowStates.delete(win);
    unwatchAllForWindow(webContentsId);
  });

  win.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  win.webContents.on('did-finish-load', () => {
    if (projectRoot) {
      win.webContents.send('open-project', projectRoot);
    }
  });

  return win;
}

let aboutWindow: BrowserWindow | null = null;

function showAboutWindow(): void {
  if (aboutWindow && !aboutWindow.isDestroyed()) {
    aboutWindow.focus();
    return;
  }
  aboutWindow = new BrowserWindow({
    width: 320,
    height: 240,
    resizable: false,
    minimizable: false,
    maximizable: false,
    title: 'About MDE',
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true },
  });
  if (process.platform !== 'darwin') aboutWindow.removeMenu();
  const version = app.getVersion();
  // Injected at build time by DefinePlugin (webpack.main.config.ts) -- the 7-char git
  // commit the build came from. 'unknown' when built outside a git checkout.
  const commit = process.env.GIT_COMMIT || 'unknown';
  const html = `<!DOCTYPE html>
<html><head><style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; text-align: center;
    padding: 30px 20px; margin: 0; background: #f5f5f7; color: #333; user-select: none; }
  h1 { font-size: 22px; margin: 0 0 4px; font-weight: 600; }
  .version { font-size: 13px; color: #888; margin-bottom: 16px; }
  .version code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
  .credit { font-size: 14px; margin-bottom: 8px; }
  a { color: #0066cc; text-decoration: none; font-size: 13px; }
  a:hover { text-decoration: underline; }
  @media (prefers-color-scheme: dark) {
    body { background: #2a2a2c; color: #e0e0e0; }
    .version { color: #999; }
    a { color: #4da3ff; }
  }
</style></head><body>
  <h1>MDE</h1>
  <div class="version">Version ${version} &middot; <code>${commit}</code></div>
  <div class="credit">Made with \u{1F499} by Topher Hunt</div>
  <a href="https://github.com/topherhunt/mde">github.com/topherhunt/mde</a>
</body></html>`;
  aboutWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  aboutWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
  aboutWindow.webContents.on('will-navigate', (e, url) => {
    e.preventDefault();
    shell.openExternal(url);
  });
  aboutWindow.once('ready-to-show', () => aboutWindow!.show());
  aboutWindow.on('closed', () => { aboutWindow = null; });
}

function buildMenu(): void {
  // `--menu-platform=win32` lets tests build the Windows menu on a Mac.
  const platformArg = process.argv.find(a => a.startsWith('--menu-platform='));
  const isMac = (platformArg ? platformArg.slice('--menu-platform='.length) : process.platform) === 'darwin';
  // "&" marks the Alt-key letter of a top-level menu.
  const menuLabel = (label: string) => isMac ? label : `&${label}`;
  const separator: Electron.MenuItemConstructorOptions = { type: 'separator' };
  const about: Electron.MenuItemConstructorOptions = { label: 'About MDE', click: () => showAboutWindow() };
  const settings: Electron.MenuItemConstructorOptions = {
    label: 'Settings...',
    accelerator: 'CmdOrCtrl+,',
    click: (_item, win) => {
      if (win instanceof BrowserWindow) win.webContents.send('open-settings');
    },
  };

  const template: Electron.MenuItemConstructorOptions[] = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        about,
        separator,
        settings,
        separator,
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        separator,
        { role: 'quit' },
      ],
    } satisfies Electron.MenuItemConstructorOptions] : []),
    {
      label: menuLabel('File'),
      submenu: [
        {
          label: 'Quick Open...',
          accelerator: 'CmdOrCtrl+O',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('quick-open');
          },
        },
        {
          label: 'Open Folder...',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: async () => {
            const result = await dialog.showOpenDialog({
              properties: ['openDirectory'],
            });
            if (!result.canceled && result.filePaths.length > 0) {
              createWindow(result.filePaths[0]);
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Save',
          accelerator: 'CmdOrCtrl+S',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('save-file');
          },
        },
        {
          label: 'Save As...',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('save-file-as');
          },
        },
        {
          label: 'Export',
          submenu: (['pdf', 'docx'] as const).map(format => ({
            label: `as .${format.toUpperCase()}`,
            // Electron hands over the focused window, which lets tests drive this item directly.
            click: (_item: Electron.MenuItem, win: Electron.BaseWindow | undefined) => {
              if (win instanceof BrowserWindow) win.webContents.send('export-active-tab', format);
            },
          })),
        },
        { type: 'separator' },
        // The right-click file menu's actions, for the active tab, so none is right-click-only.
        ...([
          ['rename', 'Rename...'],
          ['trash', process.platform === 'darwin' ? 'Move to Trash...' : 'Delete...'],
          ['separator'],
          ['reveal', process.platform === 'darwin' ? 'Reveal in Finder' : process.platform === 'win32' ? 'Show in Explorer' : 'Show in Folder'],
          ['copy-path', 'Copy Relative Path'],
          ['history', 'View Change History'],
        ] as const).map((entry): Electron.MenuItemConstructorOptions => entry.length === 1 ? { type: 'separator' } : {
          label: entry[1],
          click: (_item: Electron.MenuItem, win: Electron.BaseWindow | undefined) => {
            if (win instanceof BrowserWindow) win.webContents.send('file-action', entry[0]);
          },
        }),
        { type: 'separator' },
        {
          label: 'Close Tab',
          accelerator: 'CmdOrCtrl+W',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('close-tab');
          },
        },
        {
          label: 'Reopen Closed Tab',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('reopen-closed-tab');
          },
        },
        {
          label: 'Previous Tab',
          accelerator: 'CmdOrCtrl+Alt+Left',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('prev-tab');
          },
        },
        {
          label: 'Next Tab',
          accelerator: 'CmdOrCtrl+Alt+Right',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('next-tab');
          },
        },
        ...(isMac ? [] : [separator, settings, separator, { role: 'quit', label: 'Exit' } satisfies Electron.MenuItemConstructorOptions]),
      ],
    },
    {
      label: menuLabel('Edit'),
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        {
          label: 'Copy as Markdown',
          click: (_item: Electron.MenuItem, win: Electron.BaseWindow | undefined) => {
            if (win instanceof BrowserWindow) win.webContents.send('copy-as-markdown');
          },
        },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Find',
          accelerator: 'CmdOrCtrl+F',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('toggle-find');
          },
        },
        { type: 'separator' },
        {
          label: 'Toggle Code Block',
          accelerator: 'CmdOrCtrl+Shift+E',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('toggle-code-block');
          },
        },
        {
          label: 'Insert Link',
          accelerator: 'CmdOrCtrl+K',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('insert-link');
          },
        },
        { type: 'separator' },
        {
          label: 'Clean Up Formatting',
          click: (_item, win) => {
            if (win instanceof BrowserWindow) win.webContents.send('clean-up-formatting');
          },
        },
      ],
    },
    {
      label: menuLabel('View'),
      submenu: [
        {
          label: 'Toggle Toolbar',
          accelerator: 'CmdOrCtrl+Alt+T',
          click: () => setToolbarVisible(loadState().toolbar === false),
        },
        { type: 'separator' },
        {
          label: 'Reload',
          accelerator: 'CmdOrCtrl+R',
          click: async (_item, win) => {
            if (win instanceof BrowserWindow && await mayDiscard(win, 'Reload')) win.webContents.reload();
          },
        },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
      ],
    },
    {
      label: menuLabel('Tools'),
      submenu: [
        {
          label: 'Word Count',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('show-word-count');
          },
        },
      ],
    },
    // macOS only: elsewhere this role brings a Close item whose Ctrl+W takes over from Close Tab and closes the window.
    ...(isMac ? [{ role: 'windowMenu' } satisfies Electron.MenuItemConstructorOptions] : []),
    {
      label: menuLabel('Help'),
      submenu: [
        {
          label: 'Keyboard Shortcuts',
          click: () => {
            const win = BrowserWindow.getFocusedWindow();
            if (win) win.webContents.send('show-keyboard-shortcuts');
          },
        },
        ...(isMac ? [] : [separator, about]),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// --- IPC Handlers ---

ipcMain.handle('read-file', async (_event, filePath: string) => {
  return fs.promises.readFile(filePath, 'utf-8');
});

// For the plain-text editor, which must save back exactly the bytes it loaded. Decoding
// silently turns invalid UTF-8 into U+FFFD, so a file that does not re-encode to identical
// bytes (or holds a NUL, i.e. is binary) is refused rather than opened.
ipcMain.handle('read-plain-text', async (_event, filePath: string) => {
  const bytes = await fs.promises.readFile(filePath);
  const text = bytes.toString('utf-8');
  if (bytes.includes(0) || !Buffer.from(text, 'utf-8').equals(bytes)) {
    throw new Error(`${path.basename(filePath)} is not UTF-8 text, so MDE cannot edit it without changing it.`);
  }
  return text;
});

// No unguarded 'write-file' IPC on purpose: all document writes go through
// 'write-file-if-unchanged' below. Don't add a raw write-file -- it bypasses the guard.

function hashContent(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

// Hash of the file's current on-disk content (null if missing) -- the fingerprint the
// renderer records on read/write and later checks before overwriting.
ipcMain.handle('hash-file', async (_event, filePath: string): Promise<string | null> => {
  try {
    return hashContent(await fs.promises.readFile(filePath, 'utf-8'));
  } catch {
    return null;
  }
});

// DATA-SAFETY GUARD -- do not remove: the only path that writes a document to disk. Refuses
// the write (reports a conflict) if the file's on-disk hash != expectedHash. null = force.
ipcMain.handle(
  'write-file-if-unchanged',
  async (_event, filePath: string, content: string, expectedHash: string | null) => {
    if (expectedHash !== null) {
      let currentHash: string | null = null;
      try {
        currentHash = hashContent(await fs.promises.readFile(filePath, 'utf-8'));
      } catch {
        currentHash = null; // file missing on disk -> allow (re)creating it
      }
      if (currentHash !== null && currentHash !== expectedHash) {
        // The file already holds exactly the bytes we were asked to write -- two of our own
        // saves raced, or something else wrote identical content. Writing would be a no-op,
        // so nothing can be lost: adopt the hash instead of crying conflict. (This does NOT
        // weaken the guard; a real divergence still has a different hash.)
        if (currentHash !== hashContent(content)) {
          return { ok: false, conflict: true, mtimeMs: null, hash: currentHash };
        }
        const stats = await fs.promises.stat(filePath);
        return { ok: true, conflict: false, mtimeMs: stats.mtimeMs, hash: currentHash };
      }
    }
    await fs.promises.writeFile(filePath, content, 'utf-8');
    const stats = await fs.promises.stat(filePath);
    return { ok: true, conflict: false, mtimeMs: stats.mtimeMs, hash: hashContent(content) };
  }
);

ipcMain.handle('get-file-stats', async (_event, filePath: string) => {
  try {
    const stats = await fs.promises.stat(filePath);
    return { mtimeMs: stats.mtimeMs, size: stats.size, isDirectory: stats.isDirectory() };
  } catch {
    return null;
  }
});

ipcMain.handle('rename-file', async (_event, oldPath: string, newPath: string) => {
  await fs.promises.rename(oldPath, newPath);
  // Migrate fold state to the new path
  const foldState = { ...(loadState().foldState || {}) };
  if (foldState[oldPath]) {
    foldState[newPath] = foldState[oldPath];
    delete foldState[oldPath];
    saveState({ foldState });
  }
});

ipcMain.handle('trash-file', async (_event, filePath: string) => {
  await shell.trashItem(filePath);
});

ipcMain.handle('reveal-in-finder', (_event, filePath: string) => {
  shell.showItemInFolder(filePath);
});

// Pasted images are written here, never through write-file-if-unchanged (which is for documents).
// Never overwrites: a taken name gets -2, -3, ... Returns the path relative to the document's folder.
ipcMain.handle('save-image', async (_event, docDir: string, folder: string, name: string, source: { url: string } | { bytes: Uint8Array; type: string } | { path: string }) => {
  if (path.isAbsolute(folder)) throw new Error('The folder must be relative to the document.');
  let bytes: Buffer;
  let type: string;
  if ('bytes' in source) {
    bytes = Buffer.from(source.bytes);
    type = source.type;
  } else if ('path' in source) {
    bytes = await fs.promises.readFile(source.path);
    type = IMAGE_TYPES[path.extname(source.path).toLowerCase()] || '';
  } else if (source.url.startsWith('data:')) {
    const m = /^data:([^;,]*)((?:;[^;,]*)*),([\s\S]*)$/.exec(source.url);
    if (!m) throw new Error('Malformed data URL.');
    type = m[1];
    bytes = /;base64/i.test(m[2]) ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
  } else {
    const res = await net.fetch(source.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    bytes = Buffer.from(await res.arrayBuffer());
    type = (res.headers.get('content-type') || '').split(';')[0].trim();
  }
  const ext = path.extname(name).toLowerCase();
  const typeExt = Object.keys(IMAGE_TYPES).find((e) => IMAGE_TYPES[e] === type);
  if (!IMAGE_TYPES[ext] && !typeExt) throw new Error(`Not an image (${type || 'unknown type'}).`);
  const stem = IMAGE_TYPES[ext] ? name.slice(0, -ext.length) : name;
  const finalExt = IMAGE_TYPES[ext] ? ext : typeExt!;
  const dir = path.resolve(docDir, folder);
  await fs.promises.mkdir(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const file = path.join(dir, `${stem}${n === 1 ? '' : `-${n}`}${finalExt}`);
    try {
      await fs.promises.writeFile(file, bytes, { flag: 'wx' });
      return path.relative(docDir, file).split(path.sep).join('/');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
});

ipcMain.handle('pick-images', async (event, docDir: string | null) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const options: Electron.OpenDialogOptions = {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Images', extensions: Object.keys(IMAGE_TYPES).map((e) => e.slice(1)) }],
    ...(docDir ? { defaultPath: docDir } : {}),
  };
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
});

ipcMain.handle('create-file', async (_event, filePath: string) => {
  await fs.promises.writeFile(filePath, '', 'utf-8');
});

ipcMain.handle('create-directory', async (_event, dirPath: string) => {
  await fs.promises.mkdir(dirPath, { recursive: true });
});

ipcMain.handle('list-directory', async (_event, dirPath: string) => {
  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  const result: Array<{ name: string; path: string; isDirectory: boolean }> = [];
  const showHidden = loadState().showHiddenFiles === true;

  for (const entry of entries) {
    if (entry.isDirectory() ? entry.name.startsWith('.') : isHiddenName(entry.name, showHidden)) continue;
    const fullPath = path.join(dirPath, entry.name);
    result.push({ name: entry.name, path: fullPath, isDirectory: entry.isDirectory() });
  }

  result.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return result;
});

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.webpack', '__pycache__', '.venv', 'dist', 'out', '.DS_Store', 'vendor', 'build']);
const FILE_INDEX_TTL = 10_000;
const FILE_INDEX_CAP = 50_000;

const fileIndexCache = new Map<string, { files: string[]; time: number }>();

async function walkProjectFiles(root: string): Promise<string[]> {
  const cached = fileIndexCache.get(root);
  if (cached && Date.now() - cached.time < FILE_INDEX_TTL) return cached.files;

  const files: string[] = [];
  const queue: string[] = [root];
  const showHidden = loadState().showHiddenFiles === true;
  while (queue.length > 0 && files.length < FILE_INDEX_CAP) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name) || (entry.isDirectory() ? entry.name.startsWith('.') : isHiddenName(entry.name, showHidden))) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        queue.push(full);
      } else {
        files.push(path.relative(root, full));
      }
    }
  }
  files.sort();
  fileIndexCache.set(root, { files, time: Date.now() });
  return files;
}

ipcMain.handle('list-project-files', async (_event, root: string) => {
  return walkProjectFiles(root);
});

const IMPORTABLE_EXTENSIONS = ['.docx', '.pdf'];

function isImportable(name: string): boolean {
  const lower = name.toLowerCase();
  return IMPORTABLE_EXTENSIONS.some(ext => lower.endsWith(ext));
}

function pathExists(p: string): Promise<boolean> {
  return fs.promises.access(p).then(() => true).catch(() => false);
}

// Where a conversion of `filePath` lands: `report.docx` -> `report.docx.md`. The
// source extension stays in the name so provenance is obvious and a .docx and .pdf
// sharing a base name can't collide. The source itself is never touched.
function importTargetPath(filePath: string): string {
  return `${filePath}.md`;
}

// `report.docx.2.md`, `report.docx.3.md`, ... -- the first name not yet taken.
// Re-converting NEVER overwrites: the existing Markdown may hold edits, and
// destroying those is exactly what the old "delete it first" refusal guarded against.
async function nextFreeImportTarget(filePath: string): Promise<string> {
  const base = importTargetPath(filePath);
  if (!(await pathExists(base))) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${filePath}.${n}.md`;
    if (!(await pathExists(candidate))) return candidate;
  }
  throw new Error(`Too many converted copies of ${path.basename(filePath)} already exist.`);
}

// Reports where a conversion would land and whether a Markdown version already sits
// next to the source, so the renderer can choose the right dialog on click without
// duplicating the naming rules.
ipcMain.handle('get-import-target', async (_event, filePath: string): Promise<{ mdPath: string; exists: boolean }> => {
  const mdPath = importTargetPath(filePath);
  return { mdPath, exists: await pathExists(mdPath) };
});

// mammoth's HTML for the read-only DOCX preview, untouched by the table preprocessing that
// only exists to satisfy turndown. The renderer sanitizes it before display.
ipcMain.handle('preview-docx', async (_event, filePath: string): Promise<string> => {
  const mammoth = require('mammoth');
  const result = await mammoth.convertToHtml({ path: filePath });
  return result.value;
});

// Sidebar outline for the PDF preview: the file's bookmarks when it has any, else one entry per page.
// `page` is 1-based, for the viewer's `#page=N`.
ipcMain.handle('preview-pdf-outline', async (_event, filePath: string): Promise<{ level: number; title: string; page: number }[]> => {
  (globalThis as any).pdfjsWorker = require('pdfjs-dist/legacy/build/pdf.worker.mjs');
  const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');
  const buffer = await fs.promises.readFile(filePath);
  const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true }).promise;
  try {
    const entries: { level: number; title: string; page: number }[] = [];
    const walk = async (items: any[], level: number) => {
      for (const item of items) {
        const dest = typeof item.dest === 'string' ? await doc.getDestination(item.dest) : item.dest;
        // A bookmark to a URL or an unresolvable destination has no page to jump to.
        if (Array.isArray(dest) && dest[0]) {
          const index = typeof dest[0] === 'number' ? dest[0] : await doc.getPageIndex(dest[0]);
          entries.push({ level, title: item.title, page: index + 1 });
        }
        if (item.items?.length) await walk(item.items, level + 1);
      }
    };
    await walk((await doc.getOutline()) || [], 1);
    if (entries.length > 0) return entries;
    return Array.from({ length: doc.numPages }, (_, i) => ({ level: 1, title: `Page ${i + 1}`, page: i + 1 }));
  } finally {
    await doc.destroy();
  }
});

// `newCopy: true` writes the next free numbered name instead of the default target,
// for re-converting a source whose Markdown already exists.
ipcMain.handle('convert-import', async (_event, filePath: string, opts?: { newCopy?: boolean }): Promise<{ mdPath: string } | { error: string }> => {
  const ext = path.extname(filePath).toLowerCase();

  try {
    const mdPath = opts?.newCopy
      ? await nextFreeImportTarget(filePath)
      : importTargetPath(filePath);

    if (!opts?.newCopy && (await pathExists(mdPath))) {
      return { error: `${path.basename(mdPath)} already exists.` };
    }

    let markdown = '';

    if (ext === '.docx') {
      const mammoth = require('mammoth');
      const TurndownService = require('turndown');
      const result = await mammoth.convertToHtml({ path: filePath });
      // Preprocess table HTML for turndown-plugin-gfm compatibility:
      // mammoth produces all <td> (no <th>), and wraps cell content in <p> tags.
      // The gfm tables plugin only converts tables with <th> header rows.
      let html = result.value;
      html = html.replace(/<table[^>]*>([\s\S]*?)<\/table>/g, (_match: string, inner: string) => {
        // Strip <p> tags inside cells
        let cleaned = inner.replace(/<td([^>]*)><p>([\s\S]*?)<\/p><\/td>/g, '<td$1>$2</td>');
        // Also handle multiple <p> in one cell
        cleaned = cleaned.replace(/<p>([\s\S]*?)<\/p>/g, '$1');
        // Find first <tr>...</tr> and convert its <td> to <th>
        const rows = cleaned.match(/<tr[\s\S]*?<\/tr>/g);
        if (rows && rows.length > 0) {
          const headerRow = rows[0].replace(/<td([^>]*)>/g, '<th$1>').replace(/<\/td>/g, '</th>');
          const bodyRows = rows.slice(1).join('');
          return '<table><thead>' + headerRow + '</thead><tbody>' + bodyRows + '</tbody></table>';
        }
        return '<table>' + cleaned + '</table>';
      });
      const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
      const { tables, strikethrough } = require('turndown-plugin-gfm');
      td.use([tables, strikethrough]);
      markdown = td.turndown(html);
    } else if (ext === '.pdf') {
      (globalThis as any).pdfjsWorker = require('pdfjs-dist/legacy/build/pdf.worker.mjs');
      const pdfjsLib = require('pdfjs-dist/legacy/build/pdf.mjs');
      const buffer = await fs.promises.readFile(filePath);
      const doc = await pdfjsLib.getDocument({ data: new Uint8Array(buffer), useWorkerFetch: false, isEvalSupported: false, useSystemFonts: true }).promise;

      const pages: string[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const content = await page.getTextContent();
        const items: { str: string; x: number; y: number; width: number; height: number; fontName: string }[] = [];
        for (const item of content.items as any[]) {
          if (!item.str || item.str.trim() === '') continue;
          items.push({ str: item.str, x: item.transform[4], y: item.transform[5], width: item.width, height: item.height, fontName: item.fontName || '' });
        }
        if (items.length === 0) continue;

        type PdfItem = { str: string; x: number; y: number; width: number; height: number; fontName: string };

        const processItems = (itemsToProcess: PdfItem[]): string => {
          // Group items into lines by Y position (tolerance ~2px)
          const lines: { y: number; height: number; maxHeight: number; items: PdfItem[] }[] = [];
          for (const item of itemsToProcess) {
            const existing = lines.find(l => Math.abs(l.y - item.y) <= 2);
            if (existing) {
              existing.items.push(item);
              if (item.height > existing.maxHeight) existing.maxHeight = item.height;
            } else {
              lines.push({ y: item.y, height: item.height, maxHeight: item.height, items: [item] });
            }
          }

          // Sort lines top-to-bottom (PDF Y decreases going down)
          lines.sort((a, b) => b.y - a.y);
          // Sort items within each line left-to-right
          for (const line of lines) {
            line.items.sort((a, b) => a.x - b.x);
          }

          // Compute body text height as the most frequent (mode) line height
          const heightCounts = new Map<number, number>();
          for (const line of lines) {
            if (line.height > 0) {
              const rounded = Math.round(line.height);
              heightCounts.set(rounded, (heightCounts.get(rounded) || 0) + 1);
            }
          }
          let bodyHeight = 12;
          let maxCount = 0;
          for (const [h, count] of heightCounts) {
            if (count > maxCount) { maxCount = count; bodyHeight = h; }
          }

          // Collect distinct font sizes larger than body text for heading detection
          const headingSizes = [...new Set(lines.map(l => l.maxHeight).filter(h => h > bodyHeight * 1.4))];
          headingSizes.sort((a, b) => b - a);
          const getHeadingLevel = (h: number): number => {
            if (headingSizes.length === 0) return 0;
            const idx = headingSizes.findIndex(s => Math.abs(s - h) < 1);
            if (idx < 0) return 0;
            return Math.min(idx + 1, 4);
          };

          // Try to detect table regions: 3+ consecutive lines with 2+ aligned columns
          const lineXClusters: number[][] = lines.map(line => {
            const xs = line.items.map(it => it.x);
            // Cluster X positions within ~10px
            const clusters: number[] = [];
            for (const x of xs) {
              if (!clusters.some(c => Math.abs(c - x) <= 10)) {
                clusters.push(x);
              }
            }
            clusters.sort((a, b) => a - b);
            return clusters;
          });

          // Find runs of lines that share 2+ column positions.
          // Single-cluster lines are allowed mid-run (cell text wrapping to a
          // continuation line that only has content in one column).
          const isTableLine: boolean[] = new Array(lines.length).fill(false);
          let runStart = 0;
          while (runStart < lines.length) {
            if (lineXClusters[runStart].length < 2) { runStart++; continue; }
            let runEnd = runStart + 1;
            while (runEnd < lines.length) {
              const refCols = lineXClusters[runStart];
              const curCols = lineXClusters[runEnd];
              if (curCols.length >= 2) {
                let matched = 0;
                for (const rc of refCols) {
                  if (curCols.some(cc => Math.abs(cc - rc) <= 10)) matched++;
                }
                if (matched < 2) break;
              } else if (curCols.length === 1) {
                // Allow single-cluster continuation if it aligns with a ref column
                if (!refCols.some(rc => Math.abs(rc - curCols[0]) <= 10)) break;
              } else {
                break;
              }
              runEnd++;
            }
            if (runEnd - runStart >= 3) {
              for (let j = runStart; j < runEnd; j++) isTableLine[j] = true;
            }
            runStart = runEnd;
          }

          // Build output
          const outputParts: string[] = [];
          let tableBuffer: { cols: number[]; rows: string[][] } | null = null;

          const flushTable = () => {
            if (!tableBuffer || tableBuffer.rows.length === 0) return;
            const { cols, rows } = tableBuffer;
            // PDF tables have no cell boundaries -- each PDF line becomes a row.
            // When cell text wraps, continuation lines have content only in some
            // columns (col 0 empty). Merge these into the previous logical row
            // so "Navigating long reports and\nmanuals." becomes one cell, not two rows.
            const merged: string[][] = [];
            for (const row of rows) {
              if (merged.length > 0 && !row[0].trim()) {
                const prev = merged[merged.length - 1];
                for (let ci = 0; ci < cols.length; ci++) {
                  if (row[ci].trim()) {
                    prev[ci] = prev[ci] ? prev[ci] + ' ' + row[ci] : row[ci];
                  }
                }
              } else {
                merged.push([...row]);
              }
            }
            const widths = cols.map((_, ci) => Math.max(3, ...merged.map(r => (r[ci] || '').length)));
            const formatRow = (r: string[]) => '| ' + cols.map((_, ci) => (r[ci] || '').padEnd(widths[ci])).join(' | ') + ' |';
            outputParts.push(formatRow(merged[0]));
            outputParts.push('| ' + cols.map((_, ci) => '-'.repeat(widths[ci])).join(' | ') + ' |');
            for (let ri = 1; ri < merged.length; ri++) {
              outputParts.push(formatRow(merged[ri]));
            }
            tableBuffer = null;
          };

          for (let li = 0; li < lines.length; li++) {
            const line = lines[li];
            let lineText = '';
            for (let ii = 0; ii < line.items.length; ii++) {
              const item = line.items[ii];
              if (ii > 0) {
                const prev = line.items[ii - 1];
                const gap = item.x - (prev.x + prev.width);
                lineText += gap > 1 ? ' ' : '';
              }
              lineText += item.str;
            }

            if (isTableLine[li]) {
              // Start or continue table
              if (!tableBuffer) {
                // Determine column positions from reference line cluster
                const cols = lineXClusters[li].slice();
                tableBuffer = { cols, rows: [] };
              }
              // Place items into columns
              const row: string[] = new Array(tableBuffer.cols.length).fill('');
              for (const item of line.items) {
                let bestCol = 0;
                let bestDist = Infinity;
                for (let ci = 0; ci < tableBuffer.cols.length; ci++) {
                  const dist = Math.abs(item.x - tableBuffer.cols[ci]);
                  if (dist < bestDist) { bestDist = dist; bestCol = ci; }
                }
                row[bestCol] = row[bestCol] ? row[bestCol] + ' ' + item.str : item.str;
              }
              tableBuffer.rows.push(row);
            } else {
              flushTable();
              // Determine gap from previous line
              if (li > 0 && !isTableLine[li - 1]) {
                const gap = lines[li - 1].y - line.y;
                if (gap > bodyHeight * 1.5) {
                  outputParts.push('');
                }
              }
              // Escape lines that would be parsed as ordered lists (e.g. "994164972.")
              const escaped = lineText.replace(/^(\d+)\./,  '$1\\.');
              const headingLevel = getHeadingLevel(line.maxHeight);
              if (headingLevel > 0) {
                outputParts.push('#'.repeat(headingLevel) + ' ' + escaped);
              } else {
                outputParts.push(escaped);
              }
            }
          }
          flushTable();
          return outputParts.join('\n');
        };

        // Detect multi-column layout
        const xPositions = items.map(it => it.x).sort((a, b) => a - b);
        const minX = xPositions[0];
        const maxX = xPositions[xPositions.length - 1];
        const pageWidth = maxX - minX;

        // Group items by approximate X position to find column starts
        const xBuckets: number[] = [];
        for (const x of xPositions) {
          if (!xBuckets.some(b => Math.abs(b - x) < 20)) xBuckets.push(x);
        }
        xBuckets.sort((a, b) => a - b);

        // Check for a significant gap that divides content into columns
        let columnSplit: number | null = null;
        if (xBuckets.length >= 4 && pageWidth > 200) {
          // Find the largest gap in the middle 60% of the page
          const midStart = minX + pageWidth * 0.2;
          const midEnd = minX + pageWidth * 0.8;
          let maxGap = 0;
          let gapX = 0;
          for (let i = 1; i < xBuckets.length; i++) {
            const mid = (xBuckets[i] + xBuckets[i - 1]) / 2;
            if (mid > midStart && mid < midEnd) {
              const gap = xBuckets[i] - xBuckets[i - 1];
              if (gap > maxGap) { maxGap = gap; gapX = mid; }
            }
          }
          // If the gap is significant (> 15% of page width), might be two columns
          // But first check it's not a wide table: if many lines span both sides, skip
          if (maxGap > pageWidth * 0.15) {
            const linesByY: Map<number, typeof items> = new Map();
            for (const item of items) {
              const yKey = Math.round(item.y);
              const bucket = linesByY.get(yKey) || [];
              bucket.push(item);
              linesByY.set(yKey, bucket);
            }
            let spanning = 0;
            let total = 0;
            for (const lineItems of linesByY.values()) {
              total++;
              const hasLeft = lineItems.some(it => it.x < gapX);
              const hasRight = lineItems.some(it => it.x >= gapX);
              if (hasLeft && hasRight) spanning++;
            }
            if (spanning / total < 0.3) {
              columnSplit = gapX;
            }
          }
        }

        if (columnSplit !== null) {
          const leftItems = items.filter(it => it.x < columnSplit);
          const rightItems = items.filter(it => it.x >= columnSplit);
          const leftText = processItems(leftItems);
          const rightText = processItems(rightItems);
          pages.push(leftText + '\n\n' + rightText);
        } else {
          pages.push(processItems(items));
        }
      }
      markdown = pages.join('\n\n');
      doc.destroy();
    } else {
      return { error: `Unsupported file type: ${ext}` };
    }

    await fs.promises.writeFile(mdPath, markdown, 'utf-8');
    return { mdPath };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { error: `Conversion failed: ${msg}` };
  }
});

ipcMain.handle('show-save-dialog', async (_event, defaultPath?: string) => {
  const win = BrowserWindow.getFocusedWindow();
  if (!win) return null;
  const result = await dialog.showSaveDialog(win, {
    defaultPath,
    filters: [{ name: 'Markdown', extensions: ['md', 'markdown'] }],
  });
  return result.canceled ? null : result.filePath;
});

// Prints a standalone HTML page (built by utils/exportDocument.ts) in a throwaway hidden
// window, so the PDF holds the whole document and none of the app's chrome. Loaded from a temp
// file, not a data: URL, which Chromium caps at 2MB.
async function renderPdf(html: string): Promise<Buffer> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mde-export-'));
  const win = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
  try {
    const htmlPath = path.join(dir, 'export.html');
    await fs.promises.writeFile(htmlPath, html, 'utf-8');
    await win.loadFile(htmlPath);
    return await win.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true });
  } finally {
    win.destroy();
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

// "notes.pdf" -> "notes 2.pdf", "notes 3.pdf", ... -- the first name not yet taken.
function nextFreeCopyPath(target: string): string {
  const ext = path.extname(target);
  const stem = target.slice(0, -ext.length);
  for (let n = 2; ; n++) {
    const candidate = `${stem} ${n}${ext}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

// Writes the export beside its source, named after it. The main process picks the path from the
// source and the format, so this can only ever create a .pdf or .docx -- never touch a document.
// `onExisting: 'ask'` writes nothing when the name is taken; the renderer asks and calls again.
ipcMain.handle('export-document', async (
  _event, sourcePath: string, format: 'pdf' | 'docx', payload: string | Uint8Array,
  onExisting: 'ask' | 'overwrite' | 'copy',
) => {
  if (format !== 'pdf' && format !== 'docx') throw new Error(`Unknown export format: ${format}`);
  const target = path.join(path.dirname(sourcePath), `${path.basename(sourcePath, path.extname(sourcePath))}.${format}`);
  let outPath = target;
  if (fs.existsSync(target)) {
    if (onExisting === 'ask') return { status: 'exists', path: target };
    if (onExisting === 'copy') outPath = nextFreeCopyPath(target);
  }
  const bytes = format === 'pdf' ? await renderPdf(payload as string) : Buffer.from(payload as Uint8Array);
  await fs.promises.writeFile(outPath, bytes);
  return { status: 'written', path: outPath };
});

ipcMain.handle('get-project-root', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return null;
  return windowStates.get(win)?.projectRoot ?? null;
});

// Returns (and clears) the file queued for this window at creation time. The
// renderer calls this once on mount, so a launch/dock-opened file loads reliably
// even though the renderer's `open-file` listener isn't ready at `did-finish-load`.
ipcMain.handle('get-pending-file', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win) return null;
  const ws = windowStates.get(win);
  const file = ws?.pendingFile ?? null;
  if (ws) ws.pendingFile = null;
  return file;
});

// --- File watching ---

// Watch the containing directory, not the file: fs.watch on a file follows the inode, so an
// atomic save (write temp + rename over original -- what most editors/agents do) kills it.
// One watcher per dir. Each basename records WHICH windows (webContents ids) watch it, and
// events go only to those: one window's unwatch must not silence the file in another, and
// a window mid-save (unwatched) must not get the event for its own write.
interface DirWatch {
  watcher: fs.FSWatcher;
  subscribers: Map<string, Set<number>>;
}
const dirWatchers = new Map<string, DirWatch>();

ipcMain.on('watch-file', (event, filePath: string) => {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const existing = dirWatchers.get(dir);
  if (existing) {
    const ids = existing.subscribers.get(base);
    if (ids) ids.add(event.sender.id);
    else existing.subscribers.set(base, new Set([event.sender.id]));
    return;
  }
  try {
    const subscribers = new Map([[base, new Set([event.sender.id])]]);
    const watcher = fs.watch(dir, (_eventType, changed) => {
      // `changed` is null on some platforms -- then notify all watched files here and let
      // the renderer's hash check decide (a no-op if nothing differs).
      const targets = changed
        ? (subscribers.has(changed) ? [changed] : [])
        : [...subscribers.keys()];
      for (const b of targets) {
        const full = path.join(dir, b);
        for (const id of subscribers.get(b)!) {
          const wc = webContents.fromId(id);
          if (wc && !wc.isDestroyed()) wc.send('file-changed', full);
        }
      }
    });
    dirWatchers.set(dir, { watcher, subscribers });
  } catch {
    // Directory may not exist
  }
});

function unwatchFile(dir: string, base: string, webContentsId: number): void {
  const entry = dirWatchers.get(dir);
  if (!entry) return;
  const ids = entry.subscribers.get(base);
  if (!ids) return;
  ids.delete(webContentsId);
  if (ids.size === 0) entry.subscribers.delete(base);
  if (entry.subscribers.size === 0) {
    entry.watcher.close();
    dirWatchers.delete(dir);
  }
}

ipcMain.on('unwatch-file', (event, filePath: string) => {
  unwatchFile(path.dirname(filePath), path.basename(filePath), event.sender.id);
});

function unwatchAllForWindow(webContentsId: number): void {
  for (const [dir, entry] of [...dirWatchers]) {
    for (const base of [...entry.subscribers.keys()]) unwatchFile(dir, base, webContentsId);
  }
}

ipcMain.on('save-last-project-root', (_event, root: string) => {
  saveLastProjectRoot(root);
});

const projectWatchers = new Map<string, fs.FSWatcher>();
const projectWatchTimers = new Map<string, ReturnType<typeof setTimeout>>();

ipcMain.on('watch-project', (_event, root: string) => {
  if (projectWatchers.has(root)) return;
  try {
    const watcher = fs.watch(root, { recursive: true }, () => {
      // The checkpointer's dirty-flag gate. Deliberately unfiltered and undebounced: a
      // false positive costs one wasted status call, and statusMatrix is the authority on
      // what actually changed. See src/git/checkpointer.ts.
      markChange(root);
      const existing = projectWatchTimers.get(root);
      if (existing) clearTimeout(existing);
      projectWatchTimers.set(root, setTimeout(() => {
        projectWatchTimers.delete(root);
        fileIndexCache.delete(root);
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) {
            win.webContents.send('project-files-changed');
          }
        }
      }, 2000));
    });
    projectWatchers.set(root, watcher);
    if (!isVcOff(root)) watchRoot(root);
  } catch {}
});

ipcMain.on('unwatch-project', (_event, root: string) => {
  const watcher = projectWatchers.get(root);
  if (watcher) { watcher.close(); projectWatchers.delete(root); }
  const timer = projectWatchTimers.get(root);
  if (timer) { clearTimeout(timer); projectWatchTimers.delete(root); }
  // Capture the tail before letting go of the folder: the 10-minute rule can legitimately
  // leave up to ten minutes of work uncheckpointed, and closing is the last chance.
  void flushRoot(root).finally(() => { unwatchRoot(root); releaseStatusCache(root); });
});

// --- Version history (checkpoints). See CHECKPOINTS.md. ---
//
// Every mutating handler re-resolves the attach state first and refuses unless the folder
// is 'managed'. The renderer already hides those controls, but the check lives here too:
// a repo can grow a remote or a second branch at any moment, and the answer must come from
// disk at the moment of the write, not from whatever the panel last rendered.

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

initCheckpointer({
  onStatus: (root, files) => broadcast('vc-status', { root, files }),
  onCheckpoint: (root, sha, subject) => broadcast('vc-checkpoint', { root, sha, subject }),
  onError: (root, err, failuresInARow) => {
    logError(`Checkpoint poller, ${root} (${failuresInARow} in a row)`, err);
    // One failure is usually a file caught mid-write. Every third one in a streak is reported,
    // so the panel's banner comes back if a successful status had cleared it meanwhile.
    if (failuresInARow % 3 === 0) broadcast('vc-status-error', { root, error: err.message });
  },
});

async function requireManaged(root: string): Promise<string | null> {
  if (isVcOff(root)) return 'Checkpoints are turned off for this folder.';
  const state = await resolveState(root);
  if (state.attach === 'managed') return null;
  return state.reason || 'MDE is not managing version history for this folder.';
}

ipcMain.handle('vc-get-state', async (_event, root: string): Promise<VcState> => {
  if (isVcOff(root)) return { attach: 'off' };
  return resolveState(root);
});

ipcMain.handle('vc-get-status', async (_event, root: string): Promise<VcStatus> => {
  // Not looking is not a failure: there is simply nothing to report.
  if (isVcOff(root)) return { files: [], count: 0 };
  try {
    const { files } = await observeStatus(root);
    return { files, count: files.length };
  } catch (err) {
    logError(`Status walk, ${root}`, err);
    return { files: [], count: 0, error: err instanceof Error ? err.message : String(err) };
  }
});

ipcMain.handle('vc-set-off', async (_event, root: string, off: boolean) => {
  // Folders that no longer exist are dropped on every write, so the list cannot grow forever.
  const others = ((loadState().vcOff || []) as string[]).filter(r => r !== root && fs.existsSync(r));
  saveState({ vcOff: off ? [...others, root] : others });
  if (off) {
    unwatchRoot(root);
    releaseStatusCache(root);
  } else if (projectWatchers.has(root)) {
    watchRoot(root);
  }
});

ipcMain.handle('vc-preflight', async (_event, root: string) => {
  return preflight(root);
});

ipcMain.handle('vc-init', async (_event, root: string) => {
  try {
    // Re-checked here rather than trusting the preflight the dialog ran: this is the one
    // guardrail that blocks outright, so it must hold at the moment of the write.
    const parent = findParentRepo(root);
    if (parent) {
      return { ok: false, error: `This folder is inside another folder that already has version history (${parent}).` };
    }
    const pre = preflight(root);
    await initRepo(root);
    seedIgnoreFile(root, pre.childRepos);
    // First checkpoint captures the folder as it is today, so there is always something to
    // go back to -- an empty history is a version-control system that has not started yet.
    const result = await createCheckpoint(root, 'manual', { message: 'Started tracking changes' });
    noteCheckpoint(root);
    watchRoot(root);
    if (result) broadcast('vc-checkpoint', { root, sha: result.sha, subject: result.subject });
    broadcast('vc-status', { root, files: [] });
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('vc-adopt', async (_event, root: string) => {
  try {
    await adoptRepo(root);
    noteCheckpoint(root);
    watchRoot(root);
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('vc-checkpoint', async (_event, root: string, message?: string): Promise<VcCheckpointResult> => {
  const blocked = await requireManaged(root);
  if (blocked) return { ok: false, sha: null, error: blocked };
  try {
    const result = await createCheckpoint(root, 'manual', { message });
    noteCheckpoint(root);
    if (!result) return { ok: true, sha: null };
    broadcast('vc-status', { root, files: [] });
    broadcast('vc-checkpoint', { root, sha: result.sha, subject: result.subject });
    return { ok: true, sha: result.sha, subject: result.subject, filesChanged: result.filesChanged };
  } catch (error: any) {
    return { ok: false, sha: null, error: error?.message || String(error) };
  }
});

ipcMain.handle('vc-history', async (_event, root: string, opts?: { limit?: number; before?: string }) => {
  return listCheckpoints(root, opts || {});
});

ipcMain.handle('vc-file-history', async (_event, root: string, filepath: string, opts?: { limit?: number; before?: string }) => {
  return listFileCheckpoints(root, filepath, opts || {});
});

ipcMain.handle('vc-checkpoint-files', async (_event, root: string, sha: string, opts?: { counts?: boolean }) => {
  try {
    return await checkpointFiles(root, sha, opts || {});
  } catch (err) {
    // Rethrown: an empty list would claim the checkpoint changed nothing.
    logError(`Checkpoint files, ${root} ${sha}`, err);
    throw err;
  }
});

// The two count calls below degrade to "not counted", which the UI already shows as absent.
ipcMain.handle('vc-checkpoint-stats', async (_event, root: string, shas: string[]) => {
  try {
    return await checkpointStats(root, shas || []);
  } catch (err) {
    logError(`Checkpoint stats, ${root}`, err);
    return {};
  }
});

ipcMain.handle('vc-status-counts', async (_event, root: string, paths: string[]) => {
  try {
    return await statusCounts(root, paths || []);
  } catch (err) {
    logError(`Status counts, ${root}`, err);
    return {};
  }
});

// Automatic checkpointing on/off. Managed-only, like every other write into .git -- and this
// really is a write, into .git/config. The poller re-reads it through resolveState on every
// tick, so there is nothing to notify: the next tick simply behaves differently.
ipcMain.handle('vc-set-auto', async (_event, root: string, auto: boolean) => {
  const blocked = await requireManaged(root);
  if (blocked) return { ok: false, error: blocked };
  try {
    await setAuto(root, auto);
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

// Writes a display title into .git/mde-titles.json. Managed-only, like every other write:
// a folder MDE is merely browsing gets nothing written into it, not even a cosmetic sidecar.
// No checkpoint is created and no commit is touched -- see src/git/titles.ts for why.
ipcMain.handle('vc-set-title', async (_event, root: string, sha: string, title: string) => {
  const blocked = await requireManaged(root);
  if (blocked) return { ok: false, error: blocked };
  try {
    setTitle(root, sha, title);
    return { ok: true };
  } catch (error: any) {
    return { ok: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('vc-diff', async (_event, root: string, filePath: string, sha?: string) => {
  try {
    return await diffFile(root, filePath, sha);
  } catch {
    return { path: filePath, before: null, after: null, binary: false };
  }
});

ipcMain.handle('vc-restore-file', async (_event, root: string, sha: string, filePath: string) => {
  const blocked = await requireManaged(root);
  if (blocked) {
    return { ok: false, newSha: null, filesWritten: 0, filesDeleted: 0, safetySha: null, error: blocked };
  }
  try {
    const result = await restoreFile(root, sha, filePath);
    noteCheckpoint(root);
    broadcast('vc-status', { root, files: [] });
    if (result.newSha) broadcast('vc-checkpoint', { root, sha: result.newSha, subject: `Restored ${filePath}` });
    return result;
  } catch (error: any) {
    return {
      ok: false, newSha: null, filesWritten: 0, filesDeleted: 0, safetySha: null,
      error: error?.message || String(error),
    };
  }
});

ipcMain.handle('vc-restore-all', async (_event, root: string, sha: string) => {
  const blocked = await requireManaged(root);
  if (blocked) {
    return { ok: false, newSha: null, filesWritten: 0, filesDeleted: 0, safetySha: null, error: blocked };
  }
  try {
    const result = await restoreAll(root, sha);
    noteCheckpoint(root);
    broadcast('vc-status', { root, files: [] });
    if (result.newSha) {
      broadcast('vc-checkpoint', { root, sha: result.newSha, subject: 'Restored everything to an earlier checkpoint' });
    }
    return result;
  } catch (error: any) {
    return {
      ok: false, newSha: null, filesWritten: 0, filesDeleted: 0, safetySha: null,
      error: error?.message || String(error),
    };
  }
});

ipcMain.on('set-unsaved', (event, unsaved: boolean) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ws = win && windowStates.get(win);
  if (ws) ws.unsaved = unsaved;
});

ipcMain.on('close-window', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (win) win.close();
});

ipcMain.handle('open-folder-in-new-window', (_event, folderPath: string) => {
  createWindow(folderPath);
});

ipcMain.on('open-external', (_event, url: string) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

// Opens a linked local file in the system's default app. `open` RUNS an executable, a .command
// or a .terminal file, so a link in an untrusted document must never reach one. Resolves to ''
// on success, otherwise the reason to show.
const LAUNCHING_EXTENSIONS = new Set(['.command', '.tool', '.terminal', '.jar', '.pkg', '.mpkg']);
ipcMain.handle('open-path', async (_event, filePath: string) => {
  const stats = await fs.promises.stat(filePath);
  if (!stats.isFile() || stats.mode & 0o111 || LAUNCHING_EXTENSIONS.has(path.extname(filePath).toLowerCase())) {
    return `MDE won't open ${path.basename(filePath)}: it could run a program.`;
  }
  return shell.openPath(filePath);
});

ipcMain.handle('get-theme', () => {
  return loadState().theme || 'system';
});

ipcMain.handle('set-theme', (_event, theme: 'system' | 'light' | 'dark') => {
  saveState({ theme });
  nativeTheme.themeSource = theme;
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('theme-changed', theme);
    }
  }
});

ipcMain.handle('get-spellcheck', () => {
  const state = loadState();
  return state.spellcheck !== false;
});

ipcMain.handle('set-spellcheck', (_event, enabled: boolean) => {
  saveState({ spellcheck: enabled });
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.session.setSpellCheckerEnabled(enabled);
      win.webContents.send('spellcheck-changed', enabled);
    }
  }
});

ipcMain.handle('get-autosave', () => {
  return loadState().autosave === true;
});

ipcMain.handle('set-autosave', (_event, enabled: boolean) => {
  saveState({ autosave: enabled });
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('autosave-changed', enabled);
    }
  }
});

ipcMain.handle('get-show-hidden-files', () => {
  return loadState().showHiddenFiles === true;
});

ipcMain.handle('set-show-hidden-files', (_event, enabled: boolean) => {
  saveState({ showHiddenFiles: enabled });
  fileIndexCache.clear();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send('show-hidden-files-changed', enabled);
      win.webContents.send('project-files-changed');
    }
  }
});

function setToolbarVisible(visible: boolean): void {
  saveState({ toolbar: visible });
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send('toolbar-changed', visible);
  }
}

ipcMain.handle('get-toolbar', () => loadState().toolbar !== false);
ipcMain.handle('set-toolbar', (_event, visible: boolean) => setToolbarVisible(visible));

// Fold state persistence: stores folded list item line numbers per file.
// Currently uses markdown line numbers only. If folds are frequently lost
// due to external edits shifting line numbers, we can add a djb2 hash of
// each folded line's text prefix as a secondary matching criterion.
ipcMain.handle('get-fold-state', (_event, filePath: string) => {
  const foldState = loadState().foldState || {};
  return foldState[filePath] || [];
});

ipcMain.handle('set-fold-state', (_event, filePath: string, lineNumbers: number[]) => {
  const foldState = { ...(loadState().foldState || {}) };
  if (lineNumbers.length === 0) {
    delete foldState[filePath];
  } else {
    foldState[filePath] = lineNumbers;
  }
  saveState({ foldState });
});

ipcMain.handle('get-sidebar-width', () => {
  return loadState().sidebarWidth || null;
});

ipcMain.handle('set-sidebar-width', (_event, width: number) => {
  saveState({ sidebarWidth: width });
});

// On Windows the launcher is an mde.cmd in a per-user bin dir added to the user PATH.
function winLauncherPath(): string {
  const base = process.env.LOCALAPPDATA || app.getPath('appData');
  return path.join(base, 'MDE', 'bin', 'mde.cmd');
}

ipcMain.handle('check-terminal-launcher', () => {
  if (process.platform === 'win32') return fs.existsSync(winLauncherPath());
  return fs.existsSync('/usr/local/bin/mde');
});

ipcMain.handle('install-terminal-launcher', async () => {
  if (process.platform === 'win32') {
    const dest = winLauncherPath();
    const binDir = path.dirname(dest);
    const exe = process.execPath;
    // With no arg, open the current directory; otherwise open the resolved path of the arg.
    const script = `@echo off\r\nif "%~1"=="" ( start "" "${exe}" "%CD%" ) else ( start "" "${exe}" "%~f1" )\r\n`;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { execSync } = require('child_process');
    try {
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(dest, script);
      // Append binDir to the user PATH (read existing first to avoid setx truncation/duplication).
      let userPath = '';
      try {
        const out = execSync('reg query "HKCU\\Environment" /v Path', { encoding: 'utf-8' });
        const m = out.match(/Path\s+REG(?:_EXPAND)?_SZ\s+(.*)/i);
        if (m) userPath = m[1].trim();
      } catch {}
      const onPath = userPath.split(';').some(p => p.trim().toLowerCase() === binDir.toLowerCase());
      if (!onPath) {
        const newPath = userPath ? `${userPath};${binDir}` : binDir;
        execSync(`reg add "HKCU\\Environment" /v Path /t REG_EXPAND_SZ /d "${newPath}" /f`);
      }
      return { success: true, note: 'Open a new terminal window for the `mde` command to take effect.' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  const dest = '/usr/local/bin/mde';
  const appBundle = app.getPath('exe').replace(/\/Contents\/MacOS\/.*$/, '');
  const script = `#!/bin/bash\nopen -a "${appBundle}" "$(cd "\${1:-.}" && pwd)"\n`;
  const tmp = path.join(app.getPath('temp'), 'mde-launcher');
  try {
    fs.writeFileSync(tmp, script, { mode: 0o755 });
    try {
      fs.copyFileSync(tmp, dest);
      fs.chmodSync(dest, 0o755);
    } catch {
      const { execSync } = require('child_process');
      execSync(`osascript -e 'do shell script "cp ${tmp} ${dest} && chmod +x ${dest}" with administrator privileges'`);
    }
    return { success: true };
  } catch (err: any) {
    return { success: false, error: err.message };
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
});

// --- Drag and drop at app level ---

let launchFileHandled = false;

// Find a file/folder path argument among process args (CLI launch or `second-instance`),
// resolving it against the launching shell's working directory. Returns null if none exists.
function findCliPath(argv: string[], cwd?: string): string | null {
  const arg = argv.find((a, i) =>
    i > 0 && !a.startsWith('-') &&
    !a.includes('electron') && !a.includes('.webpack') && !a.endsWith('.js')
  );
  if (!arg) return null;
  try {
    const resolved = path.isAbsolute(arg) ? arg : path.resolve(cwd || process.cwd(), arg);
    fs.statSync(resolved);
    return resolved;
  } catch {
    return null;
  }
}

// Open an already-resolved path: a directory as a project window, a file in a window.
function openResolvedPath(target: string): void {
  let stat: fs.Stats;
  try { stat = fs.statSync(target); } catch { return; }
  if (stat.isDirectory()) {
    const existing = BrowserWindow.getAllWindows().find(w => windowStates.get(w)?.projectRoot === target);
    if (existing) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
    } else createWindow(target);
  } else {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (win) {
      win.focus();
      win.webContents.send('open-file', target);
    } else {
      createWindow(null, target);
    }
  }
}

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  let stat: fs.Stats;
  try { stat = fs.statSync(filePath); } catch { return; }

  if (stat.isDirectory()) {
    const existing = BrowserWindow.getAllWindows().find(w => {
      const ws = windowStates.get(w);
      return ws && ws.projectRoot === filePath;
    });
    if (existing) {
      if (existing.isMinimized()) existing.restore();
      existing.focus();
    } else {
      if (app.isReady()) {
        createWindow(filePath);
      } else {
        launchFileHandled = true;
        app.whenReady().then(() => createWindow(filePath));
      }
    }
  } else {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
    if (win) {
      win.webContents.send('open-file', filePath);
    } else {
      launchFileHandled = true;
      app.whenReady().then(() => createWindow(null, filePath));
    }
  }
});

// --- App lifecycle ---

app.on('ready', () => {
  if (selfTestStatusDir) return;
  protocol.handle('mde-file', serveLocalFile);
  // The native UI (dialogs, and Windows' title and menu bars) follows the theme setting, not just the OS.
  nativeTheme.themeSource = loadState().theme || 'system';
  buildMenu();
  if (launchFileHandled) return;
  // A directory arg opens as a project; a file arg opens in a fresh window.
  const target = findCliPath(process.argv);
  if (target) {
    const stat = fs.statSync(target);
    if (stat.isDirectory()) {
      createWindow(target);
      return;
    }
    createWindow(null, target);
    return;
  }
  createWindow(loadLastProjectRoot());
});

let isQuitting = false;

app.on('will-quit', () => {
  void stopStatusWorker();
});

app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();

  (async () => {
    const unsaved = BrowserWindow.getAllWindows().find(w => windowStates.get(w)?.unsaved);
    if (unsaved && !(await mayDiscard(unsaved, 'Quit'))) return;
    // The last chance to capture work: the 10-minute rule can leave that much uncommitted.
    // Bounded so a slow or wedged repo can never make the app refuse to quit. Skipped in tests,
    // which quit on every teardown.
    if (!isTest) await Promise.race([flushAll(), new Promise(resolve => setTimeout(resolve, 3000))]);
    // Quitting again from inside this event's dispatch, microtasks included, closes the windows
    // but leaves the app running.
    await new Promise(resolve => setImmediate(resolve));
    isQuitting = true;
    app.quit();
  })();
});

// Unpackaged runs (`npm start`, tests) quit when their launcher dies. electron-forge exits on
// Ctrl+C, SIGTERM, a closed terminal or a kill without taking Electron down, leaving an
// orphan reparented to launchd and a stray dock icon.
if (!app.isPackaged) {
  const launcher = process.ppid;
  const watch = setInterval(() => {
    if (process.ppid === launcher) return;
    clearInterval(watch);
    app.quit();
  }, 1000);
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
