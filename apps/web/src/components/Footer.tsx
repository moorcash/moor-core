import { Link } from './Link';

const SUPPORT_URL = 'https://github.com/moorcash';

/** One thin row on every screen: the legal pages and Docs on the left, Support on the right. */
export function Footer({ path }: { path: string }) {
  const current = (href: string) => (path === href ? 'page' : undefined);
  const inDocs = path === '/docs' || path.startsWith('/docs/');
  return (
    <footer className="sitefoot">
      <nav className="sitefoot__legal" aria-label="Footer">
        <Link href="/privacy-policy" aria-current={current('/privacy-policy')}>
          Privacy Policy
        </Link>
        <span className="sitefoot__bar" aria-hidden="true" />
        <Link href="/terms-of-use" aria-current={current('/terms-of-use')}>
          Terms of Use
        </Link>
        <span className="sitefoot__bar" aria-hidden="true" />
        <Link href="/docs" aria-current={inDocs ? 'page' : undefined}>
          Docs
        </Link>
      </nav>
      <Link className="sitefoot__support" href={SUPPORT_URL}>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path
            d="M2.75 4.25a1.5 1.5 0 0 1 1.5-1.5h7.5a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H7.5l-3 2.5v-2.5h-.25a1.5 1.5 0 0 1-1.5-1.5z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
        </svg>
        Support
        <span className="sr-only"> (opens in a new tab)</span>
      </Link>
    </footer>
  );
}
