import { test, expect } from '@playwright/test';
import { launchApp, clickMenuItem } from './electron-helpers';
import { ElectronApplication, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import JSZip from 'jszip';
import * as mammoth from 'mammoth';

let app: ElectronApplication;
let page: Page;
let tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mde-test-'));
  tmpDirs.push(dir);
  return dir;
}

test.afterEach(async () => {
  if (app) await app.close();
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
  tmpDirs = [];
});

async function openProject(root: string) {
  await app.evaluate(({ BrowserWindow }, r) => {
    BrowserWindow.getAllWindows()[0].webContents.send('open-project', r);
  }, root);
}

async function exportFromSidebar(fileName: string, format: 'pdf' | 'docx') {
  await page.locator('.tree-file').filter({ hasText: fileName }).click({ button: 'right' });
  await page.locator(`.qa-ctx-export-${format}`).click();
}

async function loadPdf(file: string) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.mjs');
  return pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), useWorkerFetch: false, isEvalSupported: false }).promise;
}

// Whitespace stripped: pdfjs splits kerned runs into separate items ("Q u a rt e rly").
async function pdfText(file: string): Promise<{ pages: number; text: string }> {
  const doc = await loadPdf(file);
  let text = '';
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    text += content.items.map((it: any) => it.str).join('');
  }
  return { pages: doc.numPages, text: text.replace(/\s+/g, '') };
}

async function pdfLinks(file: string): Promise<{ page: number; dest?: unknown; url?: string }[]> {
  const doc = await loadPdf(file);
  const links = [];
  for (let i = 1; i <= doc.numPages; i++) {
    for (const a of await (await doc.getPage(i)).getAnnotations()) {
      if (a.subtype === 'Link') links.push({ page: i, dest: a.dest, url: a.url });
    }
  }
  return links;
}

async function pdfImageCount(file: string): Promise<number> {
  const { OPS } = require('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await loadPdf(file);
  let count = 0;
  for (let i = 1; i <= doc.numPages; i++) {
    const ops = await (await doc.getPage(i)).getOperatorList();
    count += ops.fnArray.filter((fn: number) => fn === OPS.paintImageXObject).length;
  }
  return count;
}

// A 1x1 PNG.
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function docxXml(file: string): Promise<string> {
  const zip = await JSZip.loadAsync(fs.readFileSync(file));
  return zip.file('word/document.xml')!.async('string');
}

async function docxHtml(file: string): Promise<string> {
  return (await mammoth.convertToHtml({ buffer: fs.readFileSync(file) })).value;
}

// Every sidebar export reads from one project, so each format pays for one launch.
function writeExportProject(): string {
  const dir = makeTmpDir();
  const body = Array.from({ length: 120 }, (_, i) => `Paragraph number ${i + 1} of the report.`).join('\n\n');
  fs.writeFileSync(path.join(dir, 'report.md'), `# Quarterly Report\n\n${body}\n\nThe very last line.\n`);
  const filler = Array.from({ length: 80 }, (_, i) => `Filler paragraph ${i + 1}.`).join('\n\n');
  fs.writeFileSync(path.join(dir, 'guide.md'), `# Guide\n\nSee [the details](#final-details) or [nowhere](#no-such-heading) or [the site](https://example.com).\n\n${filler}\n\n## Final Details\n\nDone.\n`);
  fs.mkdirSync(path.join(dir, 'pics'));
  fs.writeFileSync(path.join(dir, 'pics', 'dot.png'), PNG_BYTES);
  fs.writeFileSync(path.join(dir, 'album.md'), '# Album\n\n![a dot](pics/dot.png)\n\n![gone](pics/gone.png)\n');
  fs.writeFileSync(path.join(dir, 'notes.md'), [
    '# Main Title',
    '',
    '## Section Two',
    '',
    'Some **bold** and *italic* and `code` and [a site](https://example.com) and [a note](other.md).',
    '',
    'A =={blue}blue highlight== and [red words]{red}.',
    '',
    '- first bullet',
    '  - nested bullet',
    '',
    '1. step one',
    '2. step two',
    '',
    '- [ ] open task',
    '- [x] done task',
    '',
    '| Name | Qty |',
    '| --- | --- |',
    '| apple | 3 |',
    '',
    '> quoted words',
    '',
    '```',
    'const x = 1;',
    '```',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'memo.md'), '# Memo\n');
  fs.writeFileSync(path.join(dir, 'memo.docx'), 'OLD EXPORT');
  return dir;
}

async function launchWithExportProject(): Promise<string> {
  ({ app, page } = await launchApp());
  const dir = writeExportProject();
  await openProject(dir);
  await expect(page.locator('.tree-file').filter({ hasText: 'report.md' })).toBeVisible({ timeout: 5000 });
  return dir;
}

async function exported(dir: string, fileName: string, format: 'pdf' | 'docx'): Promise<string> {
  await exportFromSidebar(fileName, format);
  const out = path.join(dir, fileName.replace(/\.md$/, `.${format}`));
  await expect.poll(() => fs.existsSync(out), { timeout: 10000 }).toBe(true);
  return out;
}

test.describe('Export', () => {
  test('Export as PDF writes the whole multi-page document without app chrome, keeps heading links as jumps with 0.5in margins, and embeds or names images', async () => {
    const dir = await launchWithExportProject();

    const report = await exported(dir, 'report.md', 'pdf');
    await expect(page.locator('.toast').filter({ hasText: 'Exported report.pdf' })).toBeVisible();
    const { pages, text } = await pdfText(report);
    expect(pages).toBeGreaterThan(1);
    expect(text).toContain('QuarterlyReport');
    expect(text).toContain('Theverylastline.');
    // A window screenshot would include the sidebar's file list.
    expect(text).not.toContain('report.md');

    const guide = await exported(dir, 'guide.md', 'pdf');
    const links = await pdfLinks(guide);
    expect(links.filter(l => l.url)).toEqual([{ page: 1, dest: undefined, url: 'https://example.com/' }]);
    // One internal jump: the link to a missing heading is unwrapped, not left dangling.
    const internal = links.filter(l => !l.url);
    expect(internal).toHaveLength(1);
    expect(internal[0].dest).toBeTruthy();
    const doc = await loadPdf(guide);
    const items = (await (await doc.getPage(1)).getTextContent()).items.filter((it: any) => it.str.trim());
    const leftEdge = Math.min(...items.map((it: any) => it.transform[4]));
    expect(leftEdge).toBeGreaterThan(34); // 0.5in = 36pt
    expect(leftEdge).toBeLessThan(38);

    const album = await exported(dir, 'album.md', 'pdf');
    expect(await pdfImageCount(album)).toBe(1);
    expect((await pdfText(album)).text).toContain('[imagenotfound:pics/gone.png]');
  });

  test('Export as DOCX maps structure, marks, and colors to Word, bookmarks linked headings, embeds or names images, and prompts before replacing an export', async () => {
    const dir = await launchWithExportProject();

    const notes = await exported(dir, 'notes.md', 'docx');
    const html = await docxHtml(notes);
    expect(html).toContain('<h1>Main Title</h1>');
    expect(html).toContain('<h2>Section Two</h2>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>italic</em>');
    expect(html).toContain('<a href="https://example.com">a site</a>');
    // A relative link means nothing outside MDE: text kept, link dropped.
    expect(html).toContain('a note');
    expect(html).not.toContain('other.md');
    expect(html).toMatch(/<ul><li>first bullet<ul><li>nested bullet<\/li><\/ul><\/li><\/ul>/);
    expect(html).toContain('<ol><li>step one</li><li>step two</li></ol>');
    expect(html).toContain('<table><thead><tr><th><p><strong>Name</strong></p></th><th><p><strong>Qty</strong></p></th></tr></thead>');
    expect(html).toContain('<tr><td><p>apple</p></td><td><p>3</p></td></tr>');
    const xml = await docxXml(notes);
    expect(xml).toContain('w:fill="cfe2fd"'); // blue highlight, light-theme shade
    expect(xml).toContain('w:val="dc2626"'); // red text
    expect(xml).toContain('const x = 1;');
    expect(xml).toContain('quoted words');
    expect(xml).toMatch(/<w:strike\/>(?:(?!<\/w:r>).)*done task/s);
    expect(xml).not.toMatch(/<w:strike\/>(?:(?!<\/w:r>).)*open task/s);

    const guideHtml = await docxHtml(await exported(dir, 'guide.md', 'docx'));
    expect(guideHtml).toContain('<a href="#_heading1">the details</a>');
    expect(guideHtml).toContain('<h2><a id="_heading1"></a>Final Details</h2>');
    expect(guideHtml).toContain('or nowhere or');
    // An unlinked heading carries no bookmark.
    expect(guideHtml).toContain('<h1>Guide</h1>');

    const album = await exported(dir, 'album.md', 'docx');
    const zip = await JSZip.loadAsync(fs.readFileSync(album));
    expect(Object.keys(zip.files).filter(f => /^word\/media\/.+\.png$/.test(f))).toHaveLength(1);
    const albumHtml = await docxHtml(album);
    expect(albumHtml).toContain('alt="a dot"');
    expect(albumHtml).toContain('[image not found: pics/gone.png]');

    // Cancel leaves the existing export, Overwrite replaces it, Create Another Copy writes "name 2".
    const existing = path.join(dir, 'memo.docx');
    await exportFromSidebar('memo.md', 'docx');
    await expect(page.locator('.qa-export-conflict')).toContainText('memo.docx already exists');
    await page.locator('.qa-export-cancel').click();
    await expect(page.locator('.qa-export-conflict')).toHaveCount(0);
    // Give a wrongly-issued write time to land before asserting nothing happened.
    await page.waitForTimeout(500);
    expect(fs.readFileSync(existing, 'utf-8')).toBe('OLD EXPORT');

    await exportFromSidebar('memo.md', 'docx');
    await page.locator('.qa-export-overwrite').click();
    await expect.poll(() => fs.readFileSync(existing).subarray(0, 2).toString(), { timeout: 10000 }).toBe('PK');
    expect(await docxHtml(existing)).toContain('<h1>Memo</h1>');
    const overwritten = fs.readFileSync(existing);

    await exportFromSidebar('memo.md', 'docx');
    await page.locator('.qa-export-copy').click();
    const copy = path.join(dir, 'memo 2.docx');
    await expect.poll(() => fs.existsSync(copy), { timeout: 10000 }).toBe(true);
    expect(await docxHtml(copy)).toContain('<h1>Memo</h1>');
    expect(fs.readFileSync(existing).equals(overwritten)).toBe(true);
    await expect(page.locator('.toast').filter({ hasText: 'Exported memo 2.docx' })).toBeVisible();
  });

  test('File > Export explains itself with no file open, and exporting an open tab (tab bar or File menu) uses its unsaved edits', async () => {
    ({ app, page } = await launchApp());
    const clickExport = (label: string) => clickMenuItem(app, 'File', 'Export', label);

    await clickExport('as .DOCX');
    await expect(page.locator('.toast')).toContainText('Open a Markdown file to export it.');

    const dir = makeTmpDir();
    for (const name of ['draft.md', 'plan.md']) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, '# Draft\n\nSaved text.\n');
      await app.evaluate(({ BrowserWindow }, f) => {
        BrowserWindow.getAllWindows()[0].webContents.send('open-file', f);
      }, file);
      await expect(page.locator('.tab.active')).toContainText(name, { timeout: 5000 });
      await page.locator('.tiptap:visible p').filter({ hasText: 'Saved text.' }).click();
      await page.keyboard.press('End');
      await page.keyboard.type(' Unsaved addition.');
    }

    await page.locator('.tab').filter({ hasText: 'draft.md' }).click({ button: 'right' });
    await page.locator('.qa-ctx-export-docx').click();
    await clickExport('as .DOCX'); // plan.md is the active tab
    for (const name of ['draft', 'plan']) {
      const out = path.join(dir, `${name}.docx`);
      await expect.poll(() => fs.existsSync(out), { timeout: 10000 }).toBe(true);
      expect(await docxHtml(out)).toContain('Saved text. Unsaved addition.');
      expect(fs.readFileSync(path.join(dir, `${name}.md`), 'utf-8')).not.toContain('Unsaved addition.');
    }
  });
});
