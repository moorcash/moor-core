import { describe, expect, it } from 'vitest';

import { docPage, legalPage } from '../src/content/pages';
import { parseMarkdown, slugify } from '../src/content/parse';

describe('markdown subset', () => {
  it('reads front matter and every block type', () => {
    const doc = parseMarkdown(
      [
        '---',
        'title: Fees',
        'slug: fees',
        '---',
        '# Fees',
        '',
        'One line',
        'and its wrap.',
        '',
        '- first',
        '  continued',
        '- second',
        '',
        '1. one',
        '2. two',
        '',
        '> A note',
        '> on two lines',
        '',
        '| Action | Fee |',
        '|---|---|',
        '| Deposit | None |',
      ].join('\r\n'),
    );
    expect(doc.meta).toEqual({ title: 'Fees', slug: 'fees' });
    expect(doc.blocks).toEqual([
      { type: 'heading', level: 1, text: 'Fees', id: 'fees' },
      { type: 'paragraph', text: 'One line and its wrap.' },
      { type: 'list', ordered: false, items: ['first continued', 'second'] },
      { type: 'list', ordered: true, items: ['one', 'two'] },
      { type: 'quote', text: 'A note on two lines' },
      { type: 'table', head: ['Action', 'Fee'], rows: [['Deposit', 'None']] },
    ]);
  });

  it('gives repeated headings distinct ids', () => {
    const ids = parseMarkdown('## Fees\n\n## Fees\n\n### `code` and **bold**').blocks.map((b) =>
      b.type === 'heading' ? b.id : '',
    );
    expect(ids).toEqual(['fees', 'fees-1', 'code-and-bold']);
  });

  it('slugs headings without leading or trailing dashes, in one pass over long runs', () => {
    expect(slugify('  3.1 Acknowledgment of Risks!  ')).toBe('3-1-acknowledgment-of-risks');
    expect(slugify(`a${'-'.repeat(50_000)}`)).toBe('a');
  });

  it('treats a file without front matter as all body', () => {
    expect(parseMarkdown('---\nno close').meta).toEqual({});
  });
});

describe('page sources', () => {
  it('lifts the legal title and Last Updated line out of the body', () => {
    const page = legalPage(
      '/x',
      '# Terms\n\nLast Updated: December 15, 2026\n\n## 1.0 Scope\n\nText.',
    );
    expect(page).toMatchObject({ title: 'Terms', updated: 'December 15, 2026' });
    expect(page.blocks.map((b) => b.type)).toEqual(['heading', 'paragraph']);
  });

  it('builds a doc from its front matter and drops its H1', () => {
    const page = docPage(
      '---\ntitle: Wallet keys\nslug: technical/wallet-keys\ngroup: Technical\norder: 12\n---\n# Wallet keys\n\nBody.',
    );
    expect(page).toMatchObject({
      path: '/docs/technical/wallet-keys',
      group: 'Technical',
      order: 12,
    });
    expect(page.blocks).toEqual([{ type: 'paragraph', text: 'Body.' }]);
  });
});
