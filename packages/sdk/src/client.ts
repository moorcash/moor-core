import { API_ROUTES, apiErrorEnvelopeSchema, assertNoSecrets } from '@moor/shared';
import type {
  ApiRouteName,
  AuthChallengeRequest,
  AuthChallengeResponse,
  AuthVerifyRequest,
  CreateTransactionRequest,
  HealthResponse,
  ListActivityQuery,
  ListActivityResponse,
  ListAssetsQuery,
  ListAssetsResponse,
  ListChainsResponse,
  ListRelayersQuery,
  ListRelayersResponse,
  ListTransactionsQuery,
  ListTransactionsResponse,
  QuoteResponse,
  ReadinessResponse,
  RevokeSessionsResponse,
  SendQuoteRequest,
  SessionResponse,
  SwapQuoteRequest,
  TransactionResponse,
  TransitionRequest,
} from '@moor/shared';
import type { z } from 'zod';

/** Base class, so callers can catch every SDK failure with one check. */
export class MoorSdkError extends Error {
  override name = 'MoorSdkError';
}

/** The API answered with an error envelope (or a non-2xx status without one). */
export class MoorApiError extends MoorSdkError {
  override name = 'MoorApiError';

  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly requestId: string | null,
    readonly details: readonly { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

/**
 * The API refused the caller's identity: no session or an ended one (401), a failed sign-in (401 SIGN_IN_FAILED), or
 * a request from an origin it does not trust (403 CSRF_REJECTED). Signing in again is the usual way out.
 */
export class MoorAuthError extends MoorApiError {
  override name = 'MoorAuthError';
}

/** The request never got an HTTP answer: offline, DNS, CORS or a timeout. */
export class MoorNetworkError extends MoorSdkError {
  override name = 'MoorNetworkError';

  constructor(
    message: string,
    readonly timedOut: boolean,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** The caller aborted the request through its AbortSignal. */
export class MoorAbortError extends MoorSdkError {
  override name = 'MoorAbortError';
}

/** The request or response does not match the shared contract; one side has drifted. */
export class MoorContractError extends MoorSdkError {
  override name = 'MoorContractError';

  constructor(
    readonly direction: 'request' | 'response',
    readonly route: ApiRouteName,
    readonly issues: readonly z.core.$ZodIssue[],
  ) {
    super(`The ${direction} for ${route} does not match the API contract`);
  }
}

/** Same values as fetch's `credentials`; spelled out so the SDK also type-checks without the DOM library. */
export type Credentials = 'include' | 'same-origin' | 'omit';

export interface MoorApiClientOptions {
  baseUrl: string;
  fetch?: typeof globalThis.fetch;
  /** Per-request timeout in milliseconds. Defaults to 15 seconds; 0 disables it. */
  timeoutMs?: number;
  /**
   * Supplies the `Authorization` header value for routes that need a session. It is read per request and sent only
   * to those routes. A session identifies the caller; it never carries key material (ADR-0010).
   */
  authorization?: () => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Whether the browser sends the session cookie. Defaults to "include", so a web app on the same site as the API
   * stays signed in. The cookie is HttpOnly: the SDK never sees the token.
   */
  credentials?: Credentials;
}

/** Signs a message with the user's wallet (personal_sign). Only the signature leaves the wallet. */
export type SignMessage = (message: string) => Promise<string>;

export interface RequestOptions {
  signal?: AbortSignal;
}

interface Input {
  params?: Record<string, string>;
  query?: unknown;
  body?: unknown;
}

const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Typed client for every apps/api route. Requests are validated against the shared schemas before they leave and
 * refused if they carry key material (ADR-0010); responses are validated, so contract drift fails loudly.
 */
export class MoorApiClient {
  readonly #baseUrl: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #timeoutMs: number;
  readonly #authorization: MoorApiClientOptions['authorization'];
  readonly #credentials: Credentials;

  constructor({
    baseUrl,
    fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    authorization,
    credentials = 'include',
  }: MoorApiClientOptions) {
    this.#baseUrl = trimTrailingSlashes(baseUrl);
    this.#fetch = fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = timeoutMs;
    this.#authorization = authorization;
    this.#credentials = credentials;
  }

  health(options?: RequestOptions): Promise<HealthResponse> {
    return this.#call('health', {}, options);
  }

  /** Readiness answers 503 with a body when not ready; that body is returned rather than thrown. */
  ready(options?: RequestOptions): Promise<ReadinessResponse> {
    return this.#call('ready', {}, options, [503]);
  }

  listChains(options?: RequestOptions): Promise<ListChainsResponse> {
    return this.#call('listChains', {}, options);
  }

  listAssets(query: ListAssetsQuery = {}, options?: RequestOptions): Promise<ListAssetsResponse> {
    return this.#call('listAssets', { query }, options);
  }

  quoteSend(body: SendQuoteRequest, options?: RequestOptions): Promise<QuoteResponse> {
    return this.#call('quoteSend', { body }, options);
  }

  quoteSwap(body: SwapQuoteRequest, options?: RequestOptions): Promise<QuoteResponse> {
    return this.#call('quoteSwap', { body }, options);
  }

  /** Creates a transaction in the "draft" state. */
  createTransaction(
    body: CreateTransactionRequest,
    options?: RequestOptions,
  ): Promise<TransactionResponse> {
    return this.#call('createTransaction', { body }, options);
  }

  getTransaction(id: string, options?: RequestOptions): Promise<TransactionResponse> {
    return this.#call('getTransaction', { params: { id } }, options);
  }

  listTransactions(
    query: ListTransactionsQuery = {},
    options?: RequestOptions,
  ): Promise<ListTransactionsResponse> {
    return this.#call('listTransactions', { query }, options);
  }

  transitionTransaction(
    id: string,
    body: TransitionRequest,
    options?: RequestOptions,
  ): Promise<TransactionResponse> {
    return this.#call('transitionTransaction', { params: { id }, body }, options);
  }

  /** Independent relayers only; MOOR operates none (ADR-0006). */
  listRelayers(
    query: ListRelayersQuery = {},
    options?: RequestOptions,
  ): Promise<ListRelayersResponse> {
    return this.#call('listRelayers', { query }, options);
  }

  listActivity(
    query: ListActivityQuery = {},
    options?: RequestOptions,
  ): Promise<ListActivityResponse> {
    return this.#call('listActivity', { query }, options);
  }

  /** Asks the API for an EIP-4361 sign-in message for this address and chain. */
  requestChallenge(
    body: AuthChallengeRequest,
    options?: RequestOptions,
  ): Promise<AuthChallengeResponse> {
    return this.#call('authChallenge', { body }, options);
  }

  /** Sends the signed message. On success the API sets the session cookie and returns the session. */
  verifySignIn(body: AuthVerifyRequest, options?: RequestOptions): Promise<SessionResponse> {
    return this.#call('authVerify', { body }, options);
  }

  /**
   * Requests a challenge, has the wallet sign it exactly as issued and opens a session. The wallet only signs a
   * text message; no key ever leaves it.
   */
  async signIn(
    { address, chainId, signMessage }: AuthChallengeRequest & { signMessage: SignMessage },
    options?: RequestOptions,
  ): Promise<SessionResponse> {
    const { message } = await this.requestChallenge({ address, chainId }, options);
    let signature: string;
    try {
      signature = await signMessage(message);
    } catch (error) {
      throw new MoorSdkError('The wallet did not sign the sign-in message', { cause: error });
    }
    return this.verifySignIn({ message, signature }, options);
  }

  /** The current session. Throws MoorAuthError when there is none. */
  getSession(options?: RequestOptions): Promise<SessionResponse> {
    return this.#call('getSession', {}, options);
  }

  /** Ends the current session and clears its cookie. */
  logout(options?: RequestOptions): Promise<RevokeSessionsResponse> {
    return this.#call('logout', {}, options);
  }

  /** Ends every session of the signed-in address, on every device. */
  revokeAllSessions(options?: RequestOptions): Promise<RevokeSessionsResponse> {
    return this.#call('revokeAllSessions', {}, options);
  }

  async #call<N extends ApiRouteName>(
    name: N,
    input: Input,
    options: RequestOptions = {},
    bodyOnStatuses: readonly number[] = [],
  ): Promise<z.infer<(typeof API_ROUTES)[N]['response']>> {
    const route = API_ROUTES[name];
    const url = new URL(`${this.#baseUrl}${this.#path(name, input.params)}`);
    if ('query' in route) {
      const query = this.#validate(name, route.query, input.query ?? {});
      assertNoSecrets(query);
      for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
        if (typeof value === 'string' || typeof value === 'number') {
          url.searchParams.set(key, String(value));
        }
      }
    }
    const headers: Record<string, string> = { accept: 'application/json' };
    const init: RequestInit = { method: route.method, headers, credentials: this.#credentials };
    if ('body' in route) {
      const body = this.#validate(name, route.body, input.body);
      assertNoSecrets(body);
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if ('session' in route) {
      const authorization = await this.#sessionAuthorization();
      if (authorization) headers.authorization = authorization;
    }

    const { response, payload } = await this.#exchange(url, init, options.signal);
    if (!response.ok && !bodyOnStatuses.includes(response.status)) {
      throw toApiError(response, payload);
    }
    const parsed = route.response.safeParse(payload);
    if (!parsed.success) {
      throw new MoorContractError('response', name, parsed.error.issues);
    }
    return parsed.data as z.infer<(typeof API_ROUTES)[N]['response']>;
  }

  #path(name: ApiRouteName, params: Record<string, string> = {}): string {
    return API_ROUTES[name].path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
      const value = params[key];
      if (value === undefined || value === '') {
        throw new MoorContractError('request', name, []);
      }
      return encodeURIComponent(value);
    });
  }

  #validate(name: ApiRouteName, schema: z.ZodType, value: unknown): unknown {
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      throw new MoorContractError('request', name, parsed.error.issues);
    }
    return parsed.data;
  }

  async #sessionAuthorization(): Promise<string | null | undefined> {
    if (!this.#authorization) return undefined;
    try {
      return await this.#authorization();
    } catch (error) {
      throw new MoorSdkError('Could not get the session authorization', { cause: error });
    }
  }

  /**
   * Sends the request and reads the whole body under the same cancel and timeout signals, so a stall while reading
   * the body is reported as an abort or a network failure, not as a contract mismatch.
   */
  async #exchange(
    url: URL,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<{ response: Response; payload: unknown }> {
    const timeout = this.#timeoutMs > 0 ? AbortSignal.timeout(this.#timeoutMs) : undefined;
    const signals = [signal, timeout].filter((s): s is AbortSignal => s !== undefined);
    if (signals.length > 0) {
      init.signal = AbortSignal.any(signals);
    }
    try {
      const response = await this.#fetch(url, init);
      return { response, payload: parseJson(await response.text()) };
    } catch (error) {
      if (signal?.aborted) {
        throw new MoorAbortError('The request was cancelled', { cause: error });
      }
      if (timeout?.aborted) {
        throw new MoorNetworkError(`No answer within ${this.#timeoutMs} ms`, true, {
          cause: error,
        });
      }
      throw new MoorNetworkError('Could not reach the MOOR API', false, { cause: error });
    }
  }
}

/** A body that is not JSON is treated as absent; the response schema or the status then decides what failed. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function toApiError(response: Response, payload: unknown): MoorApiError {
  const Kind = response.status === 401 || response.status === 403 ? MoorAuthError : MoorApiError;
  const envelope = apiErrorEnvelopeSchema.safeParse(payload);
  if (envelope.success) {
    const { code, message, requestId, details = [] } = envelope.data.error;
    return new Kind(response.status, code, message, requestId, details);
  }
  return new Kind(
    response.status,
    'UNKNOWN',
    `Request failed with status ${response.status}`,
    response.headers.get('x-request-id'),
  );
}

/** Drops trailing slashes with a linear scan (a `/\/+$/` regex is quadratic on long runs of slashes). */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return value.slice(0, end);
}
