import { Link } from '../components/Link';

export function NotFound() {
  return (
    <section className="notfound" aria-labelledby="notfound-title">
      <p className="notfound__code">404</p>
      <h1 id="notfound-title">This page isn't here</h1>
      <p>The link may be old, or the address has a typo.</p>
      <div className="notfound__links">
        <Link className="notfound__primary" href="/">
          Back to the app
        </Link>
        <Link href="/docs">Read the docs</Link>
      </div>
    </section>
  );
}
