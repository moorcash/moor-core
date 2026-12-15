import { chainOf } from '../lib/market';
import { useSession } from '../lib/session';
import { ChainMark } from './Logos';

/** The wallet signs on its own network; if that differs from the app's, trades would land on the wrong chain. */
export function NetworkBanner() {
  const { wrongNetwork, switchNetwork, chain } = useSession();
  if (!wrongNetwork) return null;
  return (
    <div className="netbar" role="alert">
      <ChainMark id={chain} size={22} />
      <p>Your wallet is on another network. Switch to {chainOf(chain).name} to trade here.</p>
      <button type="button" className="chip chip--solid" onClick={switchNetwork}>
        Switch network
      </button>
    </div>
  );
}
