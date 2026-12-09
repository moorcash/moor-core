import { z } from 'zod';

import { amountSchema } from './amount';
import { assetIdSchema, assetSchema, evmAddressSchema } from './asset';
import { chainIdSchema, chainSchema } from './chain';
import { feeQuoteSchema } from './fees';
import { relayerSchema } from './relayers';
import { lifecycleStateSchema, transactionKindSchema } from './transactions';

/**
 * HTTP contract between apps/api and @moor/sdk. Both sides import these schemas, so the server validates what
 * the client is typed against. No request carries a recipient, key or other client secret: the backend never
 * needs them (ADR-0010).
 */

// ---------- Error envelope ----------

/** Codes the API emits on purpose. The envelope accepts any string so a new code never breaks an old client. */
export const API_ERROR_CODES = [
  'BAD_REQUEST',
  'VALIDATION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'REQUEST_FAILED',
  'UNAUTHENTICATED',
  'SIGN_IN_FAILED',
  'CSRF_REJECTED',
  'NOT_FOUND',
  'KEY_MATERIAL_REJECTED',
  'INVALID_CURSOR',
  'INVALID_TRANSITION',
  'TRANSITION_CONFLICT',
  'QUOTE_REQUIRED',
  'QUOTE_NOT_EXPECTED',
  'QUOTE_NOT_FOUND',
  'QUOTE_MISMATCH',
  'QUOTE_EXPIRED',
  'SAME_ASSET',
  'UNSUPPORTED_CHAIN',
  'UNSUPPORTED_ASSET',
  'UNKNOWN_RELAYER',
  'RELAYER_CHAIN_UNSUPPORTED',
  'RELAYER_FEE_UNPUBLISHED',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const apiErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
    requestId: z.string(),
    /** Field-level problems for VALIDATION_FAILED. */
    details: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
  }),
});
export type ApiErrorEnvelope = z.infer<typeof apiErrorEnvelopeSchema>;

// ---------- Shared pieces ----------

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(256).optional(),
});
export type PaginationQuery = z.input<typeof paginationQuerySchema>;

/** Every list says whether its items are generated test data, so clients can label them. */
function list<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), mock: z.boolean() });
}

function page<T extends z.ZodType>(item: T) {
  return list(item).extend({ nextCursor: z.string().nullable() });
}

/** Requests never move nothing. */
export const positiveAmountSchema = amountSchema.refine((value) => value !== '0', {
  message: 'Amount must be greater than zero',
});

export const transactionIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export const stateChangeSchema = z.strictObject({
  state: lifecycleStateSchema,
  at: z.iso.datetime(),
});
export type StateChange = z.infer<typeof stateChangeSchema>;

/** A transaction as the API stores it. Holds no recipient, note, key or proof: those stay on the client. */
export const transactionSchema = z.strictObject({
  id: transactionIdSchema,
  kind: transactionKindSchema,
  state: lifecycleStateSchema,
  chainId: chainIdSchema,
  assetId: assetIdSchema,
  amount: amountSchema,
  /** Swaps only: the asset the user receives. */
  toAssetId: assetIdSchema.nullable(),
  quoteId: z.string().min(1).max(64).nullable(),
  history: z.array(stateChangeSchema).min(1),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  /** True for Phase A records: generated test data, not a real onchain transaction. */
  mock: z.boolean(),
});
export type Transaction = z.infer<typeof transactionSchema>;

// ---------- Health ----------

export const healthResponseSchema = z.object({
  status: z.literal('ok'),
  /** True while the service runs on mock data and mock cryptography. */
  mock: z.boolean(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

export const readinessResponseSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({ storage: z.boolean() }),
});
export type ReadinessResponse = z.infer<typeof readinessResponseSchema>;

// ---------- Chains and assets ----------

export const listChainsResponseSchema = list(chainSchema);
export type ListChainsResponse = z.infer<typeof listChainsResponseSchema>;

export const listAssetsQuerySchema = z.object({ chainId: chainIdSchema.optional() });
export type ListAssetsQuery = z.infer<typeof listAssetsQuerySchema>;

export const listAssetsResponseSchema = list(assetSchema);
export type ListAssetsResponse = z.infer<typeof listAssetsResponseSchema>;

// ---------- Quotes ----------

export const sendQuoteRequestSchema = z.strictObject({
  chainId: chainIdSchema,
  assetId: assetIdSchema,
  amount: positiveAmountSchema,
  /** Optional independent relayer; null means the user submits and pays gas directly. */
  relayerId: z.string().min(1).max(64).nullable().default(null),
});
export type SendQuoteRequest = z.input<typeof sendQuoteRequestSchema>;

export const swapQuoteRequestSchema = z
  .strictObject({
    chainId: chainIdSchema,
    fromAssetId: assetIdSchema,
    toAssetId: assetIdSchema,
    amount: positiveAmountSchema,
    relayerId: z.string().min(1).max(64).nullable().default(null),
  })
  .refine((request) => request.fromAssetId !== request.toAssetId, {
    message: 'Swap needs two different assets',
    path: ['toAssetId'],
  });
export type SwapQuoteRequest = z.input<typeof swapQuoteRequestSchema>;

/** Both quote routes answer with a fee quote; a swap quote carries `toAssetId` and no output amount. */
export const quoteResponseSchema = z.object({ quote: feeQuoteSchema });
export type QuoteResponse = z.infer<typeof quoteResponseSchema>;

// ---------- Transactions ----------

export const createTransactionRequestSchema = z
  .strictObject({
    kind: transactionKindSchema.exclude(['receive']),
    chainId: chainIdSchema,
    assetId: assetIdSchema,
    amount: positiveAmountSchema,
    toAssetId: assetIdSchema.nullable().default(null),
  })
  .refine((request) => (request.kind === 'swap') === (request.toAssetId !== null), {
    message: 'toAssetId is required for swaps and not allowed otherwise',
    path: ['toAssetId'],
  });
export type CreateTransactionRequest = z.input<typeof createTransactionRequestSchema>;

export const transactionResponseSchema = z.object({ transaction: transactionSchema });
export type TransactionResponse = z.infer<typeof transactionResponseSchema>;

export const transactionParamsSchema = z.object({ id: transactionIdSchema });

export const listTransactionsQuerySchema = paginationQuerySchema.extend({
  kind: transactionKindSchema.optional(),
  state: lifecycleStateSchema.optional(),
});
export type ListTransactionsQuery = z.input<typeof listTransactionsQuerySchema>;

export const listTransactionsResponseSchema = page(transactionSchema);
export type ListTransactionsResponse = z.infer<typeof listTransactionsResponseSchema>;

export const transitionRequestSchema = z.strictObject({
  to: lifecycleStateSchema,
  /** Required when moving to "quoted": the quote the transaction now follows. */
  quoteId: z.string().min(1).max(64).optional(),
});
export type TransitionRequest = z.infer<typeof transitionRequestSchema>;

// ---------- Relayers ----------

export const listRelayersQuerySchema = z.object({ chainId: chainIdSchema.optional() });
export type ListRelayersQuery = z.infer<typeof listRelayersQuerySchema>;

export const listRelayersResponseSchema = z.object({
  items: z.array(relayerSchema),
  /** Always false: the directory lists independent operators only (ADR-0006). */
  moorOperatesRelayers: z.literal(false),
  mock: z.boolean(),
});
export type ListRelayersResponse = z.infer<typeof listRelayersResponseSchema>;

// ---------- Activity ----------

export const activityItemSchema = z.strictObject({
  id: z.string().min(1).max(128),
  transactionId: transactionIdSchema,
  kind: transactionKindSchema,
  state: lifecycleStateSchema,
  chainId: chainIdSchema,
  assetId: assetIdSchema,
  amount: amountSchema,
  occurredAt: z.iso.datetime(),
  mock: z.boolean(),
});
export type ActivityItem = z.infer<typeof activityItemSchema>;

export const listActivityQuerySchema = paginationQuerySchema;
export type ListActivityQuery = z.input<typeof listActivityQuerySchema>;

export const listActivityResponseSchema = page(activityItemSchema);
export type ListActivityResponse = z.infer<typeof listActivityResponseSchema>;

// ---------- Wallet sign-in (EIP-4361) ----------

export const authChallengeRequestSchema = z.strictObject({
  /** Any case; the server checks the EIP-55 checksum when the case is mixed. */
  address: evmAddressSchema,
  /** The numeric EIP-155 chain id the wallet is connected to. */
  chainId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export type AuthChallengeRequest = z.infer<typeof authChallengeRequestSchema>;

/** The complete EIP-4361 message, composed by the server. The wallet signs it exactly as given. */
export const authChallengeResponseSchema = z.object({
  message: z.string().min(1).max(2048),
  expiresAt: z.iso.datetime(),
});
export type AuthChallengeResponse = z.infer<typeof authChallengeResponseSchema>;

/** A personal_sign signature over the challenge message. Only the signature travels; never a key. */
export const authVerifyRequestSchema = z.strictObject({
  message: z.string().min(1).max(2048),
  signature: z.string().regex(/^0x[0-9a-fA-F]{2,4096}$/, 'Expected a 0x-prefixed hex signature'),
});
export type AuthVerifyRequest = z.infer<typeof authVerifyRequestSchema>;

export const sessionViewSchema = z.object({
  /** Lowercase wallet address the session was signed in with; null for mock sessions. */
  address: z
    .string()
    .regex(/^0x[0-9a-f]{40}$/)
    .nullable(),
  chainId: z.number().int().positive().nullable(),
  /** Absolute expiry. The session also ends after a period without requests. */
  expiresAt: z.iso.datetime().nullable(),
  mock: z.boolean(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

export const sessionResponseSchema = z.object({ session: sessionViewSchema });
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const revokeSessionsResponseSchema = z.object({
  /** How many sessions this call ended. */
  revoked: z.number().int().min(0),
});
export type RevokeSessionsResponse = z.infer<typeof revokeSessionsResponseSchema>;

// ---------- Route table ----------

interface RouteContract {
  method: 'GET' | 'POST';
  path: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  /** The route acts on one caller's data and answers 401 without a session. */
  session?: true;
}

/** Every apps/api route. Paths use Fastify's ":param" syntax. */
export const API_ROUTES = {
  health: { method: 'GET', path: '/health', response: healthResponseSchema },
  ready: { method: 'GET', path: '/ready', response: readinessResponseSchema },
  listChains: { method: 'GET', path: '/v1/chains', response: listChainsResponseSchema },
  listAssets: {
    method: 'GET',
    path: '/v1/assets',
    query: listAssetsQuerySchema,
    response: listAssetsResponseSchema,
  },
  quoteSend: {
    method: 'POST',
    path: '/v1/quotes/send',
    body: sendQuoteRequestSchema,
    response: quoteResponseSchema,
  },
  quoteSwap: {
    method: 'POST',
    path: '/v1/quotes/swap',
    body: swapQuoteRequestSchema,
    response: quoteResponseSchema,
  },
  createTransaction: {
    method: 'POST',
    path: '/v1/transactions',
    body: createTransactionRequestSchema,
    response: transactionResponseSchema,
    session: true,
  },
  listTransactions: {
    method: 'GET',
    path: '/v1/transactions',
    query: listTransactionsQuerySchema,
    response: listTransactionsResponseSchema,
    session: true,
  },
  getTransaction: {
    method: 'GET',
    path: '/v1/transactions/:id',
    params: transactionParamsSchema,
    response: transactionResponseSchema,
    session: true,
  },
  transitionTransaction: {
    method: 'POST',
    path: '/v1/transactions/:id/transitions',
    params: transactionParamsSchema,
    body: transitionRequestSchema,
    response: transactionResponseSchema,
    session: true,
  },
  listRelayers: {
    method: 'GET',
    path: '/v1/relayers',
    query: listRelayersQuerySchema,
    response: listRelayersResponseSchema,
  },
  listActivity: {
    method: 'GET',
    path: '/v1/activity',
    query: listActivityQuerySchema,
    response: listActivityResponseSchema,
    session: true,
  },
  authChallenge: {
    method: 'POST',
    path: '/v1/auth/challenge',
    body: authChallengeRequestSchema,
    response: authChallengeResponseSchema,
  },
  authVerify: {
    method: 'POST',
    path: '/v1/auth/verify',
    body: authVerifyRequestSchema,
    response: sessionResponseSchema,
  },
  getSession: {
    method: 'GET',
    path: '/v1/auth/session',
    response: sessionResponseSchema,
    session: true,
  },
  logout: {
    method: 'POST',
    path: '/v1/auth/logout',
    response: revokeSessionsResponseSchema,
    session: true,
  },
  revokeAllSessions: {
    method: 'POST',
    path: '/v1/auth/sessions/revoke-all',
    response: revokeSessionsResponseSchema,
    session: true,
  },
} as const satisfies Record<string, RouteContract>;

export type ApiRouteName = keyof typeof API_ROUTES;
