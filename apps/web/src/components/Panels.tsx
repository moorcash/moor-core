import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useDialogFocus, useExit, useFlash } from '../lib/hooks';
import {
  chainOf,
  COMING_SOON,
  decimalsOf,
  floorTo,
  nativeNudge,
  poolAction,
  priceOf,
  stableFor,
  fmt,
  toInput,
  tokensFor,
  usdOf,
  usdText,
  type Symbol,
} from '../lib/market';
import { useMask, useSession } from '../lib/session';
import { sanctionsBlock, useSanctions } from '../lib/sanctions';
import { usePoolLive } from '../lib/pool';
import { shortMoor } from '../lib/address';
import { Review } from './Review';
import { MetaMaskMark, TokenIcon } from './Logos';
import { TokenSelect } from './TokenSelect';
import { TokenWarnings } from '../swap/TokenWarnings';
import { Shield } from './Shield';
import { localToken, useLocalAction } from '../lib/localAction';
import { TestAccounts } from '../dev/DevWallet';

// Focusing an input on open would pop the on-screen keyboard over the drawer on touch devices.
const finePointer = () => window.matchMedia('(pointer: fine)').matches;

/** Right-hand drawer with a scrim; Escape or a click outside closes it. */
export function Drawer({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLElement>(null);
  const [leaving, leave] = useExit(onClose);
  useDialogFocus(panel);
  useEffect(() => {
    // A sheet or menu on top takes the Escape press first; the drawer closes only when it is the top layer.
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.sheet, .tsel__menu, .csel__menu'))
        onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div
      className="drawer"
      role="presentation"
      data-leaving={leaving || undefined}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) leave();
      }}
    >
      <aside
        className="drawer__panel"
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <header className="drawer__head">
          <h2>{title}</h2>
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
        <div className="drawer__body">{children}</div>
      </aside>
    </div>
  );
}

/** The wallet panel only moves funds in; taking them out is the Withdraw tab. */
type Direction = 'toPrivate';

function Holdings({
  balances,
  loading = false,
}: {
  balances: Record<Symbol, number>;
  loading?: boolean;
}) {
  const { chain } = useSession();
  const tokens = tokensFor(chain);
  const mask = useMask();
  // Unknown while any held listed token has no live price, rather than a total that silently leaves it out. Tokens
  // MOOR does not list are never priced (ADR-0047) and are left out; each still shows its own amount below.
  const values = tokens.map((t) =>
    (balances[t.symbol] ?? 0) > 0 && !t.custom ? usdOf(balances[t.symbol] ?? 0, t.symbol) : 0,
  );
  const total = values.some((v) => v === null)
    ? null
    : values.reduce<number>((s, v) => s + (v ?? 0), 0);
  // Only figures that changed since the panel opened get the bump, so opening the drawer stays still.
  const [first] = useState(balances);
  const moved = (s: Symbol) => (balances[s] ?? 0) !== first[s];
  const anyMoved = tokens.some((t) => moved(t.symbol));
  return (
    <>
      {/* Keyed on the value, so each new figure remounts and plays its bump once. */}
      <p className="hold__total">
        {loading ? (
          <span className="skel skel--lg" aria-label="Loading" />
        ) : (
          <span className={anyMoved ? 'tick' : undefined} key={total?.toFixed(2) ?? 'none'}>
            {mask(usdText(total))}
          </span>
        )}
      </p>
      <ul className="hold">
        {tokens.map((t) => (
          <li key={t.symbol}>
            <div className="hold__row">
              <TokenIcon symbol={t.symbol} size={32} />
              <span className="hold__name">
                <b>{t.symbol}</b>
                <span>{t.name}</span>
              </span>
              {loading ? (
                <span className="hold__amt">
                  <span className="skel" />
                  <span className="skel skel--sm" />
                </span>
              ) : (
                <span className="hold__amt">
                  <b className={moved(t.symbol) ? 'tick' : undefined} key={balances[t.symbol] ?? 0}>
                    {mask(fmt(balances[t.symbol] ?? 0))}
                  </b>
                  <span>{mask(usdText(usdOf(balances[t.symbol] ?? 0, t.symbol)))}</span>
                </span>
              )}
            </div>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Opens the move-in form below; a second press closes it. */
function MoveInButton({
  open,
  onOpen,
  disabled,
}: {
  open: boolean;
  onOpen: (d: Direction | null) => void;
  disabled: boolean;
}) {
  return (
    <div className="split split--one">
      <button
        type="button"
        className="split__btn"
        aria-pressed={open}
        disabled={disabled}
        onClick={() => onOpen(open ? null : 'toPrivate')}
      >
        <Shield kind="private" size={18} />
        Move to private
      </button>
    </div>
  );
}

/** Moves a token from the connected wallet into the private balance. Public onchain, and free. */
function MoveInForm({ onDone }: { onDone: (message: string) => void }) {
  const { publicBalance, privateBalance, walletShort, walletAddress, chain, settings } =
    useSession();
  const [symbol, setSymbol] = useState<Symbol>(stableFor(chain));
  const sanctions = sanctionsBlock(
    useSanctions(chain, walletAddress, settings.rpc || undefined),
    'wallet',
  );
  const available = publicBalance[symbol] ?? 0;
  const [amount, setAmount] = useState('');
  const [reviewing, setReviewing] = useState(false);
  const local = useLocalAction();
  const value = parseFloat(amount) || 0;
  const native = chainOf(chain).native;
  const nudge = nativeNudge({
    depositing: symbol,
    native,
    relay: settings.relay,
    privateNative: privateBalance[native] ?? 0,
    walletNative: publicBalance[native] ?? 0,
    price: priceOf(native),
  });

  let label = 'Move to private';
  let disabled = false;
  if (!value) {
    label = 'Enter an amount';
    disabled = true;
  } else if (value > available) {
    label = 'Insufficient balance';
    disabled = true;
  } else if (sanctions) {
    label = sanctions;
    disabled = true;
  }

  // Prove, send, then read the balances back.
  const submit = (progress: (note: string) => void) =>
    local.run((pool) => pool.deposit(localToken(symbol), amount, progress), {
      scope: 'public',
      kind: 'Deposit',
      title: 'Into private balance',
      amount: `+${fmt(value)} ${symbol}`,
      status: 'Completed',
    });
  const doneText = `Moved ${fmt(value)} ${symbol} to private`;
  const action = poolAction(usePoolLive(), disabled ? label : 'Review', disabled);

  return (
    <div className="move">
      <p className="move__route">
        <Shield kind="public" size={14} />
        Wallet
        <span className="move__arrow" aria-hidden="true">
          →
        </span>
        <Shield kind="private" size={14} />
        Private balance
      </p>
      <div className="move__amount">
        <input
          className="field"
          inputMode="decimal"
          placeholder="0"
          name="move-amount"
          autoComplete="off"
          aria-label={`Amount of ${symbol} to move`}
          autoFocus={finePointer()}
          value={amount}
          onChange={(e) => {
            const v = e.target.value.replace(',', '.');
            if (/^\d*\.?\d*$/.test(v)) setAmount(v);
          }}
        />
        <TokenSelect
          value={symbol}
          onChange={(s) => {
            setSymbol(s);
            setAmount('');
          }}
          label="Token to move"
        />
      </div>
      <div className="move__avail">
        <span>
          Available: {fmt(available)} {symbol}
        </span>
        <button
          type="button"
          className="chip"
          disabled={!available}
          onClick={() => setAmount(String(available))}
        >
          Max
        </button>
      </div>
      <dl className="costs">
        <div>
          <dt>MOOR fee</dt>
          <dd>Free</dd>
        </div>
        <div>
          <dt>Network gas</dt>
          <dd>Estimated in the review</dd>
        </div>
      </dl>
      {nudge !== null && (
        <p className="move__note move__nudge">
          Relayer fees are paid in {native} from your private balance. Add a little {native} too, or
          private actions will have to be sent from your wallet, which shows it as the sender.{' '}
          <button
            type="button"
            className="chip"
            onClick={() => {
              setSymbol(native);
              setAmount(toInput(floorTo(nudge, decimalsOf(native)), decimalsOf(native)));
            }}
          >
            Move {fmt(floorTo(nudge, decimalsOf(native)), decimalsOf(native))} {native}
          </button>
        </p>
      )}
      <TokenWarnings tokens={[symbol]} />
      <p className="move__note">
        Public onchain: your wallet {walletShort}, {symbol} and the amount.
      </p>
      <button
        type="button"
        className={`act act--sm ${action.disabled ? '' : 'act--primary'}`}
        disabled={action.disabled}
        onClick={() => setReviewing(true)}
      >
        {action.label}
      </button>
      {reviewing && (
        <Review
          title="Review move to private"
          rows={[
            { label: 'From your wallet', value: `${fmt(value)} ${symbol}`, strong: true },
            { label: 'To', value: 'Your private balance' },
            { label: 'MOOR fee', value: 'Free' },
          ]}
          privacy={{
            kind: 'public',
            text: `Moving in is public: your wallet ${walletShort}, ${symbol} and the amount. What you do inside stays private.`,
          }}
          gasUnits={250_000}
          confirmLabel="Move to private"
          doneText={`${doneText}.${local.proofNote}`}
          onConfirm={submit}
          onFinished={() => onDone(doneText)}
          onClose={() => setReviewing(false)}
        />
      )}
    </div>
  );
}

export function WalletPanel({
  onClose,
  startWith = null,
}: {
  onClose: () => void;
  /** Opens with this move form already showing. */
  startWith?: Direction | null;
}) {
  const {
    unlocked,
    disconnect,
    publicBalance,
    publicByChain,
    privateBalance,
    chain,
    moorAddress,
    newMoorAddress,
    walletName,
    walletAddress,
    walletShort,
    balanceStatus,
  } = useSession();
  // A copied receiving address counts as handed out, so the next time the panel opens it shows a fresh one.
  const handedOut = useRef(false);
  const rotate = useRef(newMoorAddress);
  useEffect(() => {
    rotate.current = newMoorAddress;
  });
  useEffect(
    () => () => {
      if (handedOut.current) rotate.current();
    },
    [],
  );
  const live = usePoolLive();
  const [copied, flashCopied] = useFlash('');
  const [moving, setMoving] = useState<Direction | null>(startWith);
  const [done, flashDone] = useFlash('');
  const finish = (message: string) => {
    setMoving(null);
    flashDone(message, 2600);
  };
  const copy = (label: string, text: string) => {
    void navigator.clipboard?.writeText(text);
    flashCopied(label);
  };

  return (
    <Drawer title="Wallet" onClose={onClose}>
      <section className="wcard">
        <div className="wcard__row">
          <span className="wcard__badge">
            {walletName === 'MetaMask' ? (
              <MetaMaskMark size={28} />
            ) : (
              <span className="wcard__initial">{walletName.slice(0, 1)}</span>
            )}
          </span>
          <span className="wcard__who">
            <b>{walletName}</b>
            <span>{chainOf(chain).name}</span>
          </span>
          <span className="wcard__state">
            <span className="pill__dot" aria-hidden="true" />
            Connected
          </span>
        </div>
        {import.meta.env.DEV && <TestAccounts />}
        <div className="wcard__addr">
          <span className="wcard__kind">Wallet</span>
          <span className="wcard__val">{walletShort}</span>
          <button type="button" className="chip" onClick={() => copy('wallet', walletAddress)}>
            {copied === 'wallet' ? 'Copied' : 'Copy'}
          </button>
        </div>
        <div className="wcard__addr">
          <span className="wcard__kind">MOOR</span>
          {unlocked ? (
            <>
              <span className="wcard__val" title={moorAddress}>
                {shortMoor(moorAddress)}
              </span>
              <span className="wcard__acts">
                <button
                  type="button"
                  className="chip"
                  aria-label="New MOOR address"
                  title="New address for the next sender"
                  onClick={newMoorAddress}
                >
                  New
                </button>
                <button
                  type="button"
                  className="chip"
                  onClick={() => {
                    handedOut.current = true;
                    copy('moor', moorAddress);
                  }}
                >
                  {copied === 'moor' ? 'Copied' : 'Copy'}
                </button>
              </span>
            </>
          ) : (
            <span className="wcard__val wcard__val--muted">
              {live ? 'Sign to show' : COMING_SOON}
            </span>
          )}
        </div>
        {unlocked && (
          <p className="wcard__note">
            Private balance of {walletShort} on {chainOf(chain).name}. A new address appears after
            each copy. They all reach the same balance.
          </p>
        )}
      </section>

      <MoveInButton open={moving !== null} onOpen={setMoving} disabled={live && !unlocked} />
      {live && !unlocked && <p className="wsec__sub">Sign to open your private balance first.</p>}
      {/* Without a pool the form still shows, so the deposit can be filled in; its button reads Coming soon. */}
      {moving && (unlocked || !live) && <MoveInForm onDone={finish} />}
      {unlocked && live && !moving && (
        <p className="wsec__sub">To take funds out, use Withdraw on the main screen.</p>
      )}
      {done && !moving && (
        <p className="moved" role="status">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
            <circle cx="12" cy="12" r="10" className="moved__ring" />
            <path d="m7.5 12.5 3 3 6-6.5" className="moved__check" />
          </svg>
          {done}
        </p>
      )}

      <section className="wsec">
        <h3>
          <Shield kind="public" size={16} />
          Public wallet
        </h3>
        <p className="wsec__sub">
          {balanceStatus === 'loading'
            ? `Reading from ${chainOf(chain).name}…`
            : balanceStatus === 'error'
              ? `Couldn't reach ${chainOf(chain).name}.${publicByChain[chain] ? ' Showing the last figures read.' : ' Try again in a moment.'}`
              : `Read live from ${chainOf(chain).name}.`}
        </p>
        {(publicByChain[chain] || balanceStatus === 'loading') && (
          <Holdings balances={publicBalance} loading={balanceStatus === 'loading'} />
        )}
      </section>

      <section className="wsec">
        <h3>
          <Shield kind="private" size={16} />
          Private balance
        </h3>
        {!live ? (
          <p className="wsec__sub">
            {COMING_SOON} on {chainOf(chain).name}.
          </p>
        ) : unlocked ? (
          <>
            <p className="wsec__sub">Not visible onchain. Decrypted here with your signature.</p>
            <LocalSync />
            <Holdings balances={privateBalance} />
          </>
        ) : (
          <p className="wsec__sub">Sign on the main screen to see it.</p>
        )}
      </section>

      <button
        type="button"
        className="act act--sm act--accent"
        onClick={() => {
          disconnect();
          onClose();
        }}
      >
        Disconnect
      </button>
    </Drawer>
  );
}

/** Scans the local pool again, e.g. to pick up a payment sent from another account. */
function LocalSync() {
  const { syncLocal, notify } = useSession();
  const [busy, setBusy] = useState(false);
  const sync = () => {
    setBusy(true);
    syncLocal()
      .then((found) =>
        notify(
          found
            ? `Found ${found} new private note${found > 1 ? 's' : ''}`
            : 'Your private balance is up to date',
        ),
      )
      .catch(() => notify("Couldn't read the local pool. Is the local chain running?", 'error'))
      .finally(() => setBusy(false));
  };
  return (
    <button type="button" className="chip" onClick={sync} disabled={busy}>
      {busy ? 'Syncing…' : 'Sync'}
    </button>
  );
}

export function HistoryPanel({ onClose }: { onClose: () => void }) {
  const { connected, unlocked, activity, chain } = useSession();
  const live = usePoolLive();
  const [open, setOpen] = useState<string | null>(null);
  // Deposits and payouts to a wallet are public onchain but belong to the private balance's story, so all show here.
  const items = activity;

  return (
    <Drawer title="History" onClose={onClose}>
      {!connected ? (
        <p className="empty">Connect your wallet to see your history.</p>
      ) : !live ? (
        <p className="empty">No activity on {chainOf(chain).name} yet.</p>
      ) : !unlocked ? (
        <p className="empty">Sign on the main screen to read your history on this device.</p>
      ) : items.length === 0 ? (
        <p className="empty">No activity on {chainOf(chain).name} yet.</p>
      ) : (
        <ol className="hist">
          {items.map((a) => (
            <li key={a.id} data-open={open === a.id}>
              <button
                type="button"
                className="hist__row"
                aria-expanded={open === a.id}
                onClick={() => setOpen(open === a.id ? null : a.id)}
              >
                <span className="hist__kind">{a.kind}</span>
                <span className="hist__main">
                  <b>{a.title}</b>
                  <span>{a.when}</span>
                </span>
                <span className="hist__side">
                  <b>{a.amount}</b>
                  <span className={`status status--${a.status.toLowerCase()}`}>{a.status}</span>
                </span>
              </button>
              {open === a.id && (
                <dl className="hist__detail">
                  <div>
                    <dt>Type</dt>
                    <dd>{a.kind}</dd>
                  </div>
                  <div>
                    <dt>Details</dt>
                    <dd>{a.title}</dd>
                  </div>
                  <div>
                    <dt>Amount</dt>
                    <dd>{a.amount}</dd>
                  </div>
                  <div>
                    <dt>Network</dt>
                    <dd>{chainOf(a.chain).name}</dd>
                  </div>
                  <div>
                    <dt>Visibility</dt>
                    <dd>
                      {a.scope === 'private' ? 'Private: not readable onchain' : 'Public onchain'}
                    </dd>
                  </div>
                  <div>
                    <dt>Status</dt>
                    <dd>{a.status}</dd>
                  </div>
                  <div>
                    <dt>When</dt>
                    <dd>{a.when}</dd>
                  </div>
                  {a.link && (
                    <div>
                      <dt>Explorer</dt>
                      <dd>
                        <a href={a.link} target="_blank" rel="noreferrer">
                          View
                        </a>
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </li>
          ))}
        </ol>
      )}
    </Drawer>
  );
}
