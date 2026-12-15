import { parseMarkdown, type Block } from './parse';
import privacySource from './legal/privacy-policy.md?raw';
import termsSource from './legal/terms-of-use.md?raw';

export interface LegalPage {
  path: string;
  title: string;
  updated: string;
  blocks: Block[];
}

export interface DocPage {
  slug: string;
  path: string;
  title: string;
  description: string;
  group: string;
  order: number;
  blocks: Block[];
}

const LAST_UPDATED = 'Last Updated:';

/** A legal file opens with its title (H1) and a "Last Updated" line; the page draws both itself, above the text. */
export function legalPage(path: string, source: string): LegalPage {
  const { blocks } = parseMarkdown(source);
  const titleBlock = blocks.find((b) => b.type === 'heading' && b.level === 1);
  const dateBlock = blocks.find((b) => b.type === 'paragraph' && b.text.startsWith(LAST_UPDATED));
  return {
    path,
    title: titleBlock?.type === 'heading' ? titleBlock.text : '',
    updated:
      dateBlock?.type === 'paragraph' ? dateBlock.text.slice(LAST_UPDATED.length).trim() : '',
    blocks: blocks.filter((b) => b !== titleBlock && b !== dateBlock),
  };
}

/** A doc file carries its slug, title, group and order in front matter; its H1 is drawn by the docs page. */
export function docPage(source: string): DocPage {
  const { meta, blocks } = parseMarkdown(source);
  const slug = meta.slug ?? '';
  return {
    slug,
    path: `/docs/${slug}`,
    title: meta.title ?? slug,
    description: meta.description ?? '',
    group: meta.group ?? '',
    order: Number(meta.order ?? Infinity),
    blocks: blocks.filter((b) => !(b.type === 'heading' && b.level === 1)),
  };
}

export const LEGAL_PAGES: LegalPage[] = [
  legalPage('/privacy-policy', privacySource),
  legalPage('/terms-of-use', termsSource),
];

const docSources = import.meta.glob<string>('./docs/**/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

export const DOC_PAGES: DocPage[] = Object.values(docSources)
  .map(docPage)
  .sort((a, b) => a.order - b.order);

/** Pages in sidebar order, grouped by their `group` (the ungrouped ones first, as they sort first). */
export const DOC_GROUPS = DOC_PAGES.reduce<{ label: string; pages: DocPage[] }[]>(
  (groups, page) => {
    const current = groups.at(-1);
    if (current && current.label === page.group) current.pages.push(page);
    else groups.push({ label: page.group, pages: [page] });
    return groups;
  },
  [],
);

export type Route =
  | { kind: 'app' }
  | { kind: 'legal'; page: LegalPage }
  | { kind: 'doc'; page: DocPage }
  | { kind: 'ceremony' }
  | { kind: 'notFound' };

/** Maps a normalized path to the page it shows. `/docs` opens the first doc. */
export function resolveRoute(path: string): Route {
  if (path === '/') return { kind: 'app' };
  if (path === '/ceremony') return { kind: 'ceremony' };
  const legal = LEGAL_PAGES.find((p) => p.path === path);
  if (legal) return { kind: 'legal', page: legal };
  const doc = path === '/docs' ? DOC_PAGES[0] : DOC_PAGES.find((p) => p.path === path);
  if (doc) return { kind: 'doc', page: doc };
  return { kind: 'notFound' };
}
