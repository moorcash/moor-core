import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  AUTO_RELAYER,
  CHAINS,
  ZERO_BALANCES,
  chainOf,
  fmt,
  startChain,
  type Activity,
  type Balances,
  type ChainId,
} from './market';
import { shortHex } from './address';
import {
  NETWORKS,
  gasPrice,
  rpcFor,
  injected,
  readBalances,
  requestAccount,
  setProvider,
  switchWalletChain,
  walletChainId,
  walletLabel,
  type Eip1193,
} from './onchain';
import { poolChain } from './poolChains';
import { localRelayers, readRelayRouter, registryRelayers } from './registry';
import type { LocalPool } from '../private/localPool';

export type NewActivity = Omit<Activity, 'id' | 'when' | 'chain'>;
export type Toast = { id: number; text: string; tone: 'ok' | 'error' };
type ByChain = Partial<Record<ChainId, Balances>>;

export type Settings = {
  /** Allowed price slip as a fraction, e.g. 0.005 for 0.5%. */
  slippage: number;
  /** 'network' hands the transaction to a relayer; 'self' submits it from the connected wallet. */
  relay: 'network' | 'self';
  /** Which relayer submits when relay is 'network': AUTO_RELAYER for a stake-weighted random pick per transaction, or a staked relayer's address. */
  relayerId: string;
  /** Empty means the default public RPC. */
  rpc: string;
  hideBalances: boolean;
  /** Minutes of inactivity before the private balance locks again; 0 means never. */
  autoLock: 0 | 15 | 60;
  /** Shape of the saved object, for a future migration. */
  version: number;
};

const DEFAULT_SETTINGS: Settings = {
  slippage: 0.005,
  relay: 'network',
  relayerId: AUTO_RELAYER,
  rpc: '',
  hideBalances: false,
  autoLock: 15,
  version: 3,
};
const SETTINGS_KEY = 'moor.settings';

const isAddress = (v: unknown) => typeof v === 'string' && /^0x[0-9a-fA-F]{40}$/.test(v);

/** Saved settings over the defaults, so a field added later still gets its default. Storage can be blocked; then defaults apply. */
function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}') as Partial<Settings>;
    // A pinned relayer must be an address; anything else reads as never chosen.
    if (
      saved.relayerId !== undefined &&
      saved.relayerId !== AUTO_RELAYER &&
      !isAddress(saved.relayerId)
    )
      saved.relayerId = AUTO_RELAYER;
    return { ...DEFAULT_SETTINGS, ...saved, version: DEFAULT_SETTINGS.version };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

type Session = {
  /** True once a browser wallet (or the dev-only local test wallet) gave an account. */
  connected: boolean;
  walletName: string;
  /** Full connected address; empty while disconnected. */
  walletAddress: string;
  walletShort: string;
  /** Live read of the public balance on the current chain. */
  balanceStatus: 'idle' | 'loading' | 'live' | 'error';
  connectError: string;
  /** True while a wallet is being asked for an account. */
  connecting: boolean;
  /** The provider the account came from; null while disconnected. */
  walletProvider: Eip1193 | null;
  /** True when the wallet sits on a different network than the one picked in the app. */
  wrongNetwork: boolean;
  switchNetwork: () => void;
  toasts: Toast[];
  notify: (text: string, tone?: Toast['tone']) => void;
  dismissToast: (id: number) => void;
  /** Public balances per chain as last read; a chain not read yet is missing. */
  publicByChain: ByChain;
  /** Private balances per chain, only where a pool is open on this device. */
  privateByChain: ByChain;
  /** Reads live public balances on all chains. */
  loadAllChains: () => void;
  allLoading: boolean;
  /** The private balance is open: the wallet signed the MOOR message and the pool was scanned. */
  unlocked: boolean;
  /** Every balance, address and history entry below belongs to this chain's pool. */
  chain: ChainId;
  /** Loads the new network first and only then switches to it; failures keep the current network. */
  setChain: (c: ChainId) => Promise<void>;
  /** The network being loaded before the switch, if any. */
  switchingTo: ChainId | null;
  publicBalance: Balances;
  privateBalance: Balances;
  /** History of the current chain only, for this visit plus what the private pool's own history holds. */
  activity: Activity[];
  /** The receiving address currently shown; it rotates after each copy, and on request. Empty while locked. */
  moorAddress: string;
  newMoorAddress: () => void;
  settings: Settings;
  setSettings: (patch: Partial<Settings>) => void;
  /**
   * Connects the given provider (a wallet picked in the Connect Wallet list, or the dev-only local test wallet),
   * or window.ethereum when none is given. The name, when given, is the one shown for the wallet.
   */
  connect: (provider?: Eip1193, name?: string) => void;
  disconnect: () => void;
  lock: () => void;
  /** Adds a real action to History. */
  record: (entry: NewActivity, id?: string) => void;
  /** Changes a history entry later, e.g. when a real transaction confirms. */
  updateActivity: (
    id: string,
    patch: Partial<Pick<Activity, 'status' | 'link' | 'amount'>>,
  ) => void;
  /** Reads the live wallet balance on the current chain again, after a real trade. */
  refreshBalance: () => void;
  /** The engine for this chain's pool, once opened with the wallet's signature; null on a chain without a pool. */
  localPool: LocalPool | null;
  /** Asks the wallet for the key-root signature and opens the private balance; absent on a chain without a pool. */
  openLocal?: () => Promise<void>;
  /** Scans this chain's pool again and shows what it found; returns the number of new notes. */
  syncLocal: () => Promise<number>;
};

const Ctx = createContext<Session | null>(null);

const ZERO: Balances = ZERO_BALANCES;

const NO_WALLET =
  'No browser wallet found. Install one, such as MetaMask or Rabby, then try again.';

export function SessionProvider({ children }: { children: ReactNode }) {
  const [walletName, setWalletName] = useState('');
  const [account, setAccount] = useState<string | null>(null);
  const [balanceStatus, setBalanceStatus] = useState<Session['balanceStatus']>('idle');
  const [connectError, setConnectError] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [walletProvider, setWalletProvider] = useState<Eip1193 | null>(null);
  const [chain, setChain] = useState<ChainId>(startChain);
  const [switchingTo, setSwitchingTo] = useState<ChainId | null>(null);
  // Set when a switch already read this account's balances, so the reading effect does not read them twice.
  const preloaded = useRef('');
  const [publicByChain, setPublic] = useState<ByChain>({});
  const [privateByChain, setPrivate] = useState<ByChain>({});
  const [allActivity, setActivity] = useState<Activity[]>([]);
  const [settings, setAll] = useState<Settings>(loadSettings);
  const [walletChain, setWalletChain] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [allLoading, setAllLoading] = useState(false);
  const [balanceRead, setBalanceRead] = useState(0);
  // Keys and notes of one chain's pool; memory only, dropped on lock, disconnect or an account change.
  const [localPool, setLocalPool] = useState<LocalPool | null>(null);
  const [localAddress, setLocalAddress] = useState('');
  const lockNow = useCallback(() => {
    setLocalPool(null);
    setPrivate({});
  }, []);
  // A dropped pool stops its proving worker and closes its store; the keys go with it.
  useEffect(() => () => localPool?.close(), [localPool]);

  const notify = useCallback((text: string, tone: Toast['tone'] = 'ok') => {
    const id = Date.now() + Math.random();
    setToasts((list) => [...list.slice(-2), { id, text, tone }]);
    window.setTimeout(() => setToasts((list) => list.filter((t) => t.id !== id)), 5000);
  }, []);

  // Track which network the wallet itself is on, so trades are not signed on the wrong chain.
  useEffect(() => {
    const p = walletProvider;
    if (!p || !account) return;
    walletChainId(p)
      .then(setWalletChain)
      .catch(() => setWalletChain(null));
    const onChain = (...args: unknown[]) => setWalletChain(parseInt(String(args[0]), 16));
    p.on?.('chainChanged', onChain);
    return () => p.removeListener?.('chainChanged', onChain);
  }, [account, walletProvider]);

  // The wallet's public balance is read from the chain.
  useEffect(() => {
    if (!account) return;
    if (preloaded.current === `${account}:${chain}`) {
      preloaded.current = '';
      return;
    }
    let live = true;
    readBalances(chain, chainOf(chain).native, account, settings.rpc || undefined)
      .then((b) => {
        if (!live) return;
        setPublic((m) => ({ ...m, [chain]: { ...ZERO, ...b } }));
        setBalanceStatus('live');
      })
      .catch(() => {
        if (!live) return;
        setBalanceStatus('error');
        notify(`Could not read your balance on ${chainOf(chain).name}.`, 'error');
      });
    return () => {
      live = false;
    };
  }, [account, chain, settings.rpc, notify, balanceRead]);

  // The wallet can switch or drop accounts on its own; follow it.
  useEffect(() => {
    const p = walletProvider;
    if (!p?.on || !account) return;
    const onAccounts = (...args: unknown[]) => {
      const next = (args[0] as string[] | undefined)?.[0];
      lockNow();
      setPublic({});
      if (next) setAccount(next);
      else setAccount(null);
    };
    p.on('accountsChanged', onAccounts);
    return () => p.removeListener?.('accountsChanged', onAccounts);
  }, [account, walletProvider, lockNow]);

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {
      // Storage blocked: settings last for this visit only.
    }
  }, [settings]);

  const unlocked =
    !!localPool && !!account && localPool.account.toLowerCase() === account.toLowerCase();
  // Open for the chain on screen; a pool opened on another chain stays out of sight here.
  const here = unlocked && localPool.chain === chain;

  // Locks the private balance after a quiet spell, so an unattended screen stops showing it.
  useEffect(() => {
    if (!unlocked || !settings.autoLock) return;
    const ms = settings.autoLock * 60_000;
    let timer = window.setTimeout(lockNow, ms);
    const reset = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(lockNow, ms);
    };
    const events = ['pointerdown', 'keydown'] as const;
    events.forEach((e) => window.addEventListener(e, reset));
    return () => {
      window.clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, [unlocked, settings.autoLock, lockNow]);

  const updateActivity = useCallback<Session['updateActivity']>((id, patch) => {
    setActivity((list) => list.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }, []);

  const record = useCallback<Session['record']>(
    (entry, id) => {
      setActivity((list) => [
        { ...entry, chain, id: id ?? `x${Date.now()}-${list.length}`, when: 'Just now' },
        ...list,
      ]);
    },
    [chain],
  );

  const showLocal = useCallback((pool: LocalPool) => {
    setPrivate((m) => ({ ...m, [pool.chain]: { ...ZERO, ...pool.balances() } }));
    // Private sends, payments received and swaps come from the engine's history, which survives a reload with the store.
    const when = (time: number | null) =>
      time === null
        ? 'Earlier'
        : new Date(time * 1000).toLocaleString('en-US', {
            month: 'short',
            day: 'numeric',
            hour: 'numeric',
            minute: '2-digit',
          });
    const entry = (
      e: Pick<Activity, 'id' | 'kind' | 'title' | 'amount'>,
      time: number | null,
    ): Activity & { time: number } => ({
      ...e,
      chain: pool.chain,
      scope: 'private',
      when: when(time),
      status: 'Completed',
      time: time ?? 0,
    });
    const engine = [
      ...pool.sent().map((p) =>
        entry(
          {
            id: p.id,
            kind: 'Send',
            title: `To ${p.to.slice(0, 9)}…${p.to.slice(-4)}${p.viaSwap ? ' from a swap' : ''}`,
            amount: `−${fmt(p.amount)} ${p.token}`,
          },
          p.time,
        ),
      ),
      ...pool.received().map((r) =>
        entry(
          {
            id: r.id,
            kind: 'Receive',
            title: 'From a MOOR address',
            amount: `+${fmt(r.amount)} ${r.token}`,
          },
          r.time,
        ),
      ),
      // The whole output, with each address it paid listed as its own send, so the rows add up to the balance.
      ...pool.swaps().map((s) =>
        entry(
          {
            id: s.id,
            kind: 'Swap',
            title: `${fmt(s.entered)} ${s.from} → ${s.to}`,
            amount: `+${fmt(s.amountOut)} ${s.to}`,
          },
          s.time,
        ),
      ),
    ]
      .sort((a, b) => b.time - a.time)
      .map(({ time: _time, ...a }) => a);
    setActivity((list) => [
      ...engine,
      ...list.filter((a) => !(a.chain === pool.chain && /^(sent|recv|swap)-/.test(a.id))),
    ]);
  }, []);

  const value = useMemo<Session>(
    () => ({
      connected: !!account,
      walletName,
      walletAddress: account ?? '',
      walletShort: account ? shortHex(account) : '',
      balanceStatus,
      connectError,
      connecting,
      walletProvider: account ? walletProvider : null,
      wrongNetwork: !!account && walletChain !== null && walletChain !== NETWORKS[chain].chainId,
      switchNetwork: () => {
        const p = injected();
        if (!p) return;
        switchWalletChain(p, chain, chainOf(chain).name, chainOf(chain).native)
          .then(() => notify(`Wallet switched to ${chainOf(chain).name}`))
          .catch(() => notify("Your wallet didn't switch networks.", 'error'));
      },
      toasts,
      notify,
      dismissToast: (id) => setToasts((list) => list.filter((t) => t.id !== id)),
      publicByChain,
      privateByChain,
      allLoading,
      loadAllChains: () => {
        if (!account) return;
        setAllLoading(true);
        void Promise.allSettled(
          CHAINS.map((c) =>
            readBalances(c.id, c.native, account, settings.rpc || undefined).then((b) =>
              setPublic((m) => ({ ...m, [c.id]: { ...ZERO, ...b } })),
            ),
          ),
        ).then((results) => {
          setAllLoading(false);
          const failed = results.filter((r) => r.status === 'rejected').length;
          if (failed)
            notify(
              `${failed} network${failed > 1 ? 's' : ''} could not be read. Those show no figure.`,
              'error',
            );
        });
      },
      unlocked: here,
      chain,
      switchingTo,
      // The loading state starts here, in the event, rather than inside the reading effect.
      setChain: (c) => {
        if (c === chain || switchingTo) return Promise.resolve();
        setSwitchingTo(c);
        const net = chainOf(c);
        // With a wallet the new network's balances are the load; otherwise a gas read confirms its RPC answers.
        const load = account
          ? readBalances(c, net.native, account, settings.rpc || undefined).then((b) => {
              preloaded.current = `${account}:${c}`;
              setPublic((m) => ({ ...m, [c]: { ...ZERO, ...b } }));
              setBalanceStatus('live');
            })
          : gasPrice(c, settings.rpc || undefined).then(() => undefined);
        // The loading screen stays at least 3 s (team's choice), longer if the RPC is slow.
        const settle = new Promise((resolve) => window.setTimeout(resolve, 3000));
        return Promise.all([load, settle])
          .then(() => setChain(c))
          .catch(() =>
            notify(
              `Could not reach ${net.name}. You are still on ${chainOf(chain).name}.`,
              'error',
            ),
          )
          .finally(() => setSwitchingTo(null));
      },
      publicBalance: publicByChain[chain] ?? ZERO,
      privateBalance: privateByChain[chain] ?? ZERO,
      activity: allActivity.filter((a) => a.chain === chain),
      moorAddress: here ? localAddress : '',
      newMoorAddress: () => {
        if (here) setLocalAddress(localPool.freshAddress());
      },
      settings,
      setSettings: (patch) => setAll((s) => ({ ...s, ...patch })),
      connect: (provider, name) => {
        const p = provider ?? (window as unknown as { ethereum?: Eip1193 }).ethereum;
        setConnectError('');
        if (!p) {
          setConnectError(NO_WALLET);
          return;
        }
        setConnecting(true);
        requestAccount(p)
          .then((a) => {
            if (!a) return;
            // Only now does the app sign with the new wallet; a refused request keeps the one already connected.
            setProvider(provider ?? null);
            if (account && a.toLowerCase() !== account.toLowerCase()) {
              lockNow();
              setPublic({});
            }
            setBalanceStatus('loading');
            setAccount(a);
            setWalletProvider(p);
            setWalletName(name ?? walletLabel(p));
          })
          .catch(() => setConnectError("Your wallet didn't connect. Open it and try again."))
          .finally(() => setConnecting(false));
      },
      disconnect: () => {
        lockNow();
        setProvider(null);
        setWalletProvider(null);
        setWalletName('');
        setAccount(null);
        setBalanceStatus('idle');
        setPublic({});
      },
      lock: lockNow,
      record,
      updateActivity,
      refreshBalance: () => setBalanceRead((n) => n + 1),
      // Only the chain the pool was opened on; on any other nothing may plan, quote or send through it.
      localPool: here ? localPool : null,
      // The engine is loaded on demand, only on a chain with a deployed pool.
      ...(poolChain(chain)
        ? {
            openLocal: async () => {
              const p = injected();
              const target = poolChain(chain);
              if (!target || !p || !account) throw new Error('Connect a wallet first.');
              const [{ openLocalPool }, rpcUrl, relayRouter] = await Promise.all([
                import('../private/localPool'),
                rpcFor(chain, settings.rpc || undefined),
                // Unreadable means no check this session, never a refused relayer.
                readRelayRouter(chain).catch(() => null),
              ]);
              const relayers = chain === 'local' ? localRelayers : registryRelayers;
              const pool = await openLocalPool(target, p, account, relayers, rpcUrl, relayRouter);
              setLocalPool(pool);
              setLocalAddress(pool.freshAddress());
              showLocal(pool);
            },
          }
        : {}),
      syncLocal: async () => {
        if (!here) return 0;
        const found = await localPool.sync();
        showLocal(localPool);
        return found;
      },
    }),
    [
      switchingTo,
      account,
      walletChain,
      toasts,
      notify,
      allLoading,
      balanceStatus,
      connectError,
      connecting,
      walletProvider,
      walletName,
      here,
      chain,
      publicByChain,
      privateByChain,
      allActivity,
      settings,
      record,
      updateActivity,
      lockNow,
      localPool,
      localAddress,
      showLocal,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- the hook belongs with its provider
export function useSession() {
  const s = useContext(Ctx);
  if (!s) throw new Error('useSession must be used inside SessionProvider');
  return s;
}

/** Balance text that respects the "hide balances" setting. */
// eslint-disable-next-line react-refresh/only-export-components -- reads the same context as useSession
export function useMask() {
  const { settings } = useSession();
  return (text: string) => (settings.hideBalances ? '••••' : text);
}
