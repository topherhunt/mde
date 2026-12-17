import { Extension } from '@tiptap/core';
import markdownit from 'markdown-it';
import { MarkdownSerializerState } from 'prosemirror-markdown';
import { escapeColorSyntax } from './colorMarks';

// Remembers which of Markdown's equivalent spellings the file used for each piece of syntax, as
// an `md` attribute on the node or mark (`data-md` in the parsed HTML), so an edited block is
// written back in the file's own style. The serializer has three modes:
// - conservative (the default, and every caller tiptap-markdown knows about): one canonical
//   spelling, prosemirror-markdown's full escaping. Ignores `md`.
// - preferred: the stored spellings and minimal escaping.
// - canonical (Clean Up Formatting): the default spellings, two-space hard breaks, and minimal
//   escaping.
// Output of the last two is only ever used after it is verified to reparse to the same
// document. -> notes: Markdown serialization

export type SerializeMode = 'conservative' | 'preferred' | 'canonical';

// Whether the stored spellings apply, and whether escaping is minimal.
const ownStyle = (state: any) => state.mode === 'preferred';
const minimal = (state: any) => state.mode !== 'conservative';

const BULLETS = ['-', '*', '+'];
const ORDERED = ['.', ')'];

// --- Parsing: record the source spelling on each token ---

const installed = new WeakSet<object>();

function recordSyntax(state: any): void {
  const walk = (tokens: any[]) => {
    for (const t of tokens) {
      let md: string | null = null;
      switch (t.type) {
        case 'bullet_list_open': case 'ordered_list_open': case 'hr': md = t.markup; break;
        case 'heading_open': md = t.markup === '=' || t.markup === '-' ? t.markup : null; break;
        case 'fence': md = t.markup; break;
        case 'code_block': md = 'indent'; break;
        case 'strong_open': md = t.markup === '__' ? '__' : null; break;
        case 'em_open': md = t.markup === '_' ? '_' : null; break;
      }
      if (md !== null) t.attrSet('data-md', md);
      if (t.children) walk(t.children);
    }
  };
  walk(state.tokens);
}

// Marks each list tight unless its source puts a blank line before every item after the first.
// Without the mark, tiptap-markdown calls a list loose if a <p> appears anywhere inside it, and a
// save then writes blank lines between its items, which reload as separate lists.
function recordTightLists(state: any): void {
  const lines: string[] = state.src.split('\n');
  const open: { list: any; items: number; spaced: boolean; paragraphs: boolean }[] = [];
  for (const t of state.tokens) {
    const top = open[open.length - 1];
    if (t.type === 'bullet_list_open' || t.type === 'ordered_list_open') {
      open.push({ list: t, items: 0, spaced: true, paragraphs: false });
    } else if (t.type === 'bullet_list_close' || t.type === 'ordered_list_close') {
      if (!(top.spaced && top.paragraphs)) top.list.attrSet('data-tight', 'true');
      open.pop();
    } else if (t.type === 'list_item_open') {
      // A blank line inside a blockquote still has its `>`.
      if (top.items++ > 0 && !/^[\s>]*$/.test(lines[t.map[0] - 1])) top.spaced = false;
    } else if (t.type === 'paragraph_open' && top && t.level === top.list.level + 2 && !t.hidden) {
      // markdown-it hides the paragraphs directly inside a tight list's items.
      top.paragraphs = true;
    }
  }
}

// markdown-it's break tokens carry no markup, so the inline rules that make them are wrapped to
// record what preceded the newline: the trailing spaces (none, one, or a hard break's 2+), or a
// backslash.
function wrapBreakRule(md: any, name: string, spelling: (state: any) => string | null): void {
  const rule = md.inline.ruler.__rules__.find((r: any) => r.name === name);
  if (!rule) throw new Error(`MDE: markdown-it has no inline rule "${name}"`);
  const original = rule.fn;
  md.inline.ruler.at(name, (state: any, silent: boolean) => {
    const form = spelling(state);
    const before = state.tokens.length;
    const ok = original(state, silent);
    const last = state.tokens[state.tokens.length - 1];
    if (ok && !silent && form !== null && state.tokens.length > before && /^(hard|soft)break$/.test(last.type)) {
      last.meta = { ...last.meta, md: form };
    }
    return ok;
  });
}

function breakHtml(tokens: any[], idx: number): string {
  const form = tokens[idx].meta?.md;
  return form === undefined ? '<br>' : `<br data-md="${form}">`;
}

export function installSourceSyntax(md: any): void {
  if (installed.has(md)) return;
  installed.add(md);
  md.core.ruler.after('inline', 'mde_source_syntax', recordSyntax);
  md.core.ruler.after('inline', 'mde_tight_lists', recordTightLists);
  wrapBreakRule(md, 'newline', (state) =>
    state.src.charCodeAt(state.pos) === 0x0a ? (/ *$/.exec(state.pending) as RegExpExecArray)[0] : null);
  wrapBreakRule(md, 'escape', (state) =>
    state.src.charCodeAt(state.pos) === 0x5c && state.src.charCodeAt(state.pos + 1) === 0x0a ? '\\' : null);
  md.renderer.rules.hardbreak = breakHtml;
  md.renderer.rules.softbreak = (tokens: any[], idx: number, options: any) => (options.breaks ? breakHtml(tokens, idx) : '\n');
}

// --- Serializing ---

// tiptap-markdown's private state class, rebuilt: it adds `inTable` and re-seats the delimiters
// of `expelEnclosingWhitespace` marks that could not open or close where they landed. Its version
// takes the delimiter from the mark spec's `open`, which breaks when that is a function (the
// highlight's color, and bold/italic's stored spelling here); this one records the string the
// spec actually produced, separately for open and close.
const delimScanner = markdownit();

function scanDelims(text: string, pos: number): { can_open: boolean; can_close: boolean } {
  const state = new (delimScanner.inline as any).State(text, delimScanner, {}, []);
  return state.scanDelims(pos, true);
}

function shiftDelim(text: string, delim: string, start: number, offset: number): string {
  const res = text.substring(0, start) + text.substring(start + delim.length);
  return res.substring(0, start + offset) + delim + res.substring(start + offset);
}

function trimInline(text: string, open: string, close: string, from: number, to: number): string {
  let res = text;
  while (from < to && !scanDelims(res, from).can_open) {
    res = shiftDelim(res, open, from, 1);
    from++;
  }
  while (to > from && !scanDelims(res, to).can_close) {
    res = shiftDelim(res, close, to, -1);
    to--;
  }
  if (to - from < open.length + 1) res = res.substring(0, from) + res.substring(to + close.length);
  return res;
}

interface InlineSpan { start: number; open: string; end?: number; close?: string }

class SourceState extends (MarkdownSerializerState as any) {
  inTable = false;
  mode: SerializeMode;
  // Spans of `expelEnclosingWhitespace` marks; a closed one is trimmed once no open span sits
  // above it on the stack.
  inlines: InlineSpan[] = [];
  // The delimiter each open bold/italic was written with, so its close matches.
  openDelims: Record<string, string> = {};
  // Output of finished blocks, moved out of `out`: reading `out` costs time proportional to its
  // length and happens on every write, so leaving it all there makes large files quadratic.
  done = '';

  constructor(nodes: any, marks: any, mode: SerializeMode) {
    super(nodes, marks, { hardBreakNodeName: 'hardBreak' });
    this.mode = mode;
  }

  render(node: any, parent: any, index: number): void {
    super.render(node, parent, index);
    this.trimClosedSpans();
    // Open spans hold positions in `out`. The two characters kept are the most any check of what
    // was just written looks back across a block boundary.
    if (node.isBlock && !this.inlines.length && this.out.length > 2) {
      this.done += this.out.slice(0, -2);
      this.out = this.out.slice(-2);
    }
  }

  // Same answer as the base class, whose unanchored regex scans all of `out`.
  atBlank(): boolean {
    return this.out === '' || this.out.endsWith('\n');
  }

  trimClosedSpans(): void {
    while (this.inlines.length && this.inlines[this.inlines.length - 1].end !== undefined) {
      const top = this.inlines.pop() as InlineSpan;
      const before = this.out.length;
      this.out = trimInline(this.out, top.open, top.close as string, top.start, top.end);
      const delta = this.out.length - before;
      if (delta) {
        for (const span of this.inlines) if (span.end !== undefined && span.end > top.start) span.end += delta;
      }
    }
  }

  markString(mark: any, open: boolean, parent: any, index: number): string {
    if (!this.getMark(mark.type.name).expelEnclosingWhitespace) return super.markString(mark, open, parent, index);
    if (open) {
      // Do now what the `write()` of this delimiter would do first (newlines after a closed
      // block, then the line prefix), so `start` is where the delimiter really lands.
      this.flushClose();
      if (this.delim && this.atBlank()) this.out += this.delim;
      const value: string = super.markString(mark, open, parent, index);
      this.inlines.push({ start: this.out.length, open: value });
      return value;
    }
    const value: string = super.markString(mark, open, parent, index);
    let span: InlineSpan | undefined;
    for (let i = this.inlines.length - 1; i >= 0 && !span; i--) if (this.inlines[i].end === undefined) span = this.inlines[i];
    if (!span) throw new Error(`MDE: closing ${mark.type.name} with no open span`);
    span.end = this.out.length;
    span.close = value;
    return value;
  }
}

// The marker for the list at `parent.child(index)`: its stored one in preferred mode, else the
// default, switched when the list directly above uses the same marker -- two adjacent lists
// with one marker would reload as a single list.
function listMarker(state: any, parent: any, index: number, choices: string[]): string {
  const node = parent.child(index);
  const above = index > 0 ? parent.child(index - 1) : null;
  const prev = above && above.type === node.type ? listMarker(state, parent, index - 1, choices) : null;
  const want = ownStyle(state) && choices.includes(node.attrs.md) ? node.attrs.md : choices[0];
  return want === prev ? choices.find((c) => c !== prev) as string : want;
}

// The longest run of `ch` that opens a line of `text` (a fence must be longer).
function longestFenceRun(text: string, ch: string): number {
  let longest = 0;
  const re = ch === '`' ? /^ {0,3}(`+)/gm : /^ {0,3}(~+)/gm;
  for (let m = re.exec(text); m; m = re.exec(text)) longest = Math.max(longest, m[1].length);
  return longest;
}

function isFrontmatterPosition(parent: any, index: number): boolean {
  for (let i = 0; i < index; i++) {
    const sib = parent.child(i);
    if (!(sib.type.name === 'paragraph' && sib.content.size === 0)) return false;
  }
  return parent.type?.name === 'doc';
}

const WORD = /[\p{L}\p{N}]/u;

// Whether bold/italic can use `_`/`__` here: an underscore run touching a letter or digit on its
// outer side cannot open or close.
function underscoreFits(state: any, mark: any, parent: any, index: number): boolean {
  if (WORD.test(state.out.slice(-1))) return false;
  let end = index;
  while (end < parent.childCount && mark.isInSet(parent.child(end).marks)) end++;
  const after = end < parent.childCount ? parent.child(end) : null;
  return !(after?.isText && WORD.test(after.text[0]));
}

function emphasis(name: string, star: string, underscore: string) {
  return {
    open(state: any, mark: any, parent: any, index: number) {
      const delim = ownStyle(state) && mark.attrs.md === underscore && underscoreFits(state, mark, parent, index) ? underscore : star;
      state.openDelims[name] = delim;
      return delim;
    },
    close(state: any) {
      const delim = state.openDelims[name];
      if (!delim) throw new Error(`MDE: closing ${name} that was never opened`);
      return delim;
    },
    mixable: true,
    expelEnclosingWhitespace: true,
  };
}

// The text written before a hard break's newline. Canonical: none for a soft line break (with
// any stray trailing space dropped), two spaces for a hard one. Otherwise its own spelling, else
// the one most of its paragraph's breaks use, else a backslash.
function breakSpelling(state: any, node: any, parent: any): string {
  if (state.mode === 'canonical') return node.attrs.md === '' || node.attrs.md === ' ' ? '' : '  ';
  if (node.attrs.md !== null) return node.attrs.md;
  const counts = new Map<string, number>();
  parent.forEach((child: any) => {
    if (child.type === node.type && child.attrs.md !== null) counts.set(child.attrs.md, (counts.get(child.attrs.md) ?? 0) + 1);
  });
  let best = '\\';
  let most = 0;
  counts.forEach((n, form) => { if (n > most) { best = form; most = n; } });
  return best;
}

// A list directly after a list of its type is written on the next line: prosemirror-markdown
// puts blank lines between them, which MDE loads as a separator paragraph between the lists.
function closeAdjacentList(state: any, node: any, parent: any, index: number): void {
  if (minimal(state) && index > 0 && parent.child(index - 1).type === node.type) state.flushClose(1);
}

function nodeOverrides(original: Record<string, any>): Record<string, any> {
  return {
    bulletList(state: any, node: any, parent: any, index: number) {
      const marker = listMarker(state, parent, index, BULLETS);
      closeAdjacentList(state, node, parent, index);
      state.renderList(node, '  ', () => `${marker} `);
    },
    orderedList(state: any, node: any, parent: any, index: number) {
      closeAdjacentList(state, node, parent, index);
      const start = node.attrs.start ?? 1;
      const width = String(start + node.childCount - 1).length;
      const sep = listMarker(state, parent, index, ORDERED);
      state.renderList(node, ' '.repeat(width + 2), (i: number) => {
        const n = String(start + i);
        return `${' '.repeat(width - n.length)}${n}${sep} `;
      });
    },
    heading(state: any, node: any, parent: any, index: number) {
      if (!(ownStyle(state) && node.attrs.md && node.attrs.level <= 2 && node.textContent.trim())) {
        original.heading(state, node, parent, index);
        return;
      }
      state.renderInline(node);
      const line = state.out.slice(state.out.lastIndexOf('\n') + 1);
      const width = line.startsWith(state.delim) ? line.length - state.delim.length : line.length;
      state.ensureNewLine();
      state.write((node.attrs.level === 1 ? '=' : '-').repeat(Math.max(3, width)));
      state.closeBlock(node);
    },
    horizontalRule(state: any, node: any) {
      state.write(ownStyle(state) && node.attrs.md ? node.attrs.md : '---');
      state.closeBlock(node);
    },
    codeBlock(state: any, node: any, parent: any, index: number) {
      const text: string = node.textContent;
      if (node.attrs.frontmatter && isFrontmatterPosition(parent, index)) {
        state.write('---\n');
        state.text(text, false);
        state.ensureNewLine();
        state.write(node.attrs.frontmatter);
        state.closeBlock(node);
        return;
      }
      const md: string | null = ownStyle(state) ? node.attrs.md : null;
      // Indented code can't express an empty block or blank first/last lines.
      if (md === 'indent' && text.trim() && !/^\s*\n|\n\s*$/.test(text)) {
        text.split('\n').forEach((line, i, lines) => {
          state.write(line ? `    ${line}` : '');
          if (i < lines.length - 1) state.out += '\n';
        });
        state.closeBlock(node);
        return;
      }
      const ch = md && (md[0] === '~' || md[0] === '`') ? md[0] : '`';
      const fence = ch.repeat(Math.max(md && md[0] === ch ? md.length : 3, longestFenceRun(text, ch) + 1));
      state.write(`${fence}${node.attrs.language || ''}\n`);
      state.text(text, false);
      state.ensureNewLine();
      state.write(fence);
      state.closeBlock(node);
    },
    text(state: any, node: any, parent: any, index: number) {
      if (!minimal(state)) {
        original.text(state, node, parent, index);
        return;
      }
      if (state.inAutolink) {
        state.text(node.text, false);
        return;
      }
      const out: string = state.out;
      const lineStart = !state.inTable && (state.atBlockStart || out === '' || out.endsWith('\n'));
      const escaped = minimalEscape(node.text, {
        prev: lineStart ? '' : out.slice(-1),
        hasNext: index < parent.childCount - 1 || node.marks.length > 0 || state.inTable,
        lineStart,
        inTable: state.inTable,
      });
      state.text(escapeColorSyntax(escaped), false);
    },
    hardBreak(state: any, node: any, parent: any, index: number) {
      if (state.inTable || !minimal(state)) {
        original.hardBreak(state, node, parent, index);
        return;
      }
      // A break with only breaks after it is dropped, as the original does.
      for (let i = index + 1; i < parent.childCount; i++) {
        if (parent.child(i).type !== node.type) {
          state.write(`${breakSpelling(state, node, parent)}\n`);
          return;
        }
      }
    },
  };
}

const MARK_OVERRIDES = {
  bold: emphasis('bold', '**', '__'),
  italic: emphasis('italic', '*', '_'),
};

// `<me@example.com>` loads as a mailto: link whose text omits the scheme. prosemirror-markdown
// only writes the URL form back as an autolink, so this one would become `[me@...](mailto:me@...)`.
function isEmailAutolink(mark: any, parent: any, index: number): boolean {
  const content = parent.child(index);
  if (mark.attrs.title || !content.isText || mark.attrs.href !== `mailto:${content.text}`) return false;
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(content.text) || content.marks[content.marks.length - 1] !== mark) return false;
  return index === parent.childCount - 1 || !mark.isInSet(parent.child(index + 1).marks);
}

function link(original: any) {
  return {
    ...original,
    open(state: any, mark: any, parent: any, index: number) {
      if (!minimal(state) || !isEmailAutolink(mark, parent, index)) return original.open(state, mark, parent, index);
      state.inAutolink = true;
      return '<';
    },
  };
}

// Serializes `content` in any mode. The editor's own `serializer.serialize` is this function
// in conservative mode (see SourceSyntax.onCreate), so every existing caller is unchanged.
export function serializeMarkdown(editor: any, content: any, mode: SerializeMode): string {
  const serializer = editor.storage.markdown.serializer;
  const nodes = serializer.nodes;
  const state = new SourceState({ ...nodes, ...nodeOverrides(nodes) }, { ...serializer.marks, ...MARK_OVERRIDES, link: link(serializer.marks.link) }, mode);
  state.renderContent(content);
  return state.done + state.out;
}

// --- Minimal escaping (preferred and canonical modes) ---

const ASCII_PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (ch: string) => ch === '' || /\s/.test(ch);

export interface EscapeContext {
  prev: string; // the output character before this text ('' at a line start)
  hasNext: boolean; // more output follows on this line, so the character after the text is unknown
  lineStart: boolean;
  inTable: boolean;
}

// Backslash-escapes only what would otherwise parse as syntax. `next === null` means "unknown"
// (the text ends but more output follows), which is treated as the risky case.
export function minimalEscape(text: string, ctx: EscapeContext): string {
  const esc = new Array<boolean>(text.length).fill(false);
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const prev = i > 0 ? text[i - 1] : ctx.prev;
    const next: string | null = i + 1 < text.length ? text[i + 1] : (ctx.hasNext ? null : '');
    switch (c) {
      case '`': esc[i] = true; break;
      case '\\': esc[i] = next === null || ASCII_PUNCT.test(next); break;
      case '*': esc[i] = !(isSpace(prev) && next !== null && isSpace(next)); break;
      case '_': esc[i] = !((WORD.test(prev) && next !== null && WORD.test(next)) || (isSpace(prev) && next !== null && isSpace(next))); break;
      case ']': esc[i] = next === null || '([:{'.includes(next) && next !== ''; break;
      case '~': esc[i] = prev === '~' || next === '~' || next === null; break;
      case '|': esc[i] = ctx.inTable; break;
      case '&': esc[i] = /^&#?\w+;/.test(text.slice(i)); break;
    }
  }
  if (ctx.lineStart) {
    const lead = (/^[ \t]*/.exec(text) as RegExpExecArray)[0].length;
    const rest = text.slice(lead);
    if (/^(#{1,6}|[-+*])([ \t]|$)/.test(rest) || rest[0] === '>' || /^\[[ xX]\]/.test(rest)
        || /^[=-][=\- \t]*$/.test(rest)) {
      esc[lead] = true;
    }
    const ordered = /^\d{1,9}[.)]([ \t]|$)/.exec(rest);
    if (ordered) esc[lead + ordered[0].search(/[.)]/)] = true;
  }
  let out = '';
  for (let i = 0; i < text.length; i++) out += esc[i] ? `\\${text[i]}` : text[i];
  return out;
}

// --- The extension ---

export const SourceSyntax = Extension.create({
  name: 'sourceSyntax',

  addGlobalAttributes() {
    // A fence records its spelling on `<code>`, an indented block on `<pre>`.
    const md = (fromChild: boolean) => ({
      default: null as string | null,
      parseHTML: (el: HTMLElement) => {
        const code = fromChild && !el.hasAttribute('data-md') ? el.querySelector(':scope > code') : null;
        return (code || el).getAttribute('data-md');
      },
      renderHTML: (attrs: Record<string, any>) => (attrs.md === null ? {} : { 'data-md': attrs.md }),
    });
    return [
      { types: ['bulletList', 'orderedList', 'heading', 'horizontalRule', 'hardBreak', 'bold', 'italic'], attributes: { md: md(false) } },
      {
        types: ['codeBlock'],
        attributes: {
          md: md(true),
          // A YAML frontmatter block: the value is its closing line (`---` or `...`).
          frontmatter: {
            default: null,
            parseHTML: (el: HTMLElement) => el.getAttribute('data-frontmatter'),
            renderHTML: (attrs: Record<string, any>) => (attrs.frontmatter === null ? {} : { 'data-frontmatter': attrs.frontmatter }),
          },
        },
      },
    ];
  },

  addStorage() {
    return {
      markdown: {
        parse: {
          setup(md: any) {
            installSourceSyntax(md);
          },
        },
      },
    };
  },

  onCreate() {
    const { serializer } = (this.editor.storage as any).markdown;
    serializer.serialize = (content: any) => serializeMarkdown(this.editor, content, 'conservative');
  },
});
