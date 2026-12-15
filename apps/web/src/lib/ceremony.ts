/**
 * The trusted-setup ceremony's coordinator (ADR-0040): queue, key download and upload. The coordinator is public; it
 * never sees the contributor's randomness, which stays in the browser worker. Unset URL means the ceremony is not open.
 */
export const CEREMONY_URL = (import.meta.env.VITE_MOOR_CEREMONY_URL ?? '').replace(/\/+$/, '');

export type Contribution = { index: number; name: string; hash: string; at: string };
export type CeremonyStatus = {
  /** 1: Powers of Tau (pot_NNNN.ptau); 2: the circuit's keys. An older coordinator reports none, meaning 2. */
  phase?: 1 | 2;
  circuit: string;
  latest: string;
  contributions: Contribution[];
  waiting: number;
};

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${CEREMONY_URL}${path}`, init);
  const body = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `The coordinator answered ${res.status}`);
  return body;
}

export const fetchStatus = () => call<CeremonyStatus>('/api/status');

export const joinQueue = (name: string) =>
  call<{ ticket: string; position: number }>('/api/queue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });

export const queuePosition = (ticket: string) =>
  call<{ position: number }>(`/api/queue/${ticket}`).then((r) => r.position);

export const leaveQueue = (ticket: string) =>
  call<{ left: boolean }>(`/api/queue/${ticket}`, { method: 'DELETE' }).catch(() => undefined);

/** Downloads a key, reporting the share received so far (0 to 1) when the size is known. */
export async function downloadKey(
  file: string,
  onProgress: (share: number) => void,
): Promise<Uint8Array> {
  const res = await fetch(`${CEREMONY_URL}/api/keys/${file}`);
  if (!res.ok || !res.body) throw new Error("Couldn't download the latest key");
  const total = Number(res.headers.get('content-length') ?? 0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (total) onProgress(received / total);
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export const uploadKey = (ticket: string, key: Uint8Array) =>
  call<{ index: number; hash: string }>(`/api/contribute/${ticket}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: new Blob([key.slice()]),
  });

/** A 128-hex-digit hash in four groups, as snarkjs prints it, for reading and comparing by eye. */
export const groupHash = (hash: string) => hash.match(/.{1,32}/g)?.join(' ') ?? hash;
