// The ceremony contribution (ADR-0040), off the page's thread. A dedicated worker only ever hears from the page that
// started it, so there is no other origin to check; see serveCeremony.
import { serveCeremony } from './ceremonyContribution';

serveCeremony(self);
