import { useEffect, useState } from 'react';
import { useSession, type Settings } from '../lib/session';
import {
  AUTO_RELAYER,
  NETWORK_CHOICES,
  chainOf,
  fmt,
  relayerBand,
  relayerChoices,
  relayerOf,
} from '../lib/market';
import { NETWORKS, rpcChainId } from '../lib/onchain';
import { MOOR_REGISTRY, refreshRegistry, useRegistry } from '../lib/registry';
import { Drawer } from './Panels';
import { Shield } from './Shield';
import { useTheme, type ThemePref } from '../theme';

const AUTO_LOCK: { value: Settings['autoLock']; label: string }[] = [
  { value: 15, label: '15 min' },
  { value: 60, label: '1 hour' },
  { value: 0, label: 'Never' },
];

const networkNameOf = (chainId: number) =>
  NETWORK_CHOICES.find((c) => NETWORKS[c.id].chainId === chainId)?.name;

const THEMES: { value: ThemePref; label: string }[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'Match system' },
];

export function SettingsPanel({ onClose }: { onClose: () => void }) {
  const { settings, setSettings, unlocked, lock, chain } = useSession();
  const [theme, setTheme] = useTheme();
  const registry = useRegistry();
  useEffect(() => {
    void refreshRegistry();
  }, []);
  const native = chainOf(chain).native;
  // Relayers are paid in the chain's native coin, so only those quoting it are listed; the saved one falls back to the cheapest.
  const choices = relayerChoices(chain, native);
  const relayer = relayerOf(chain, settings.relayerId, native);
  const auto = settings.relayerId === AUTO_RELAYER;
  const band = relayerBand(chain, native);
  const low = band[0]?.fee;
  const high = band.at(-1)?.fee;
  const bandFees =
    low === undefined
      ? ''
      : `${fmt(low, 6)}${high !== undefined && high > low ? `–${fmt(high, 6)}` : ''} ${native}`;
  const source =
    chain === 'local'
      ? 'Relayers registered on the local test chain.'
      : 'Relayers staked in the MOOR registry on Robinhood Chain.';
  const none =
    chain !== 'local' && !MOOR_REGISTRY
      ? 'The relayer registry is not deployed yet, so no relayer can send for you.'
      : registry.relayers.length || chain === 'local'
        ? `No relayer takes ${native} on ${chainOf(chain).name} yet.`
        : registry.status === 'failed'
          ? "Couldn't read the relayer registry."
          : 'No staked relayers yet.';
  const [rpc, setRpc] = useState(settings.rpc);
  const rpcValid = !rpc.trim() || /^https:\/\/[^\s/$.?#].[^\s]*$/i.test(rpc.trim());
  const [rpcCheck, setRpcCheck] = useState<{ checking: boolean; error: string }>({
    checking: false,
    error: '',
  });
  const [rpcServes, setRpcServes] = useState('');

  useEffect(() => {
    if (!settings.rpc) return;
    let live = true;
    rpcChainId(settings.rpc)
      .then((id) => live && setRpcServes(networkNameOf(id) ?? ''))
      .catch(() => live && setRpcServes(''));
    return () => {
      live = false;
    };
  }, [settings.rpc]);

  // An RPC is kept only if it answers and serves one of MOOR's chains; it is then used for that chain alone.
  const saveRpc = () => {
    const url = rpc.trim();
    if (!url) {
      setRpcCheck({ checking: false, error: '' });
      setSettings({ rpc: '' });
      return;
    }
    setRpcCheck({ checking: true, error: '' });
    rpcChainId(url)
      .then((id) => {
        if (!networkNameOf(id)) {
          setRpcCheck({
            checking: false,
            error: `That RPC serves chain ${id}, which MOOR doesn't use.`,
          });
          return;
        }
        setRpcCheck({ checking: false, error: '' });
        setSettings({ rpc: url });
      })
      .catch(() =>
        setRpcCheck({ checking: false, error: "Couldn't reach that RPC. Nothing was saved." }),
      );
  };

  return (
    <Drawer title="Settings" onClose={onClose}>
      <section className="set">
        <h3>Who sends private transactions</h3>
        <div className="set__options" role="radiogroup" aria-label="Who sends private transactions">
          <label className="opt">
            <input
              type="radio"
              name="relay"
              checked={settings.relay === 'network'}
              onChange={() => setSettings({ relay: 'network' })}
            />
            <span className="opt__body">
              <b>
                <Shield kind="private" size={14} />A relayer (recommended)
              </b>
              <span>
                It submits for you for a fixed fee, shown in each review. When a relayer sends, your
                wallet doesn't show up as the sender.
              </span>
            </span>
          </label>
          {settings.relay === 'network' && (
            <div className="relayers">
              {relayer ? (
                <>
                  <label className="relayers__label" htmlFor="relayer-pick">
                    Relayer
                  </label>
                  <select
                    id="relayer-pick"
                    name="relayer"
                    className="field field--select"
                    value={auto ? AUTO_RELAYER : relayer.id}
                    onChange={(e) => setSettings({ relayerId: e.target.value })}
                  >
                    <option value={AUTO_RELAYER}>Choose automatically</option>
                    {choices.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.address} · {r.host} · {fmt(r.fee, 6)} {native}
                      </option>
                    ))}
                  </select>
                  <dl className="costs">
                    <div>
                      <dt>Fee per transaction</dt>
                      <dd>{auto ? bandFees : `${fmt(relayer.fee, 6)} ${native}`}</dd>
                    </div>
                  </dl>
                  {auto && (
                    <p className="set__sub">
                      Picks a staked relayer at random for each transaction, among those within 20%
                      of the lowest fee. More stake means more likely. If it fails and the next one
                      costs more, you're asked first.
                    </p>
                  )}
                  <p className="set__sub">
                    Each relayer sets a fixed fee per transaction, paid from your private {native},
                    so the fee never shows which token you move. {source}
                  </p>
                </>
              ) : (
                <p className="set__sub">{none} Your wallet will send it.</p>
              )}
            </div>
          )}
          <label className="opt">
            <input
              type="radio"
              name="relay"
              checked={settings.relay === 'self'}
              onChange={() => setSettings({ relay: 'self' })}
            />
            <span className="opt__body">
              <b>
                <Shield kind="public" size={14} />
                My own wallet
              </b>
              <span>
                For when no relayer is available. Your wallet becomes the sender, so every private
                action is linked to you.
              </span>
            </span>
          </label>
        </div>
      </section>

      <section className="set">
        <h3>RPC endpoint</h3>
        <p className="set__sub">
          The RPC operator sees your IP address and the addresses you look up. Your own node or a
          private RPC shows them less.
        </p>
        <div className="set__row">
          <input
            className="field"
            name="rpc-url"
            type="url"
            inputMode="url"
            placeholder="Default public RPC…"
            spellCheck={false}
            autoComplete="off"
            aria-label="Custom RPC URL"
            value={rpc}
            aria-invalid={!rpcValid}
            onChange={(e) => setRpc(e.target.value)}
          />
          <button
            type="button"
            className="chip chip--solid"
            disabled={!rpcValid || rpcCheck.checking || rpc.trim() === settings.rpc}
            onClick={saveRpc}
          >
            {rpcCheck.checking ? 'Checking…' : 'Save'}
          </button>
        </div>
        {!rpcValid && <p className="set__err">Use a full https:// address.</p>}
        {rpcValid && rpcCheck.error && (
          <p className="set__err" role="alert">
            {rpcCheck.error}
          </p>
        )}
        {rpcValid && !rpcCheck.error && settings.rpc && (
          <p className="set__sub">
            Using {settings.rpc}
            {rpcServes ? ` for ${rpcServes}. Other networks use their public RPC.` : '.'}{' '}
            <button
              type="button"
              className="linkbtn"
              onClick={() => {
                setRpc('');
                setRpcCheck({ checking: false, error: '' });
                setSettings({ rpc: '' });
              }}
            >
              Use the default
            </button>
          </p>
        )}
      </section>

      <section className="set">
        <h3>Screen privacy</h3>
        <label className="toggle">
          <input
            type="checkbox"
            role="switch"
            checked={settings.hideBalances}
            onChange={(e) => setSettings({ hideBalances: e.target.checked })}
          />
          <span className="toggle__track" aria-hidden="true" />
          <span>Hide balances</span>
        </label>
        <p className="set__sub">Lock the private balance when idle for</p>
        <div className="set__chips" role="group" aria-label="Auto-lock">
          {AUTO_LOCK.map((a) => (
            <button
              key={a.label}
              type="button"
              className="chip"
              aria-pressed={settings.autoLock === a.value}
              onClick={() => setSettings({ autoLock: a.value })}
            >
              {a.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="act act--sm act--quiet"
          disabled={!unlocked}
          onClick={() => {
            lock();
            onClose();
          }}
        >
          {unlocked ? 'Lock private balance now' : 'Private balance is locked'}
        </button>
      </section>

      <section className="set">
        <h3 id="theme-label">Theme</h3>
        <div className="seg" role="radiogroup" aria-labelledby="theme-label">
          {THEMES.map((t) => (
            <label key={t.value} className="seg__opt">
              <input
                type="radio"
                name="theme"
                className="sr-only"
                value={t.value}
                checked={theme === t.value}
                onChange={() => setTheme(t.value)}
              />
              <ThemeIcon kind={t.value} />
              {t.label}
            </label>
          ))}
        </div>
        <p className="set__sub">Settings are saved on this device only.</p>
      </section>
    </Drawer>
  );
}

function ThemeIcon({ kind }: { kind: ThemePref }) {
  return (
    <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
      {kind === 'light' ? (
        <>
          <circle cx="8" cy="8" r="3" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path
            d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.06 1.06M11.54 11.54l1.06 1.06M3.4 12.6l1.06-1.06M11.54 4.46l1.06-1.06"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      ) : kind === 'dark' ? (
        <path
          d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <circle cx="8" cy="8" r="5.75" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 2.25a5.75 5.75 0 0 1 0 11.5Z" fill="currentColor" />
        </>
      )}
    </svg>
  );
}
