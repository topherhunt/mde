import markdownit from 'markdown-it';

// A save writes every top-level block the user did not touch back exactly as the file had it,
// along with the blank lines around it. Blocks are compared in the serializer's own
// (conservative) output: a block whose serialization is unchanged since load is unchanged.
// -> notes: Markdown serialization

const blockParser = markdownit({ html: false });
blockParser.core.ruler.enableOnly(['normalize', 'block']);

// YAML frontmatter: `---` on the first line, closed by `---` or `...`.
const FRONTMATTER = /^---\n([\s\S]*?\n)?(---|\.\.\.)[ \t]*(\n|$)/;

export interface Frontmatter {
  body: string; // the YAML, without its last newline
  close: string; // the closing line's marker
  end: number; // offset just past the closing marker line, before its newline
}

export function splitFrontmatter(md: string): Frontmatter | null {
  const m = FRONTMATTER.exec(md);
  if (!m) return null;
  return { body: m[1] === undefined ? '' : m[1].slice(0, -1), close: m[2], end: m[0].length - m[3].length };
}

// The block tokens of `md`, with frontmatter lines blanked so they parse as nothing. Each token's
// `map` is its [first, last) line range.
function parseBlocks(md: string): { tokens: any[]; lines: string[]; frontmatterLines: number } {
  const lines = md.split('\n');
  const fm = splitFrontmatter(md);
  const frontmatterLines = fm ? md.slice(0, fm.end).split('\n').length : 0;
  const src = frontmatterLines ? new Array(frontmatterLines).fill('').concat(lines.slice(frontmatterLines)).join('\n') : md;
  return { tokens: blockParser.parse(src, {}), lines, frontmatterLines };
}

// `md === gaps[0] + blocks[0] + gaps[1] + ... + blocks[n-1] + gaps[n]`. A block runs from its
// first line to the end of its last non-blank line; everything else (blank lines, link
// reference definitions) is gap.
export interface Blocks { blocks: string[]; gaps: string[] }

export function splitBlocks(md: string): Blocks {
  const { tokens, lines, frontmatterLines } = parseBlocks(md);
  const offsets: number[] = [];
  let offset = 0;
  for (const line of lines) {
    offsets.push(offset);
    offset += line.length + 1;
  }
  const ranges: [number, number][] = frontmatterLines ? [[0, frontmatterLines]] : [];
  for (const t of tokens) if (t.level === 0 && t.map) ranges.push(t.map);

  const result: Blocks = { blocks: [], gaps: [] };
  let pos = 0;
  for (const [first, last] of ranges) {
    let end = last;
    while (end > first + 1 && lines[end - 1].trim() === '') end--;
    const start = offsets[first];
    const stop = offsets[end - 1] + lines[end - 1].length;
    if (start < pos) throw new Error(`MDE: block ranges overlap at line ${first + 1}`);
    result.gaps.push(md.slice(pos, start));
    result.blocks.push(md.slice(start, stop));
    pos = stop;
  }
  result.gaps.push(md.slice(pos));
  return result;
}

// The serializer's output in one canonical shape: runs of blank lines collapsed to one (except
// inside code and frontmatter, where they are content), no leading newlines, one trailing one.
export function canonicalize(serialized: string): string {
  const md = serialized.replace(/^\n+/, '');
  const { tokens, lines, frontmatterLines } = parseBlocks(md);
  const literal = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < frontmatterLines; i++) literal[i] = true;
  for (const t of tokens) {
    if ((t.type === 'fence' || t.type === 'code_block') && t.map) for (let i = t.map[0]; i < t.map[1]; i++) literal[i] = true;
  }
  const kept: string[] = [];
  lines.forEach((line, i) => {
    const blankRun = line === '' && !literal[i] && i > 0 && lines[i - 1] === '' && !literal[i - 1];
    if (!blankRun) kept.push(line);
  });
  const out = kept.join('\n');
  return out.endsWith('\n') ? out : `${out}\n`;
}

// For each of `a`'s items, the index of its partner in `b` under a longest common subsequence
// (null for no partner). Gives up (no partners in the middle) past a size where it'd be slow.
function matchBlocks(a: string[], b: string[]): (number | null)[] {
  const map = new Array<number | null>(a.length).fill(null);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) { map[head] = head; head++; }
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) {
    map[a.length - 1 - tail] = b.length - 1 - tail;
    tail++;
  }
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n === 0 || m === 0 || n * m > 1e6) return map;
  // lcs[i][j]: LCS length of a[head+i..] and b[head+j..].
  const lcs = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[head + i] === b[head + j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[head + i] === b[head + j]) { map[head + i] = head + j; i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) i++;
    else j++;
  }
  return map;
}

// Builds the file to write. `current` is the conservative serialization now, `base` its blocks at
// load, `source` the file's blocks at load (block i of `source` serialized as `base[i]`).
// `replacement[j]` is the text to write for current block j when it changed.
export function assemble(source: Blocks, base: string[], current: Blocks, replacement: string[]): string {
  const matched = matchBlocks(current.blocks, base);
  // Unmatched runs of equal length between two matches are edits in place: they keep the
  // source's spacing around them, though not its text.
  const map = matched.slice();
  let prevJ = -1;
  let prevB = -1;
  for (let j = 0; j <= map.length; j++) {
    const b = j === map.length ? base.length : matched[j];
    if (b === null) continue;
    if (j - prevJ === b - prevB) for (let k = 1; k < j - prevJ; k++) map[prevJ + k] = prevB + k;
    prevJ = j;
    prevB = b;
  }

  const usedGaps = new Set<number>();
  let out = '';
  map.forEach((b, j) => {
    const prev = j === 0 ? -1 : map[j - 1];
    if (b !== null && (j === 0 ? b === 0 : prev !== null && b === prev + 1)) {
      out += source.gaps[b];
      usedGaps.add(b);
    } else {
      out += current.gaps[j];
    }
    out += b !== null && matched[j] === b ? source.blocks[b] : replacement[j];
  });
  // A gap that held something (a link reference definition) survives its neighbours' moves.
  for (let g = 0; g < source.gaps.length - 1; g++) {
    if (!usedGaps.has(g) && source.gaps[g].trim()) out += `\n\n${source.gaps[g].trim()}`;
  }
  return out + source.gaps[source.gaps.length - 1];
}
