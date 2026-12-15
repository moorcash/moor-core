import { useState } from 'react';

import { Markdown } from '../content/Markdown';
import { DOC_GROUPS, DOC_PAGES, type DocPage } from '../content/pages';
import { Link } from '../components/Link';

/** Render with `key={page.slug}`, so the phone menu starts closed on every page. */
export function DocsPage({ page }: { page: DocPage }) {
  const [navOpen, setNavOpen] = useState(false);
  const index = DOC_PAGES.indexOf(page);
  const prev = DOC_PAGES[index - 1];
  const next = DOC_PAGES[index + 1];

  return (
    <div className="docs">
      <button
        type="button"
        className="docs__toggle"
        aria-expanded={navOpen}
        aria-controls="docs-nav"
        onClick={() => setNavOpen((v) => !v)}
      >
        <span>
          <span className="docs__toggle-label">Docs</span>
          {page.title}
        </span>
        <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path
            d="M3 4.5 6 7.5 9 4.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      <nav id="docs-nav" className={`docs__nav${navOpen ? ' is-open' : ''}`} aria-label="Docs">
        {DOC_GROUPS.map((group) => (
          <div key={group.label || 'main'} className="docs__group">
            {group.label && <h2>{group.label}</h2>}
            <ul>
              {group.pages.map((p) => (
                <li key={p.slug}>
                  <Link href={p.path} aria-current={p === page ? 'page' : undefined}>
                    {p.title}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <article className="docs__body">
        <header className="docs__head">
          {page.group && <p className="docs__eyebrow">{page.group}</p>}
          <h1>{page.title}</h1>
          {page.description && <p className="docs__lede">{page.description}</p>}
        </header>
        <div className="prose">
          <Markdown blocks={page.blocks} />
        </div>
        <nav className="docs__pager" aria-label="Previous and next">
          {prev && (
            <Link className="docs__step docs__step--prev" href={prev.path}>
              <span>Previous</span>
              {prev.title}
            </Link>
          )}
          {next && (
            <Link className="docs__step docs__step--next" href={next.path}>
              <span>Next</span>
              {next.title}
            </Link>
          )}
        </nav>
      </article>
    </div>
  );
}
