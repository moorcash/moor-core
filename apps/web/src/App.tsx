import { MoorApiClient } from '@moor/sdk';
import { useEffect, useState } from 'react';

import { env } from './env';

type ApiState = 'checking' | 'reachable' | 'unreachable';

const API_STATE_TEXT: Record<ApiState, string> = {
  checking: 'API: checking',
  reachable: 'API: reachable',
  unreachable: 'API: unreachable',
};

export interface AppProps {
  client?: MoorApiClient;
}

const defaultClient = new MoorApiClient({ baseUrl: env.VITE_API_BASE_URL });

/** Unstyled placeholder. Product screens wait for the approved UX/UI design. */
export function App({ client = defaultClient }: AppProps) {
  const [apiState, setApiState] = useState<ApiState>('checking');

  useEffect(() => {
    const controller = new AbortController();
    client.health({ signal: controller.signal }).then(
      () => setApiState('reachable'),
      () => {
        if (!controller.signal.aborted) setApiState('unreachable');
      },
    );
    return () => controller.abort();
  }, [client]);

  return (
    <main>
      <h1>MOOR web app - UI pending design approval</h1>
      <p role="status">{API_STATE_TEXT[apiState]}</p>
    </main>
  );
}
