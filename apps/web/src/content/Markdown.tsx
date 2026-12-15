import type { ReactNode } from 'react';

import { Link } from '../components/Link';
import type { Block } from './parse';

// Code spans come first so their contents are never read as bold or links.
const INLINE =
  /`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)\s]+)\)|(https:\/\/[^\s)`]+[^\s).,;:`])/g;

export function Inline({ text }: { text: string }) {
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    const at = m.index;
    if (at > last) out.push(text.slice(last, at));
    const [, code, bold, label, href, bare] = m;
    if (code !== undefined) out.push(<code key={at}>{code}</code>);
    else if (bold !== undefined)
      out.push(
        <strong key={at}>
          <Inline text={bold} />
        </strong>,
      );
    else if (label !== undefined && href !== undefined)
      out.push(
        <Link key={at} href={href}>
          <Inline text={label} />
        </Link>,
      );
    else if (bare !== undefined)
      out.push(
        <Link key={at} href={bare}>
          {bare.slice('https://'.length)}
        </Link>,
      );
    last = at + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}

/** Long all-caps legal clauses are set in small caps, so they stay readable without losing their emphasis. */
const isShouting = (text: string) =>
  text.length > 80 && text === text.toUpperCase() && /[A-Z]/.test(text);

export function Markdown({ blocks }: { blocks: Block[] }) {
  return blocks.map((block, i) => {
    switch (block.type) {
      case 'heading': {
        const Tag = `h${Math.min(Math.max(block.level, 2), 6)}` as 'h2';
        return (
          <Tag key={i} id={block.id}>
            <Inline text={block.text} />
          </Tag>
        );
      }
      case 'paragraph':
        return (
          <p key={i} className={isShouting(block.text) ? 'md-caps' : undefined}>
            <Inline text={block.text} />
          </p>
        );
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag key={i} className={isShouting(block.items.join(' ')) ? 'md-caps' : undefined}>
            {block.items.map((item, j) => (
              <li key={j}>
                <Inline text={item} />
              </li>
            ))}
          </Tag>
        );
      }
      case 'quote':
        return (
          <aside key={i} className="md-callout">
            <p>
              <Inline text={block.text} />
            </p>
          </aside>
        );
      case 'table':
        return (
          <div key={i} className="md-table" role="region" aria-label="Table" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  {block.head.map((c, j) => (
                    <th key={j} scope="col">
                      <Inline text={c} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((c, j) => (
                      <td key={j}>
                        <Inline text={c} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}
