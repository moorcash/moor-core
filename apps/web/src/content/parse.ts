/**
 * A deliberately small Markdown subset: the legal pages and docs only use front matter, headings, paragraphs, flat
 * lists, blockquotes, pipe tables and inline code, bold and links. Anything else renders as a paragraph.
 */

export type Block =
  | { type: 'heading'; level: number; text: string; id: string }
  | { type: 'paragraph'; text: string }
  | { type: 'list'; ordered: boolean; items: string[] }
  | { type: 'quote'; text: string }
  | { type: 'table'; head: string[]; rows: string[][] };

export interface Doc {
  meta: Record<string, string>;
  blocks: Block[];
}

/** Trims one character from both ends by scanning, so no anchored repeat can backtrack on a long run. */
function trimChar(s: string, c: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s[start] === c) start++;
  while (end > start && s[end - 1] === c) end--;
  return s.slice(start, end);
}

/** Heading text to an anchor id: lower case, Markdown marks dropped, every other run of symbols becomes one dash. */
export function slugify(text: string): string {
  const plain = text.toLowerCase().replace(/[`*[\]()]/g, '');
  return trimChar(plain.replace(/[^a-z0-9]+/g, '-'), '-');
}

function splitFrontMatter(source: string): { meta: Record<string, string>; body: string } {
  if (!source.startsWith('---\n')) return { meta: {}, body: source };
  const close = source.indexOf('\n---\n', 3);
  if (close === -1) return { meta: {}, body: source };
  const meta: Record<string, string> = {};
  for (const line of source.slice(4, close).split('\n')) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: source.slice(close + 5) };
}

const cells = (row: string) =>
  trimChar(row.trim(), '|')
    .split('|')
    .map((c) => c.trim());

const HEADING = /^(#{1,6}) (.*)$/;
const LIST_ITEM = /^ *(-|\d+\.) (.*)$/;
const startsBlock = (line: string) =>
  HEADING.test(line) || line.startsWith('>') || line.startsWith('|') || LIST_ITEM.test(line);

export function parseMarkdown(source: string): Doc {
  const { meta, body } = splitFrontMatter(source.replaceAll('\r', ''));
  const lines = body.split('\n');
  const blocks: Block[] = [];
  const seen = new Map<string, number>();
  let i = 0;
  const at = (n: number) => lines[n] ?? '';

  while (i < lines.length) {
    const line = at(i);
    if (!line.trim()) {
      i++;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      const text = (heading[2] ?? '').trim();
      const base = slugify(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const level = (heading[1] ?? '#').length;
      blocks.push({ type: 'heading', level, text, id: count ? `${base}-${count}` : base });
      i++;
      continue;
    }

    if (line.startsWith('>')) {
      const quoted: string[] = [];
      while (i < lines.length && at(i).startsWith('>')) quoted.push(at(i++).slice(1).trim());
      blocks.push({ type: 'quote', text: quoted.join(' ') });
      continue;
    }

    if (line.startsWith('|')) {
      const rows: string[][] = [];
      while (i < lines.length && at(i).startsWith('|')) rows.push(cells(at(i++)));
      const [head = [], , ...rest] = rows;
      blocks.push({ type: 'table', head, rows: rest });
      continue;
    }

    const first = LIST_ITEM.exec(line);
    if (first) {
      const items: string[] = [];
      while (i < lines.length) {
        const next = LIST_ITEM.exec(at(i));
        if (next) {
          items.push((next[2] ?? '').trim());
          i++;
          continue;
        }
        // An indented line wraps the previous item.
        const last = items.length - 1;
        if (at(i).trim() && at(i).startsWith(' ') && last >= 0) {
          items[last] = `${items[last]} ${at(i).trim()}`;
          i++;
          continue;
        }
        break;
      }
      blocks.push({ type: 'list', ordered: first[1] !== '-', items });
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && at(i).trim() && !startsBlock(at(i))) para.push(at(i++).trim());
    blocks.push({ type: 'paragraph', text: para.join(' ') });
  }

  return { meta, blocks };
}
