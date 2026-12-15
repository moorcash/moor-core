import { Markdown } from '../content/Markdown';
import type { LegalPage as Page } from '../content/pages';

export function LegalPage({ page }: { page: Page }) {
  return (
    <article className="legal">
      <header className="legal__head">
        <h1>{page.title}</h1>
        <p className="legal__date">Last Updated: {page.updated}</p>
      </header>
      <div className="prose">
        <Markdown blocks={page.blocks} />
      </div>
    </article>
  );
}
