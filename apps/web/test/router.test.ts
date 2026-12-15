import { afterEach, describe, expect, it, vi } from 'vitest';

import { DOC_PAGES, resolveRoute } from '../src/content/pages';
import { navigate, normalizePath } from '../src/lib/router';
import { trimTrailingSlashes } from '../src/lib/text';

afterEach(() => {
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('paths', () => {
  it('drops trailing slashes and keeps the root', () => {
    expect(normalizePath('/docs/fees/')).toBe('/docs/fees');
    expect(normalizePath('/privacy-policy///')).toBe('/privacy-policy');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('//')).toBe('/');
  });

  it('trims a long run of slashes in one pass', () => {
    expect(trimTrailingSlashes(`/a${'/'.repeat(50_000)}`)).toBe('/a');
  });
});

describe('routes', () => {
  it('maps the swap screen, both legal pages, docs and nested docs', () => {
    expect(resolveRoute('/')).toEqual({ kind: 'app' });
    expect(resolveRoute('/ceremony')).toEqual({ kind: 'ceremony' });
    const privacy = resolveRoute('/privacy-policy');
    expect(privacy.kind === 'legal' && privacy.page.title).toBe('Privacy Policy');
    const terms = resolveRoute('/terms-of-use');
    expect(terms.kind === 'legal' && terms.page.updated).toBe('December 15, 2026');
    const docs = resolveRoute('/docs');
    expect(docs.kind === 'doc' && docs.page.slug).toBe('introduction');
    const nested = resolveRoute('/docs/technical/wallet-keys');
    expect(nested.kind === 'doc' && nested.page.group).toBe('Technical');
  });

  it('has no Risk Policy, and anything unknown is a 404', () => {
    expect(resolveRoute('/risk-policy')).toEqual({ kind: 'notFound' });
    expect(resolveRoute('/docs/nope')).toEqual({ kind: 'notFound' });
    expect(resolveRoute('/website')).toEqual({ kind: 'notFound' });
  });

  it('orders the docs by their front matter and links each to its own path', () => {
    expect(DOC_PAGES.map((p) => p.order)).toEqual(
      [...DOC_PAGES.map((p) => p.order)].sort((a, b) => a - b),
    );
    expect(DOC_PAGES.every((p) => p.path === `/docs/${p.slug}` && p.title)).toBe(true);
  });

  it('every in-text link in the docs and legal pages leads to a real page', () => {
    const sources = Object.values(
      import.meta.glob<string>('../src/content/**/*.md', {
        query: '?raw',
        import: 'default',
        eager: true,
      }),
    );
    const targets = sources.flatMap((s) =>
      [...s.matchAll(/\]\((\/[^)#\s]*)/g)].map((m) => m[1] ?? ''),
    );
    expect(targets.length).toBeGreaterThan(10);
    for (const target of targets)
      expect(resolveRoute(normalizePath(target)).kind, target).not.toBe('notFound');
  });
});

describe('navigate', () => {
  it('pushes a history entry, tells listeners, and starts the new page at the top', () => {
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const heard = vi.fn();
    window.addEventListener('moor:navigate', heard);
    const before = window.history.length;
    navigate('/docs/fees');
    window.removeEventListener('moor:navigate', heard);
    expect(window.location.pathname).toBe('/docs/fees');
    expect(window.history.length).toBe(before + 1);
    expect(heard).toHaveBeenCalledOnce();
    expect(scroll).not.toHaveBeenCalled();
  });

  it('only scrolls when the link points at the page already shown', () => {
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    window.history.replaceState(null, '', '/terms-of-use');
    const before = window.history.length;
    navigate('/terms-of-use');
    expect(window.history.length).toBe(before);
    expect(scroll).toHaveBeenCalledWith(0, 0);
  });
});
