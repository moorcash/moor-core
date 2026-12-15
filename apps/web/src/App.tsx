import { useEffect, useState, type KeyboardEvent } from 'react';
import { LOCAL_CHAIN } from './lib/localChain';
import { chainOf } from './lib/market';
import { usePoolLive } from './lib/pool';
import { SessionProvider, useSession } from './lib/session';
import { PrivateGate, PrivateSend } from './swap/PrivatePanel';
import { PrivateSwap } from './swap/PrivateSwap';
import { PrivateWithdraw } from './swap/PrivateWithdraw';
import { ChainSelect } from './components/ChainSelect';
import { Brand, ChompLoader } from './components/Brand';
import { HistoryPanel, WalletPanel } from './components/Panels';
import { SettingsPanel } from './components/SettingsPanel';
import { HeaderMenu } from './components/HeaderMenu';
import { PriceProtection } from './components/PriceProtection';
import { Intro } from './components/Intro';
import { Toaster } from './components/Toaster';
import { NetworkBanner } from './components/NetworkBanner';
import { CeremonyBanner } from './components/CeremonyBanner';
import { EmptyBalance } from './components/EmptyBalance';
import { Portfolio } from './swap/Portfolio';
import { ConnectWallet } from './components/ConnectWallet';
import { Footer } from './components/Footer';
import { usePriceFeed } from './lib/prices';
import { navigate, useNavigationScroll, usePath } from './lib/router';
import { resolveRoute, type Route } from './content/pages';
import { CeremonyPage } from './pages/CeremonyPage';
import { LegalPage } from './pages/LegalPage';
import { DocsPage } from './pages/DocsPage';
import { NotFound } from './pages/NotFound';

type Tab = 'swap' | 'send' | 'withdraw';

const TABS: { id: Tab; label: string }[] = [
  { id: 'swap', label: 'Swap' },
  { id: 'send', label: 'Send' },
  { id: 'withdraw', label: 'Withdraw' },
];

const LOCAL_NOTE = `Local test chain: balances, proofs and transactions are real, on UNSAFE test keys and test tokens. ${
  LOCAL_CHAIN?.swap?.kind === 'uniswap'
    ? "It forks Robinhood Chain, so Private Swaps trade against Uniswap's real pools there."
    : 'Private Swap prices come from a fixed-price test router.'
}`;

const APP_TITLE = 'MOOR · Private balance';

function titleOf(route: Route): string {
  switch (route.kind) {
    case 'app':
      return APP_TITLE;
    case 'legal':
      return `${route.page.title} · MOOR`;
    case 'doc':
      return `${route.page.title} · MOOR Docs`;
    case 'ceremony':
      return 'Trusted setup ceremony · MOOR';
    case 'notFound':
      return 'Page not found · MOOR';
  }
}

export default function App() {
  return (
    <SessionProvider>
      <Shell />
    </SessionProvider>
  );
}

function Shell() {
  const { connected, unlocked, chain, switchingTo, connectError, privateBalance, settings } =
    useSession();
  const path = usePath();
  const route = resolveRoute(path);
  useNavigationScroll(path);
  const title = titleOf(route);
  useEffect(() => {
    document.title = title;
  }, [title]);
  const [tab, setTab] = useState<Tab>('swap');
  // First visit to the app screen: the chomping mark holds the page until about 5 s after navigation started (and fonts
  // are in), then fades out. A docs or legal link opens straight to its text.
  const [boot, setBoot] = useState<'on' | 'leaving' | 'off'>(() =>
    route.kind === 'app' ? 'on' : 'off',
  );
  useEffect(() => {
    if (boot === 'off') return;
    let live = true;
    void Promise.all([
      document.fonts.ready,
      new Promise((r) => window.setTimeout(r, Math.max(0, 5000 - performance.now()))),
    ]).then(() => {
      if (!live) return;
      setBoot('leaving');
      window.setTimeout(() => {
        if (live) setBoot('off');
      }, 260);
    });
    return () => {
      live = false;
    };
    // Runs once, on first load; later state changes must not restart the boot screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [page, setPage] = useState<'swap' | 'portfolio'>('swap');
  const onApp = route.kind === 'app';
  // The Swap and Portfolio links also lead home from the docs and legal pages.
  const showPage = (p: 'swap' | 'portfolio') => {
    setPage(p);
    if (!onApp) navigate('/');
  };
  const [panel, setPanel] = useState<'history' | 'wallet' | 'settings' | null>(null);
  // Set when the wallet panel opens from the empty-balance prompt, so it lands on the move-in form.
  const [moveIn, setMoveIn] = useState(false);
  const [walletOpen, setWalletOpen] = useState(false);
  const openWallet = () => setWalletOpen(true);
  // A chain without a pool keeps every screen; only the primary buttons wait (poolAction).
  const live = usePoolLive();
  // Hidden balances stay hidden: the prompt would give away that the balance is zero.
  const empty =
    live &&
    connected &&
    unlocked &&
    !settings.hideBalances &&
    Object.values(privateBalance).every((v) => !(v > 0));
  // Subscribed for the re-render: dollar values follow each price refresh.
  usePriceFeed();

  // Arrow keys move between tabs, as in any tab bar; the panel follows the focused tab.
  const onTabKey = (e: KeyboardEvent) => {
    const ids = TABS.map((t) => t.id);
    const i = ids.indexOf(tab);
    const next =
      e.key === 'ArrowRight'
        ? ids[(i + 1) % ids.length]
        : e.key === 'ArrowLeft'
          ? ids[(i - 1 + ids.length) % ids.length]
          : e.key === 'Home'
            ? ids[0]
            : e.key === 'End'
              ? ids[ids.length - 1]
              : null;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    document.getElementById(`tab-${next}`)?.focus();
  };

  return (
    <div className="app">
      <a className="skip" href="#main">
        Skip to content
      </a>
      <header className="top">
        <div className="top__start">
          <Brand />
          <nav className="nav" aria-label="Main">
            <button
              type="button"
              className="nav__link"
              aria-current={onApp && page === 'swap' ? 'page' : undefined}
              onClick={() => showPage('swap')}
            >
              Swap
            </button>
            <button
              type="button"
              className="nav__link"
              aria-current={onApp && page === 'portfolio' ? 'page' : undefined}
              onClick={() => showPage('portfolio')}
            >
              Portfolio
            </button>
          </nav>
        </div>
        <div className="top__end">
          <ChainSelect />
          <button
            type="button"
            className="pill top__wide"
            onClick={() => setPanel('history')}
            aria-haspopup="dialog"
            aria-label="History"
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.6" />
              <path
                d="M8 4.8V8l2.2 1.4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
            <span className="pill__text">History</span>
          </button>
          <button
            type="button"
            className="pill pill--icon top__wide"
            onClick={() => setPanel('settings')}
            aria-haspopup="dialog"
            aria-label="Settings"
          >
            <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true">
              <path
                d="M3.5 6h8M15.5 6h1M3.5 14h1M8.5 14h8"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
              />
              <circle cx="13.5" cy="6" r="2" fill="none" stroke="currentColor" strokeWidth="1.75" />
              <circle cx="6.5" cy="14" r="2" fill="none" stroke="currentColor" strokeWidth="1.75" />
            </svg>
          </button>
          {connected ? (
            <button
              type="button"
              className="pill pill--wallet"
              onClick={() => {
                setMoveIn(false);
                setPanel('wallet');
              }}
              aria-haspopup="dialog"
              aria-label="Wallet"
            >
              <span className="pill__dot" aria-hidden="true" />
              <span className="pill__text">Wallet</span>
            </button>
          ) : (
            <button
              type="button"
              className="pill pill--strong"
              onClick={openWallet}
              aria-haspopup="dialog"
              aria-label="Connect wallet"
            >
              <span>
                Connect<span className="connect__more"> wallet</span>
              </span>
            </button>
          )}
          <HeaderMenu page={onApp ? page : null} onPage={showPage} onPanel={setPanel} />
        </div>
      </header>

      <main className={onApp ? 'stage' : 'page'} id="main" tabIndex={-1}>
        {route.kind === 'legal' ? (
          <LegalPage page={route.page} />
        ) : route.kind === 'doc' ? (
          <DocsPage key={route.page.slug} page={route.page} />
        ) : route.kind === 'ceremony' ? (
          <CeremonyPage />
        ) : route.kind === 'notFound' ? (
          <NotFound />
        ) : page === 'portfolio' ? (
          <Portfolio onOpenPrivate={() => setPage('swap')} onConnect={openWallet} />
        ) : (
          <div className="swapcol">
            <h1 className="sr-only">Private {TABS.find((t) => t.id === tab)?.label ?? 'Swap'}</h1>
            <Intro />
            <NetworkBanner />
            <CeremonyBanner />
            {connectError && !walletOpen && (
              <p className="connect-err" role="alert">
                {connectError}
              </p>
            )}
            {empty && (
              <EmptyBalance
                onMoveIn={() => {
                  setMoveIn(true);
                  setPanel('wallet');
                }}
              />
            )}
            <div className="modes-bar">
              <div
                className="modes"
                role="tablist"
                aria-label="Private actions"
                onKeyDown={onTabKey}
              >
                {TABS.map((t) => (
                  <button
                    key={t.id}
                    id={`tab-${t.id}`}
                    type="button"
                    role="tab"
                    aria-selected={tab === t.id}
                    aria-controls="panel"
                    tabIndex={tab === t.id ? 0 : -1}
                    className="modes__tab"
                    onClick={() => setTab(t.id)}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
              <div className="modes__tools">{tab === 'swap' && <PriceProtection />}</div>
            </div>
            <section
              className="box"
              id="panel"
              role="tabpanel"
              aria-labelledby={`tab-${tab}`}
              key={`${chain}-${tab}`}
            >
              {live && !(connected && unlocked) ? (
                <PrivateGate onConnect={openWallet} />
              ) : tab === 'send' ? (
                <PrivateSend />
              ) : tab === 'withdraw' ? (
                <PrivateWithdraw />
              ) : (
                <PrivateSwap />
              )}
            </section>
            {import.meta.env.DEV && chain === 'local' && <p className="devnote">{LOCAL_NOTE}</p>}
          </div>
        )}
      </main>

      <Footer path={path} />

      {panel === 'history' && <HistoryPanel onClose={() => setPanel(null)} />}
      {panel === 'wallet' && (
        <WalletPanel onClose={() => setPanel(null)} startWith={moveIn ? 'toPrivate' : null} />
      )}
      {panel === 'settings' && <SettingsPanel onClose={() => setPanel(null)} />}
      {walletOpen && <ConnectWallet onClose={() => setWalletOpen(false)} />}
      <Toaster />
      {switchingTo && (
        // The whole page waits on the new network, so nothing is traded against the old one meanwhile.
        <ChompLoader label={`Loading ${chainOf(switchingTo).name}`} />
      )}
      {boot !== 'off' && <ChompLoader label="Loading MOOR" leaving={boot === 'leaving'} solid />}
    </div>
  );
}
