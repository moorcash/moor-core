import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type {
  AuthChallengeRequest,
  AuthChallengeResponse,
  AuthVerifyRequest,
  SessionView,
} from '@moor/shared';
import { getAddress, isAddress, verifyMessage } from 'viem';
import type { Hex } from 'viem';
import {
  createSiweMessage,
  generateSiweNonce,
  parseSiweMessage,
  validateSiweMessage,
} from 'viem/siwe';

import type { Session } from '../../auth';
import type { Clock } from '../../clock';
import { AppError, badRequest } from '../../errors';
import type { AuthStore, ChallengeRecord } from './store';

export interface AuthSettings {
  /** EIP-4361 domain and URI of the web app. Both are fixed by configuration, never taken from the request. */
  domain: string;
  uri: string;
  /** EIP-155 chain ids a wallet may sign in on. */
  chainIds: readonly number[];
  challengeTtlMs: number;
  sessionTtlMs: number;
  sessionIdleTtlMs: number;
}

/** Shown in the wallet. It must say plainly that signing moves nothing. */
export const SIWE_STATEMENT =
  'Sign in to MOOR. This only proves you control this address. It does not approve any transaction or move any funds.';

/**
 * last_seen_at is written at most this often, to keep a write off most requests. A short idle timeout lowers it (see
 * touchIntervalMs), so an active session is never judged idle between two writes.
 */
const TOUCH_INTERVAL_MS = 60_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const NONCE_PATTERN = /^[A-Za-z0-9]{32,128}$/;
/** A 65-byte ECDSA signature. Anything else would be a smart-contract wallet signature (ERC-1271 or ERC-6492). */
const EOA_SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

export const WALLET_SUBJECT_PREFIX = 'evm:';

export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Every sign-in failure looks the same to the caller; the reason goes to the log only. */
function signInFailed(): AppError {
  return new AppError(
    401,
    'SIGN_IN_FAILED',
    'Sign-in failed. Request a new challenge and sign it again.',
  );
}

export interface IssuedSession {
  /** The raw session token, for the cookie only. It is never stored or logged. */
  token: string;
  view: SessionView;
}

/**
 * Wallet sign-in with EIP-4361 (Sign-In with Ethereum). The server composes the whole message, stores the nonce with
 * the address, chain, domain and URI it was issued for, and accepts a signature only over that exact message, once,
 * before it expires. Only externally owned accounts are verified: checking a smart-contract wallet (ERC-1271) needs
 * an RPC call, which this service does not make, so those signatures fail closed.
 */
export class AuthService {
  constructor(
    private readonly store: AuthStore,
    private readonly settings: AuthSettings,
    private readonly clock: Clock,
  ) {}

  async challenge({ address, chainId }: AuthChallengeRequest): Promise<AuthChallengeResponse> {
    if (!isAddress(address, { strict: true })) {
      throw badRequest('VALIDATION_FAILED', 'The address checksum is not valid.');
    }
    if (!this.settings.chainIds.includes(chainId)) {
      throw badRequest('UNSUPPORTED_CHAIN', 'Sign-in is not available on this chain.');
    }
    const issuedAt = this.clock.now();
    const challenge: ChallengeRecord = {
      nonce: generateSiweNonce(),
      address: address.toLowerCase(),
      chainId,
      domain: this.settings.domain,
      uri: this.settings.uri,
      issuedAt,
      expiresAt: new Date(issuedAt.getTime() + this.settings.challengeTtlMs),
    };
    await this.store.saveChallenge(challenge);
    return { message: siweMessage(challenge), expiresAt: challenge.expiresAt.toISOString() };
  }

  /**
   * Checks a signed challenge and opens a session. The nonce is used up before the signature is checked, so a
   * failed attempt burns it too: each challenge gets exactly one try. `replacesSessionId` is the caller's current
   * session, revoked so that signing in always rotates the token.
   */
  async verify(
    { message, signature }: AuthVerifyRequest,
    replacesSessionId: string | null,
    logFailure: (reason: string) => void,
  ): Promise<IssuedSession> {
    const fail = (reason: string): never => {
      logFailure(reason);
      throw signInFailed();
    };
    const now = this.clock.now();

    let nonce: string | undefined;
    try {
      nonce = parseSiweMessage(message).nonce;
    } catch {
      nonce = undefined;
    }
    if (nonce === undefined || !NONCE_PATTERN.test(nonce)) return fail('malformed message');

    const challenge = await this.store.consumeChallenge(nonce, now);
    if (!challenge) return fail('unknown, used or expired challenge');

    // The exact text the server issued: any changed field (address, chain, domain, URI, times, statement) fails.
    if (message !== siweMessage(challenge)) return fail('message differs from the challenge');
    if (challenge.domain !== this.settings.domain || challenge.uri !== this.settings.uri) {
      return fail('domain or URI no longer configured');
    }
    if (!this.settings.chainIds.includes(challenge.chainId)) return fail('chain no longer allowed');

    const address = getAddress(challenge.address);
    const parsed = parseSiweMessage(message);
    if (
      !validateSiweMessage({
        message: parsed,
        address,
        domain: this.settings.domain,
        nonce,
        time: now,
      })
    ) {
      return fail('message expired or not yet valid');
    }
    if (!EOA_SIGNATURE.test(signature)) return fail('not an EOA signature');
    const valid = await verifyMessage({ address, message, signature: signature as Hex }).catch(
      () => false,
    );
    if (!valid) return fail('signature does not match the address');

    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(now.getTime() + this.settings.sessionTtlMs);
    await this.store.createSession(
      {
        id: randomUUID(),
        tokenHash: hashToken(token),
        subject: `${WALLET_SUBJECT_PREFIX}${challenge.address}`,
        chainId: challenge.chainId,
        createdAt: now,
        lastSeenAt: now,
        expiresAt,
      },
      replacesSessionId,
    );
    return {
      token,
      view: {
        address: challenge.address,
        chainId: challenge.chainId,
        expiresAt: expiresAt.toISOString(),
        mock: false,
      },
    };
  }

  /** The session a cookie token belongs to, or null when it is unknown, revoked, expired or idle too long. */
  async authenticate(token: string): Promise<Session | null> {
    if (!TOKEN_PATTERN.test(token)) return null;
    const now = this.clock.now();
    const record = await this.store.findSession(
      hashToken(token),
      now,
      this.settings.sessionIdleTtlMs,
    );
    if (!record) return null;
    if (now.getTime() - record.lastSeenAt.getTime() >= this.#touchIntervalMs) {
      await this.store.touchSession(record.id, now);
    }
    return {
      subject: record.subject,
      mock: false,
      wallet: {
        sessionId: record.id,
        address: record.subject.slice(WALLET_SUBJECT_PREFIX.length),
        chainId: record.chainId,
        expiresAt: record.expiresAt.toISOString(),
      },
    };
  }

  /** Ends the caller's current session. Mock sessions have nothing stored, so there is nothing to revoke. */
  logout(session: Session): Promise<number> {
    if (!session.wallet) return Promise.resolve(0);
    return this.store.revokeSession(session.wallet.sessionId, this.clock.now());
  }

  /** Ends every session of the caller, on every device. */
  revokeAll(session: Session): Promise<number> {
    return this.store.revokeSubjectSessions(session.subject, this.clock.now());
  }

  /** Deletes challenges and sessions that can no longer be used. */
  prune(): Promise<void> {
    return this.store.prune(this.clock.now(), this.settings.sessionIdleTtlMs);
  }

  // A request skips the write only within a quarter of the idle timeout of the last one, so skipped writes shorten
  // the idle timeout an active caller sees by at most a quarter.
  get #touchIntervalMs(): number {
    return Math.min(TOUCH_INTERVAL_MS, this.settings.sessionIdleTtlMs / 4);
  }
}

export function sessionView(session: Session): SessionView {
  return session.wallet
    ? {
        address: session.wallet.address,
        chainId: session.wallet.chainId,
        expiresAt: session.wallet.expiresAt,
        mock: session.mock,
      }
    : { address: null, chainId: null, expiresAt: null, mock: session.mock };
}

function siweMessage(challenge: ChallengeRecord): string {
  return createSiweMessage({
    domain: challenge.domain,
    address: getAddress(challenge.address),
    statement: SIWE_STATEMENT,
    uri: challenge.uri,
    version: '1',
    chainId: challenge.chainId,
    nonce: challenge.nonce,
    issuedAt: challenge.issuedAt,
    expirationTime: challenge.expiresAt,
  });
}
