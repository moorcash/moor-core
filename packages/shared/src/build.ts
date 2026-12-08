import { z } from 'zod';

/** "preview" builds may run mocks; "production" builds must not. Apps pass the target they were built for. */
export const buildTargetSchema = z.enum(['preview', 'production']);
export type BuildTarget = z.infer<typeof buildTargetSchema>;

export class MockNotAllowedError extends Error {
  constructor(component: string) {
    super(`${component} is MOCK_NOT_PRIVATE and refuses to run in a production build`);
    this.name = 'MockNotAllowedError';
  }
}

export interface MockPolicy {
  target: BuildTarget;
  /**
   * Lets a production build run mocks anyway, for example a staging deployment of a production bundle. It must be
   * set on purpose (MOOR_ALLOW_MOCKS=true); it never makes a mock private.
   */
  allowMocksInProduction?: boolean;
}

/** Every mock entry point calls this, so a mock can never ship disguised as the real thing. */
export function assertMockAllowed(policy: BuildTarget | MockPolicy, component: string): void {
  const { target, allowMocksInProduction = false } =
    typeof policy === 'string' ? { target: policy } : policy;
  if (target !== 'preview' && !allowMocksInProduction) {
    throw new MockNotAllowedError(component);
  }
}
