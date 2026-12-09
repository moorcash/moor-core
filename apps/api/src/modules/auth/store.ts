/** A sign-in challenge as issued. Everything needed to rebuild the exact EIP-4361 message, and nothing more. */
export interface ChallengeRecord {
  /** EIP-4361 nonce, alphanumeric. */
  nonce: string;
  /** Lowercase address the challenge was issued for. */
  address: string;
  chainId: number;
  domain: string;
  uri: string;
  issuedAt: Date;
  expiresAt: Date;
}

/** A signed-in session. Holds the SHA-256 of the token, never the token. */
export interface SessionRecord {
  id: string;
  tokenHash: Buffer;
  subject: string;
  chainId: number;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
}

/**
 * Storage for wallet sign-in. Every time comparison uses the `now` passed in, so expiry follows the API clock.
 * Nothing here may hold a key, seed or signature (ADR-0010).
 */
export interface AuthStore {
  /**
   * Stores a challenge. There is deliberately no per-address cap: challenges need no proof, so a cap keyed on a public
   * address would let anyone lock that address out. The per-client sign-in rate limit bounds the table instead.
   */
  saveChallenge(challenge: ChallengeRecord): Promise<void>;
  /**
   * Marks a challenge used and returns it, in one atomic step, only if it exists, is unused and has not expired.
   * Of two concurrent calls for one nonce, at most one gets the challenge.
   */
  consumeChallenge(nonce: string, now: Date): Promise<ChallengeRecord | null>;
  /** Stores a new session for the subject, revoking `replacesId` (the caller's previous session) atomically. */
  createSession(session: SessionRecord, replacesId: string | null): Promise<void>;
  /** The live session with this token hash: not revoked, not past its absolute expiry and not idle too long. */
  findSession(tokenHash: Buffer, now: Date, idleTtlMs: number): Promise<SessionRecord | null>;
  touchSession(id: string, now: Date): Promise<void>;
  /** Revokes one session. Returns how many were revoked (0 or 1). */
  revokeSession(id: string, now: Date): Promise<number>;
  /** Revokes every live session of a subject. */
  revokeSubjectSessions(subject: string, now: Date): Promise<number>;
  /**
   * Deletes every challenge and session that can no longer be used: used or expired challenges, and revoked, expired
   * or idle sessions. Nothing is kept after it stops working, because an ended record protects nothing and only
   * keeps per-address sign-in times. Stores that keep wallet accounts also drop those left with no session and no
   * transaction.
   */
  prune(now: Date, idleTtlMs: number): Promise<void>;
}

interface StoredChallenge extends ChallengeRecord {
  consumedAt: Date | null;
}

interface StoredSession extends SessionRecord {
  revokedAt: Date | null;
}

/** In-memory auth store. It forgets every session on restart and is not shared between processes. */
export class InMemoryAuthStore implements AuthStore {
  readonly #challenges = new Map<string, StoredChallenge>();
  readonly #sessions = new Map<string, StoredSession>();

  saveChallenge(challenge: ChallengeRecord): Promise<void> {
    if (this.#challenges.has(challenge.nonce)) {
      return Promise.reject(new Error('Duplicate sign-in nonce'));
    }
    this.#challenges.set(challenge.nonce, { ...challenge, consumedAt: null });
    return Promise.resolve();
  }

  consumeChallenge(nonce: string, now: Date): Promise<ChallengeRecord | null> {
    const stored = this.#challenges.get(nonce);
    if (!stored || stored.consumedAt !== null || stored.expiresAt <= now) {
      return Promise.resolve(null);
    }
    stored.consumedAt = now;
    const { consumedAt: _consumedAt, ...challenge } = stored;
    return Promise.resolve(challenge);
  }

  createSession(session: SessionRecord, replacesId: string | null): Promise<void> {
    if (replacesId !== null) this.#revoke(replacesId, session.createdAt);
    this.#sessions.set(session.id, { ...session, revokedAt: null });
    return Promise.resolve();
  }

  findSession(tokenHash: Buffer, now: Date, idleTtlMs: number): Promise<SessionRecord | null> {
    for (const stored of this.#sessions.values()) {
      if (!stored.tokenHash.equals(tokenHash)) continue;
      const live =
        stored.revokedAt === null &&
        stored.expiresAt > now &&
        stored.lastSeenAt.getTime() + idleTtlMs > now.getTime();
      if (!live) return Promise.resolve(null);
      const { revokedAt: _revokedAt, ...session } = stored;
      return Promise.resolve(session);
    }
    return Promise.resolve(null);
  }

  touchSession(id: string, now: Date): Promise<void> {
    const stored = this.#sessions.get(id);
    if (stored && stored.lastSeenAt < now) stored.lastSeenAt = now;
    return Promise.resolve();
  }

  revokeSession(id: string, now: Date): Promise<number> {
    return Promise.resolve(this.#revoke(id, now) ? 1 : 0);
  }

  revokeSubjectSessions(subject: string, now: Date): Promise<number> {
    let count = 0;
    for (const stored of this.#sessions.values()) {
      if (stored.subject === subject && this.#revoke(stored.id, now)) count += 1;
    }
    return Promise.resolve(count);
  }

  prune(now: Date, idleTtlMs: number): Promise<void> {
    for (const [nonce, stored] of this.#challenges) {
      if (stored.consumedAt !== null || stored.expiresAt <= now) this.#challenges.delete(nonce);
    }
    for (const [id, stored] of this.#sessions) {
      const ended =
        stored.revokedAt !== null ||
        stored.expiresAt <= now ||
        stored.lastSeenAt.getTime() + idleTtlMs <= now.getTime();
      if (ended) this.#sessions.delete(id);
    }
    return Promise.resolve();
  }

  #revoke(id: string, now: Date): boolean {
    const stored = this.#sessions.get(id);
    if (!stored || stored.revokedAt !== null || stored.expiresAt <= now) return false;
    stored.revokedAt = now;
    return true;
  }
}
