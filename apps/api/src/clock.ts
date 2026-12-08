import { randomUUID } from 'node:crypto';

/** Time and id source, injectable so tests can control expiry and ids. */
export interface Clock {
  now(): Date;
  newId(): string;
}

export const systemClock: Clock = {
  now: () => new Date(),
  newId: () => randomUUID(),
};
