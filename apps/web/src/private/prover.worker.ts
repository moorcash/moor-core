// Dev only: the proving worker for the local test chain. snarkjs runs here, off the page's thread, so the app stays
// responsive for the seconds a proof takes. Started by localPool.ts, which only the dev build loads.
import { serveProver } from '@moor/shielded/proof-worker';

serveProver(self);
