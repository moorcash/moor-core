import { useEffect, useRef, useState, type ComponentType } from 'react';
import { createPortal } from 'react-dom';
import WalletCoinbase from '@web3icons/react/icons/wallets/WalletCoinbase';
import WalletMetamask from '@web3icons/react/icons/wallets/WalletMetamask';
import WalletOkx from '@web3icons/react/icons/wallets/WalletOkx';
import WalletPhantom from '@web3icons/react/icons/wallets/WalletPhantom';
import WalletRabby from '@web3icons/react/icons/wallets/WalletRabby';
import WalletTrust from '@web3icons/react/icons/wallets/WalletTrust';
import { useDialogFocus, useExit } from '../lib/hooks';
import { LOCAL_CHAIN } from '../lib/localChain';
import { CHAINS } from '../lib/market';
import type { Eip1193 } from '../lib/onchain';
import { useSession } from '../lib/session';
import { useAnnouncedWallets, walletRows, type WalletId, type WalletRow } from '../lib/wallets';
import { ChainMark } from './Logos';

type IconProps = {
  size?: number;
  variant?: 'branded';
  className?: string;
  'aria-hidden'?: boolean;
};

// Bundled marks for the wallets web3icons covers. Binance Wallet and Brave Wallet use the icon they announce, or a letter.
const MARKS: Partial<Record<WalletId, ComponentType<IconProps>>> = {
  metamask: WalletMetamask,
  rabby: WalletRabby,
  coinbase: WalletCoinbase,
  phantom: WalletPhantom,
  okx: WalletOkx,
  trust: WalletTrust,
};

const STATUS_TEXT = { connected: 'Connected', ready: 'Detected', install: 'Install' } as const;

const TEST_KEY = 'local-test';

function WalletIcon({ row }: { row: Pick<WalletRow, 'id' | 'name' | 'icon'> }) {
  // A CSP that blocks data: images fails the announced icon; the letter takes its place.
  const [broken, setBroken] = useState(false);
  const Mark = row.id ? MARKS[row.id] : undefined;
  if (Mark) return <Mark size={28} variant="branded" className="logo" aria-hidden />;
  if (row.icon && !broken)
    return (
      <img
        className="logo cw__img"
        src={row.icon}
        width={28}
        height={28}
        alt=""
        onError={() => setBroken(true)}
      />
    );
  return (
    <span className="cw__letter" aria-hidden="true">
      {row.name.charAt(0).toUpperCase()}
    </span>
  );
}

/**
 * The Connect Wallet dialog: wallets found in this browser on the left, the network to use on the right.
 * Mount it only while open; it closes itself once the picked wallet connects.
 */
export function ConnectWallet({ onClose }: { onClose: () => void }) {
  const {
    connect,
    connected,
    connecting,
    connectError,
    walletProvider,
    chain,
    setChain,
    switchingTo,
  } = useSession();
  const panel = useRef<HTMLDivElement>(null);
  useDialogFocus(panel);
  const [leaving, leave] = useExit(onClose);
  const closeRef = useRef(onClose);
  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const announced = useAnnouncedWallets();
  const legacy = (window as unknown as { ethereum?: Eip1193 }).ethereum;
  const rows = walletRows(announced, legacy, connected ? walletProvider : null);

  // The last wallet picked here. While its request is open the rows wait; once it connects the dialog closes.
  const [picked, setPicked] = useState<{ key: string; provider: Eip1193 } | null>(null);
  const [loadingTest, setLoadingTest] = useState(false);
  const [testError, setTestError] = useState('');
  const busy = connecting || loadingTest;
  const waiting = (key: string) =>
    busy && (picked?.key === key || (loadingTest && key === TEST_KEY));
  useEffect(() => {
    if (!connecting && connected && picked && walletProvider === picked.provider)
      closeRef.current();
  }, [picked, connecting, connected, walletProvider]);

  const pick = (key: string, provider: Eip1193, name?: string) => {
    setPicked({ key, provider });
    connect(provider, name);
  };

  const pickTestWallet = async () => {
    if (!LOCAL_CHAIN) return;
    setLoadingTest(true);
    setTestError('');
    try {
      const { createTestWallet } = await import('../dev/testWallet');
      pick(TEST_KEY, createTestWallet(LOCAL_CHAIN));
    } catch {
      // Seen when the dev server restarts under an open page: the chunk is gone until a reload.
      setTestError("The test wallet didn't load. Reload the page and try again.");
    } finally {
      setLoadingTest(false);
    }
  };

  const testConnected = import.meta.env.DEV && connected && !!walletProvider?.isMoorTestWallet;

  return createPortal(
    <div
      className="sheet"
      role="presentation"
      data-leaving={leaving || undefined}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) leave();
      }}
    >
      <div
        className="sheet__panel cw"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="cw-title"
      >
        <header className="sheet__head">
          <h2 id="cw-title">Connect Wallet</h2>
          <button
            type="button"
            className="drawer__close"
            aria-label="Close"
            onClick={leave}
            autoFocus
          >
            <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
              <path
                d="M4 4l8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </header>

        <div className="cw__cols">
          <section className="cw__col" aria-labelledby="cw-browser">
            <h3 className="cw__label" id="cw-browser">
              Browser
            </h3>
            <ul className="cw__wallets">
              {import.meta.env.DEV && LOCAL_CHAIN && (
                <li>
                  <button
                    type="button"
                    className="cw__wallet"
                    aria-current={testConnected || undefined}
                    disabled={busy}
                    onClick={() => void pickTestWallet()}
                  >
                    <span className="cw__letter" aria-hidden="true">
                      T
                    </span>
                    <span className="cw__name">
                      Local test wallet
                      <small>Dev build, Anvil account A</small>
                    </span>
                    <span
                      className="cw__status"
                      data-status={testConnected ? 'connected' : 'ready'}
                    >
                      {waiting(TEST_KEY) ? 'Opening…' : testConnected ? 'Connected' : 'Detected'}
                    </span>
                  </button>
                </li>
              )}
              {rows.map((row) => (
                <li key={row.key}>
                  {row.provider ? (
                    <button
                      type="button"
                      className="cw__wallet"
                      aria-current={row.status === 'connected' || undefined}
                      disabled={busy}
                      onClick={() => {
                        if (row.status === 'connected') leave();
                        else if (row.provider) pick(row.key, row.provider, row.name);
                      }}
                    >
                      <WalletIcon row={row} />
                      <span className="cw__name">{row.name}</span>
                      <span className="cw__status" data-status={row.status}>
                        {waiting(row.key) ? 'Check your wallet' : STATUS_TEXT[row.status]}
                      </span>
                    </button>
                  ) : (
                    row.site && (
                      <a
                        className="cw__wallet"
                        href={row.site}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={`Install ${row.name} (opens in a new tab)`}
                      >
                        <WalletIcon row={row} />
                        <span className="cw__name">{row.name}</span>
                        <span className="cw__status" data-status="install">
                          Install
                          <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                            <path
                              d="M4 2.5h5.5V8M9.5 2.5 3 9"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </span>
                      </a>
                    )
                  )}
                </li>
              ))}
            </ul>
          </section>

          <section className="cw__col" aria-labelledby="cw-chains">
            <h3 className="cw__label" id="cw-chains">
              Chains
            </h3>
            <div className="cw__chains">
              {CHAINS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className="cw__chain"
                  aria-pressed={c.id === chain}
                  aria-busy={switchingTo === c.id || undefined}
                  disabled={!!switchingTo && switchingTo !== c.id}
                  onClick={() => void setChain(c.id)}
                >
                  <ChainMark id={c.id} size={32} />
                  <span>{switchingTo === c.id ? 'Loading…' : c.name}</span>
                </button>
              ))}
            </div>
          </section>
        </div>

        {(connectError || testError) && (
          <p className="sheet__err" role="alert">
            {connectError || testError}
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}
