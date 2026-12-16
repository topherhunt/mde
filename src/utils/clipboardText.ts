import type { Editor } from '@tiptap/react';
import { Fragment, Node as PMNode, Slice } from '@tiptap/pm/model';
import { blocksToMarkdown } from './markdown';

// What a copy puts on the clipboard's text/plain: Markdown source when the selection spans
// more than one line, the literal characters otherwise. -> notes: Clipboard

const isList = (node: PMNode | null | undefined) => node?.type.name === 'bulletList' || node?.type.name === 'orderedList';

// --- Literal text ---

// No Markdown syntax. Blocks are separated by a blank line; list items and table rows by a
// newline; table cells by a tab.
function fragmentToPlainText(fragment: Fragment, separator?: string): string {
  // A cell selection copies bare tableRows (a selected list item, a bare listItem), with
  // no parent node to choose their separator.
  const sep = separator
    ?? (['tableRow', 'listItem'].includes(fragment.firstChild?.type.name ?? '') ? '\n' : '\n\n');
  const parts: string[] = [];
  fragment.forEach((node) => {
    const text = nodeToPlainText(node);
    if (text) parts.push(text);
  });
  return parts.join(sep);
}

function nodeToPlainText(node: PMNode): string {
  if (node.isText) return node.text as string;
  if (node.isInline) return node.type.name === 'hardBreak' ? '\n' : '';
  if (node.isTextblock) {
    return node.textBetween(0, node.content.size, undefined,
      (leaf) => (leaf.type.name === 'hardBreak' ? '\n' : ''));
  }
  switch (node.type.name) {
    case 'bulletList': case 'orderedList': case 'listItem': case 'table':
      return fragmentToPlainText(node.content, '\n');
    case 'tableRow': return fragmentToPlainText(node.content, '\t');
    case 'tableCell': case 'tableHeader': return fragmentToPlainText(node.content, ' ');
    default: return fragmentToPlainText(node.content);
  }
}

// --- Markdown ---

// How many blocks of `content` hold something (a table row is one), and `content` cut to run
// from the first to the last of them. A drag that starts at the end of one line or stops at
// the start of another picks up an empty shell there, which would print as a stray `- ` or `##`.
function trimEmptyEdges(content: Fragment): { content: Fragment; blocks: number } {
  let from = 0;
  let to = 0;
  let blocks = 0;
  content.descendants((node, pos) => {
    const isRow = node.type.name === 'tableRow';
    if (!isRow && !node.isTextblock && !node.isLeaf) return true;
    // A blank row of several cells is really in the selection; a lone blank cell is a shell.
    const filled = isRow ? node.childCount > 1 || node.textContent !== '' : node.isLeaf || node.content.size > 0;
    if (filled) {
      if (!blocks) from = pos;
      to = pos + node.nodeSize;
      blocks++;
    }
    return false;
  });
  return { content: blocks ? content.cut(from, to) : content, blocks };
}

// One block on its own needs no list marker or table around it.
function unwrapSingleBlock(content: Fragment): Fragment {
  let out = content;
  while (out.childCount === 1) {
    const node = out.firstChild as PMNode;
    const wraps = isList(node) || ['listItem', 'table', 'tableCell', 'tableHeader'].includes(node.type.name)
      || (node.type.name === 'tableRow' && node.childCount === 1);
    if (!wraps) break;
    out = node.content;
  }
  return out;
}

// A selection starting inside a nested list carries the items above it without their text,
// which would print as `- - child`. Moves the nested items out to where those were.
function dropTextlessParents(content: Fragment): Fragment {
  const list = content.firstChild;
  const item = list?.firstChild;
  const inner = item?.firstChild;
  if (!list || !item || !inner || !isList(list) || !isList(inner)) return content;
  if (list.childCount === 1) return dropTextlessParents(item.content.append(content.cut(list.nodeSize)));
  // A numbered list can't continue as bullets (or the reverse) without losing its markers.
  if (item.childCount > 1 || inner.type !== list.type) return content;
  const items = inner.content.append(list.content.cut(item.nodeSize));
  return dropTextlessParents(content.replaceChild(0, list.copy(items)));
}

// `rows` as a table Markdown can hold: the first row is the header, every row is as wide as
// the widest, and every cell is one line. A selection can start below the header or partway
// through a row, and MarkdownTable writes a table it can't express as a bare `[table]`.
function markdownTable(rows: Fragment): PMNode {
  const row0 = rows.firstChild as PMNode;
  const { table, tableHeader, tableCell, paragraph } = row0.type.schema.nodes;
  const space = row0.type.schema.text(' ');
  interface Cell { align: string | null; inline: PMNode[] }
  const blank: Cell = { align: null, inline: [] };

  const grid: Cell[][] = [];
  rows.forEach((row) => {
    const cells: Cell[] = [];
    row.forEach((cell) => {
      const inline: PMNode[] = [];
      cell.descendants((node) => {
        if (node.isTextblock && inline.length) inline.push(space);
        if (node.isInline) inline.push(node.type.name === 'hardBreak' ? space : node);
      });
      cells.push({ align: cell.attrs.align, inline });
      for (let i = 1; i < cell.attrs.colspan; i++) cells.push(blank);
    });
    grid.push(cells);
  });

  const width = Math.max(...grid.map((cells) => cells.length));
  return table.create(null, grid.map((cells, i) => {
    const pad = new Array<Cell>(width - cells.length).fill(blank);
    // Only a first row can be missing its start; any other short row is missing its end.
    const full = i === 0 ? [...pad, ...cells] : [...cells, ...pad];
    const type = i === 0 ? tableHeader : tableCell;
    return row0.type.create(null, full.map(({ align, inline }) => type.create({ align }, paragraph.create(null, inline))));
  }));
}

function withMarkdownTables(content: Fragment): Fragment {
  const nodes: PMNode[] = [];
  content.forEach((node) => {
    if (node.type.name === 'table') nodes.push(markdownTable(node.content));
    else nodes.push(node.isTextblock || node.isLeaf ? node : node.copy(withMarkdownTables(node.content)));
  });
  return Fragment.from(nodes);
}

function toMarkdown(editor: Editor, trimmed: { content: Fragment; blocks: number }): string {
  let content = trimmed.blocks === 1 ? unwrapSingleBlock(trimmed.content) : dropTextlessParents(trimmed.content);
  const first = content.firstChild;
  if (!first) return '';
  if (first.type.name === 'tableRow') content = Fragment.from(markdownTable(content));
  else if (first.type.name === 'listItem') content = Fragment.from(editor.schema.nodes.bulletList.create(null, content));
  return blocksToMarkdown(editor, withMarkdownTables(content));
}

// --- Entry points ---

// The clipboard's text/plain for Cmd+C / Cmd+X and a drag.
export function copiedText(editor: Editor, slice: Slice): string {
  const literal = fragmentToPlainText(slice.content);
  const trimmed = trimEmptyEdges(slice.content);
  return trimmed.blocks > 1 || literal.includes('\n') ? toMarkdown(editor, trimmed) : literal;
}

// Copy as Markdown: Markdown source whatever the selection's size, and no text/html beside it.
export function copySelectionAsMarkdown(editor: Editor): void {
  const { selection } = editor.state;
  if (selection.empty) return;
  const md = toMarkdown(editor, trimEmptyEdges(selection.content().content));
  if (md) navigator.clipboard.writeText(md);
}
