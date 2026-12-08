import { MoorApiClient } from '@moor/sdk';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { App } from '../src/App';

function clientReturning(status: number): MoorApiClient {
  return new MoorApiClient({
    baseUrl: 'http://api.test',
    fetch: () =>
      Promise.resolve(new Response(JSON.stringify({ status: 'ok', mock: true }), { status })),
  });
}

describe('placeholder app', () => {
  it('states that the UI is pending design approval', () => {
    render(<App client={clientReturning(200)} />);
    expect(
      screen.getByRole('heading', { name: 'MOOR web app - UI pending design approval' }),
    ).toBeInTheDocument();
  });

  it('reports a reachable API', async () => {
    render(<App client={clientReturning(200)} />);
    expect(await screen.findByText('API: reachable')).toBeInTheDocument();
  });

  it('reports an unreachable API', async () => {
    render(<App client={clientReturning(503)} />);
    expect(await screen.findByText('API: unreachable')).toBeInTheDocument();
  });
});
