import { z } from 'zod';

export const productGroupSchema = z.enum([
  'privateWallet',
  'privatePayments',
  'privateExchange',
  'privateTrading',
]);
export type ProductGroup = z.infer<typeof productGroupSchema>;

/** Private Trading is a later phase; the UI may show it only with an explicit "not available yet" state. */
export const PRODUCT_AVAILABILITY: Record<ProductGroup, 'preview' | 'notAvailableYet'> = {
  privateWallet: 'preview',
  privatePayments: 'preview',
  privateExchange: 'preview',
  privateTrading: 'notAvailableYet',
};

/** "send" covers the product called Private Send / Transfer. */
export const transactionKindSchema = z.enum(['deposit', 'withdraw', 'send', 'receive', 'swap']);
export type TransactionKind = z.infer<typeof transactionKindSchema>;

/**
 * Lifecycle shared by every transaction kind.
 *
 * - "refunded" means a swap's input went back to the user's own balance because the swap did not execute. It
 *   is never a refund of network gas: MOOR never pays, sponsors or refunds gas (ADR-0006).
 * - "cancelled" is the user stopping before anything was submitted.
 */
export const lifecycleStateSchema = z.enum([
  'draft',
  'quoted',
  'awaiting-signature',
  'proving',
  'submitted',
  'confirmed',
  'failed',
  'cancelled',
  'refunded',
]);
export type LifecycleState = z.infer<typeof lifecycleStateSchema>;

const TRANSITIONS = {
  draft: ['quoted', 'cancelled'],
  // A quote can be refreshed (quoted -> quoted) when it expires or the amount changes.
  quoted: ['quoted', 'awaiting-signature', 'cancelled'],
  'awaiting-signature': ['quoted', 'proving', 'cancelled'],
  proving: ['submitted', 'failed', 'cancelled'],
  submitted: ['confirmed', 'failed', 'refunded'],
  confirmed: [],
  failed: [],
  cancelled: [],
  refunded: [],
} as const satisfies Record<LifecycleState, readonly LifecycleState[]>;

/** States reachable in one step from `S`. */
export type NextState<S extends LifecycleState> = (typeof TRANSITIONS)[S][number];

export type TerminalState = {
  [S in LifecycleState]: NextState<S> extends never ? S : never;
}[LifecycleState];

export const TERMINAL_STATES: ReadonlySet<LifecycleState> = new Set(
  lifecycleStateSchema.options.filter((state) => TRANSITIONS[state].length === 0),
);

export function isTerminal(state: LifecycleState): state is TerminalState {
  return TERMINAL_STATES.has(state);
}

/**
 * Kind-specific limits on the shared lifecycle. A receive is something the user's own client observes, so it
 * starts at "submitted" and is never drafted, quoted, signed or proven by the receiver. Only swaps can be refunded.
 */
const STATES_BY_KIND: Record<TransactionKind, ReadonlySet<LifecycleState>> = {
  deposit: new Set(lifecycleStateSchema.options.filter((s) => s !== 'refunded')),
  withdraw: new Set(lifecycleStateSchema.options.filter((s) => s !== 'refunded')),
  send: new Set(lifecycleStateSchema.options.filter((s) => s !== 'refunded')),
  swap: new Set(lifecycleStateSchema.options),
  receive: new Set(['submitted', 'confirmed', 'failed']),
};

export function initialState(kind: TransactionKind): LifecycleState {
  return kind === 'receive' ? 'submitted' : 'draft';
}

export function allowedNextStates(kind: TransactionKind, from: LifecycleState): LifecycleState[] {
  const allowed = STATES_BY_KIND[kind];
  return (TRANSITIONS[from] as readonly LifecycleState[]).filter((to) => allowed.has(to));
}

export function canTransition(
  kind: TransactionKind,
  from: LifecycleState,
  to: LifecycleState,
): boolean {
  return STATES_BY_KIND[kind].has(from) && allowedNextStates(kind, from).includes(to);
}

export class InvalidTransitionError extends Error {
  readonly code = 'INVALID_TRANSITION';

  constructor(
    readonly kind: TransactionKind,
    readonly from: LifecycleState,
    readonly to: LifecycleState,
  ) {
    super(`A ${kind} transaction cannot move from "${from}" to "${to}"`);
    this.name = 'InvalidTransitionError';
  }
}

/** Typed transition: the compiler rejects targets that are never reachable from `from`. */
export function transition<S extends LifecycleState>(
  kind: TransactionKind,
  from: S,
  to: NextState<S>,
): NextState<S> {
  if (!canTransition(kind, from, to)) {
    throw new InvalidTransitionError(kind, from, to);
  }
  return to;
}

/** Runtime variant for values that arrive untyped, e.g. from an API request. */
export function assertTransition(
  kind: TransactionKind,
  from: LifecycleState,
  to: LifecycleState,
): LifecycleState {
  if (!canTransition(kind, from, to)) {
    throw new InvalidTransitionError(kind, from, to);
  }
  return to;
}
