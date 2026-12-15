// The proving worker. snarkjs runs here, off the page's thread, so the app stays responsive for the seconds a proof
// takes. Started by localPool.ts once a chain's pool is opened.
import { serveProver } from '@moor/shielded/proof-worker';

serveProver(self);
