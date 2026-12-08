import { z } from 'zod';

import { chainIdSchema } from './chain';

/**
 * An entry in the directory of independent relayers. MOOR operates no relayer and earns nothing from relaying
 * (ADR-0006); a listing is not an endorsement. Using a relayer is optional and its service fee goes to the relayer.
 */
export const relayerSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  name: z.string().min(1).max(64),
  url: z.url({ protocol: /^https$/ }),
  chainIds: z.array(chainIdSchema).min(1),
  /** The relayer's own published fee, in basis points of the amount, if it publishes one. */
  serviceFeeBps: z.number().int().min(0).max(10_000).nullable(),
  operatedByMoor: z.literal(false),
  /** True for generated directory entries that point at no real service. */
  mock: z.boolean(),
});
export type Relayer = z.infer<typeof relayerSchema>;
