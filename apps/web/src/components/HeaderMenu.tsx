import { usePopover } from '../lib/hooks';

type Page = 'swap' | 'portfolio';
type Panel = 'history' | 'settings';

/**
 * Phone and small-tablet header: the page links, History and Settings fold into one menu so the bar stays a
 * single row. `page` is null off the app screen, so neither Swap nor Portfolio reads as current there.
 */
export function HeaderMenu({
  page,
  onPage,
  onPanel,
}: {
  page: Page | null;
  onPage: (p: Page) => void;
  onPanel: (p: Panel) => void;
}) {
  const { open, setOpen, root, trigger, pick } = usePopover();
  const items: { label: string; current?: boolean; run: () => void }[] = [
    { label: 'Swap', current: page === 'swap', run: () => onPage('swap') },
    { label: 'Portfolio', current: page === 'portfolio', run: () => onPage('portfolio') },
    { label: 'History', run: () => onPanel('history') },
    { label: 'Settings', run: () => onPanel('settings') },
  ];

  return (
    <div className="hmenu" ref={root}>
      <button
        type="button"
        className="pill pill--icon"
        ref={trigger}
        aria-label="Menu"
        aria-expanded={open}
        aria-controls="hmenu-list"
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
          <path
            d={open ? 'M5 5l10 10M15 5 5 15' : 'M3.5 5.5h13M3.5 10h13M3.5 14.5h13'}
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
      </button>
      {open && (
        <div className="csel__menu hmenu__list" id="hmenu-list">
          <ul aria-label="Menu">
            {items.map((item, i) => (
              <li key={item.label} style={{ animationDelay: `${i * 0.025}s` }}>
                <button
                  type="button"
                  data-choice
                  aria-current={item.current ? 'page' : undefined}
                  onClick={() => {
                    pick();
                    item.run();
                  }}
                >
                  <span>{item.label}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
