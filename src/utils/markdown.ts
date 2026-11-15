import { Editor, createNodeFromContent } from '@tiptap/react';
import type { Node as PMNode } from '@tiptap/pm/model';
import { Blocks, assemble, canonicalize, splitBlocks, splitFrontmatter } from './preserveSource';
import { serializeMarkdown } from './sourceSyntax';

const SEPARATOR = '{LIST_SEPARATOR}';

// Mark every line that lives inside a fenced code block (the fence lines themselves
// included). List syntax in there is CONTENT, not structure -- inserting a separator
// into a fence puts a literal {LIST_SEPARATOR} in the user's code sample, which then
// gets saved back to disk.
function fencedLines(lines: string[]): boolean[] {
  const fenceRe = /^ {0,3}(`{3,}|~{3,})/;
  const inFence = new Array<boolean>(lines.length).fill(false);
  let open: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(fenceRe);
    if (open === null) {
      if (m) {
        open = m[1][0].repeat(m[1].length);
        inFence[i] = true;
      }
    } else {
      inFence[i] = true;
      // A closing fence is the same character, at least as long, with nothing after it.
      if (m && m[1][0] === open[0] && m[1].length >= open.length && lines[i].slice(m[0].length).trim() === '') {
        open = null;
      }
    }
  }
  return inFence;
}

export function splitLooseLists(md: string): string {
  const lines = md.split('\n');
  const inFence = fencedLines(lines);
  const output: string[] = [];
  const markerRe = /^([ \t]*)([-*+]|\d+[.)]) /;

  for (let i = 0; i < lines.length; i++) {
    output.push(lines[i]);

    if (i + 2 >= lines.length || lines[i + 1] !== '') continue;
    if (inFence[i] || inFence[i + 1] || inFence[i + 2]) continue;

    const nextMatch = lines[i + 2].match(markerRe);
    if (!nextMatch) continue;
    const nextIndent = nextMatch[1].length;

    let currentIndent = -1;
    for (let j = i; j >= 0; j--) {
      if (inFence[j]) break;
      const m = lines[j].match(markerRe);
      if (m) {
        currentIndent = m[1].length;
        break;
      }
      if (lines[j].trim() === '') break;
    }

    if (currentIndent >= 0 && nextIndent <= currentIndent) {
      output.push('');
      output.push(SEPARATOR);
      output.push('');
      i++;
    }
  }

  return output.join('\n');
}

export function cleanParsedListHtml(html: string): string {
  let clean = html;
  // Replace separator placeholders with empty paragraphs
  clean = clean.replace(/<p>\{LIST_SEPARATOR\}<\/p>/g, '<p></p>');
  // Force all lists tight so tiptap-markdown won't add blank lines between items on save
  clean = clean.replace(/<(ul|ol)>/g, '<$1 data-tight="true">');
  // Unwrap <p> inside <li> (loose list artifact) so items serialize as tight
  clean = clean.replace(/<li>\s*<p>([\s\S]*?)<\/p>\s*<\/li>/g, '<li>$1</li>');
  // An item that opens with a list (`- 1. x`) needs an empty first paragraph: listItem's schema
  // requires one, and without it ProseMirror hoists the inner list out into the parent item.
  // UnifiedListItem's serializer skips that paragraph so the markers stay on one line.
  clean = clean.replace(/(<li[^>]*>)(\s*<[ou]l[\s>])/g, '$1<p></p>$2');
  return clean;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// GitHub's heading slug (github-slugger): lowercase, drop punctuation, each space -> '-'.
function headingSlug(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

// Every heading's anchor slug, in document order. Repeated slugs get GitHub's `-1`, `-2`
// suffixes, so `#setup-1` is the second "Setup".
export function headingAnchors(doc: PMNode): { pos: number; slug: string }[] {
  const seen = new Set<string>();
  const anchors: { pos: number; slug: string }[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const base = headingSlug(node.textContent);
    let slug = base;
    for (let n = 1; seen.has(slug); n++) slug = `${base}-${n}`;
    seen.add(slug);
    anchors.push({ pos, slug });
    return false;
  });
  return anchors;
}

// An in-page link's fragment (without the `#`) in the form `headingAnchors` produces.
export function normalizeAnchor(anchor: string): string {
  try {
    return decodeURIComponent(anchor.toLowerCase());
  } catch {
    // A malformed %-escape is matched literally.
    return anchor.toLowerCase();
  }
}

// Position of the heading an in-page `#anchor` link points at, or null.
export function findHeadingByAnchor(doc: PMNode, anchor: string): number | null {
  const wanted = normalizeAnchor(anchor);
  const match = headingAnchors(doc).find(h => h.slug === wanted);
  return match ? match.pos : null;
}

// THE single markdown -> editor-HTML pipeline. Every path that puts markdown into the
// document (file load, external reload, paste, help pages) goes through here so the
// separator placeholder is always accounted for in exactly one place.
export function markdownToHtml(editor: Editor, md: string): string {
  // @ts-expect-error tiptap-markdown adds storage.markdown at runtime
  const html = cleanParsedListHtml(editor.storage.markdown.parser.parse(splitLooseLists(md)) as string);
  // A placeholder that survives into the rendered document is a bug in this pipeline --
  // it would be visible in the editor AND written back to the user's file on save. Any
  // occurrence beyond the ones the source itself contained is ours and must not ship.
  const expected = countOccurrences(md, SEPARATOR);
  const leaked = countOccurrences(html, SEPARATOR) - expected;
  if (leaked > 0) {
    console.error(`MDE: ${leaked} ${SEPARATOR} placeholder(s) leaked into the rendered document -- splitLooseLists inserted a separator that cleanParsedListHtml could not remove.`);
    // Safe to scrub only when the source had none of its own; otherwise we cannot tell
    // the user's literal text from ours, and deleting their content is the worse failure.
    if (expected === 0) return html.split(SEPARATOR).join('');
  }
  return html;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// A whole file -> editor HTML: `markdownToHtml`, plus YAML frontmatter as a code block that
// remembers it was frontmatter.
export function documentToHtml(editor: Editor, md: string): string {
  const fm = splitFrontmatter(md);
  if (!fm) return markdownToHtml(editor, md);
  return `<pre data-frontmatter="${fm.close}"><code class="language-yaml">${escapeHtml(fm.body)}</code></pre>${markdownToHtml(editor, md.slice(fm.end))}`;
}

// What a save needs to know about the file as it was loaded.
interface LoadedSource {
  raw: string;
  normalized: string; // `raw` with LF line endings
  crlf: boolean;
  source: Blocks; // the file's blocks; empty when they didn't line up 1:1 with `base`
  base: string[]; // the conservative serialization's blocks right after load
  baseText: string;
}

const loaded = new WeakMap<Editor, LoadedSource>();

// THE way a file's text becomes the editor's document (first load and reload alike): a manual
// transaction kept out of undo history, never `setContent`.
export function loadMarkdown(editor: Editor, raw: string): void {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const crlf = (raw.match(/\r\n/g) || []).length * 2 > (normalized.match(/\n/g) || []).length;
  const doc = createNodeFromContent(documentToHtml(editor, normalized), editor.schema, { slice: false });
  const { tr } = editor.state;
  tr.replaceWith(0, tr.doc.content.size, (doc as any).content);
  tr.setMeta('addToHistory', false);
  editor.view.dispatch(tr);

  const baseText = canonicalize(serializeMarkdown(editor, editor.state.doc, false));
  const base = splitBlocks(baseText).blocks;
  let source = splitBlocks(normalized);
  if (source.blocks.length !== base.length) {
    console.error(`MDE: the file has ${source.blocks.length} top-level blocks but its serialization has ${base.length}; saves will rewrite every block.`);
    source = { blocks: [], gaps: [source.gaps[source.gaps.length - 1]] };
  }
  loaded.set(editor, { raw, normalized, crlf, source, base: source.blocks.length ? base : [], baseText });
}

// A document's identity for save verification: its JSON minus the attributes that only
// record spelling or view state.
function docKey(node: PMNode): string {
  return JSON.stringify(node.toJSON(), (key, value) => (key === 'folded' || key === 'md' ? undefined : value));
}

function reparseKey(editor: Editor, md: string): string {
  return docKey(createNodeFromContent(documentToHtml(editor, md), editor.schema, { slice: false }) as PMNode);
}

export const Markdown = {
  // The file to write. Untouched blocks keep their source text; edited ones are written in the
  // file's own syntax with minimal escaping. Either refinement is kept only if the result
  // reparses to the same document as the plain conservative serialization, which is the
  // fallback. -> notes: Markdown serialization
  serialize(editor: Editor): string {
    const src = loaded.get(editor);
    if (!src) throw new Error('MDE: saving an editor whose document was never loaded through loadMarkdown');
    const conservative = canonicalize(serializeMarkdown(editor, editor.state.doc, false));
    if (conservative === src.baseText) return src.raw;

    const current = splitBlocks(conservative);
    const preferred = splitBlocks(canonicalize(serializeMarkdown(editor, editor.state.doc, true)));
    const candidates: [string, string][] = [];
    if (preferred.blocks.length === current.blocks.length) {
      candidates.push(['style-preserving', assemble(src.source, src.base, current, preferred.blocks)]);
    } else {
      console.error(`MDE: the style-preserving serialization has ${preferred.blocks.length} blocks, the conservative one ${current.blocks.length}.`);
    }
    candidates.push(['block-preserving', assemble(src.source, src.base, current, current.blocks)]);

    let output = conservative;
    // A candidate passes if it reloads as the document on screen, or failing that as the
    // conservative save would (which drops what no save keeps, e.g. a trailing empty
    // paragraph, but is itself not always faithful, e.g. it splits adjacent lists with a
    // blank line that reloads as an empty paragraph).
    const expected = [docKey(editor.state.doc), reparseKey(editor, conservative)];
    for (const [name, candidate] of candidates) {
      if (expected.indexOf(reparseKey(editor, candidate)) >= 0) {
        output = candidate;
        break;
      }
      console.error(`MDE: the ${name} save would not reload as the same document; falling back.`);
    }
    if (output === src.normalized) return src.raw;
    return src.crlf ? output.replace(/\n/g, '\r\n') : output;
  },
};
