import { useCallback, useEffect, useRef, useState } from 'react';

import {
  CEREMONY_URL,
  downloadKey,
  fetchStatus,
  groupHash,
  joinQueue,
  leaveQueue,
  queuePosition,
  uploadKey,
} from '../lib/ceremony';
import type { CeremonyStatus } from '../lib/ceremony';

type Step =
  | { kind: 'idle' }
  | { kind: 'waiting'; ticket: string; ahead: number }
  | { kind: 'downloading'; ticket: string; share: number }
  | { kind: 'contributing'; ticket: string }
  | { kind: 'uploading'; ticket: string }
  | { kind: 'done'; index: number; hash: string }
  | { kind: 'failed'; message: string };

const POLL_MS = 4000;

/** Runs one contribution in a worker; the randomness never leaves it. */
function contributeInWorker(key: Uint8Array, name: string, text: string, phase: 1 | 2) {
  return new Promise<{ key: Uint8Array; hash: string }>((resolve, reject) => {
    const worker = new Worker(new URL('../private/ceremony.worker.ts', import.meta.url), {
      type: 'module',
    });
    worker.onmessage = (e: MessageEvent<{ key?: Uint8Array; hash?: string; error?: string }>) => {
      worker.terminate();
      if (e.data.key && e.data.hash) resolve({ key: e.data.key, hash: e.data.hash });
      else reject(new Error(e.data.error ?? 'The contribution failed'));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'The contribution failed'));
    };
    worker.postMessage({ key, name, text, phase }, [key.buffer]);
  });
}

export function CeremonyPage() {
  const [status, setStatus] = useState<CeremonyStatus | null>(null);
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('');
  const [text, setText] = useState('');
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  const [copied, setCopied] = useState(false);
  const ticketRef = useRef<string | null>(null);

  const refresh = useCallback(() => {
    if (!CEREMONY_URL) return;
    fetchStatus().then(
      (s) => {
        setStatus(s);
        setLoadError('');
      },
      () => setLoadError("Couldn't reach the ceremony coordinator. Try again in a moment."),
    );
  }, []);

  useEffect(refresh, [refresh]);

  // Leaving the page gives the place in the queue back.
  useEffect(
    () => () => {
      if (ticketRef.current) void leaveQueue(ticketRef.current);
    },
    [],
  );

  const run = useCallback(
    async (ticket: string) => {
      try {
        const latest = await fetchStatus();
        setStep({ kind: 'downloading', ticket, share: 0 });
        const key = await downloadKey(latest.latest, (share) =>
          setStep({ kind: 'downloading', ticket, share }),
        );
        setStep({ kind: 'contributing', ticket });
        const result = await contributeInWorker(
          key,
          name.trim() || 'anonymous',
          text,
          latest.phase ?? 2,
        );
        setStep({ kind: 'uploading', ticket });
        const accepted = await uploadKey(ticket, result.key);
        ticketRef.current = null;
        setStep({ kind: 'done', index: accepted.index, hash: accepted.hash });
        refresh();
      } catch (error) {
        ticketRef.current = null;
        setStep({
          kind: 'failed',
          message: error instanceof Error ? error.message : 'The contribution failed',
        });
      }
    },
    [name, text, refresh],
  );

  // While waiting, check the queue now and then; start as soon as it is this browser's turn.
  useEffect(() => {
    if (step.kind !== 'waiting') return;
    const timer = setInterval(() => {
      queuePosition(step.ticket).then(
        (ahead) => {
          if (ahead === 0) void run(step.ticket);
          else if (ahead < 0)
            setStep({ kind: 'failed', message: 'Your place in the queue expired.' });
          else setStep({ kind: 'waiting', ticket: step.ticket, ahead });
        },
        () => undefined,
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [step, run]);

  const start = async () => {
    setCopied(false);
    try {
      const { ticket, position } = await joinQueue(name.trim());
      ticketRef.current = ticket;
      if (position === 0) void run(ticket);
      else setStep({ kind: 'waiting', ticket, ahead: position });
    } catch (error) {
      setStep({
        kind: 'failed',
        message: error instanceof Error ? error.message : "Couldn't join the queue",
      });
    }
  };

  const busy = !['idle', 'done', 'failed'].includes(step.kind);

  return (
    <article className="legal ceremony">
      <header className="legal__head">
        <h1>Trusted setup ceremony</h1>
        <p className="legal__date">
          {status ? `Phase ${status.phase ?? 2} of 2` : 'Two phases'} · MOOR&apos;s proving key
        </p>
      </header>

      <div className="prose">
        <p>
          MOOR&apos;s proofs need a key made from secret random numbers. Whoever knew all of them
          could forge a proof and drain the pool. So the key is made by many people in turn: each
          one mixes in their own randomness and throws it away. The key is made in two phases, and
          as long as one person in each phase was honest, nobody can forge a proof.
        </p>
        <p>
          You can be that person. Your browser downloads the latest file (about{' '}
          {status?.phase === 1 ? '150' : '85'} MB), adds randomness that never leaves this page, and
          sends the new file back. It takes a few minutes on a computer; a phone may struggle. You
          can stay anonymous, and if you took part in phase 1, please come back for phase 2.
        </p>
      </div>

      {!CEREMONY_URL ? (
        <p className="ceremony__note" role="status">
          The ceremony hasn&apos;t opened yet. The date will be announced on MOOR&apos;s channels.
        </p>
      ) : (
        <>
          <form
            className="ceremony__form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!busy) void start();
            }}
          >
            <label className="ceremony__field">
              <span>Name or nickname (optional, shown publicly)</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={64}
                autoComplete="off"
                placeholder="anonymous"
                disabled={busy}
              />
            </label>
            <label className="ceremony__field">
              <span>Extra randomness (optional, type anything, it is never sent)</span>
              <input
                value={text}
                onChange={(e) => setText(e.target.value)}
                autoComplete="off"
                disabled={busy}
              />
            </label>
            <button type="submit" className="act act--primary" disabled={busy}>
              {busy ? 'Contributing…' : 'Contribute'}
            </button>
          </form>

          <p className="ceremony__progress" role="status" aria-live="polite">
            {step.kind === 'waiting' &&
              `You're in the queue. ${step.ahead} ${step.ahead === 1 ? 'person is' : 'people are'} ahead of you. Keep this page open.`}
            {step.kind === 'downloading' &&
              `Downloading the latest file${step.share ? ` (${Math.round(step.share * 100)}%)` : ''}…`}
            {step.kind === 'contributing' &&
              'Adding your randomness. This can take a few minutes; keep this page open.'}
            {step.kind === 'uploading' && 'Sending the new file to be checked…'}
            {step.kind === 'failed' && step.message}
          </p>

          {step.kind === 'done' && (
            <section className="ceremony__done">
              <h2>Thank you. Your contribution is #{step.index}.</h2>
              <p>
                This is your contribution hash. Post it somewhere you control (a signed message, a
                post) so anyone can check it appears in the final key.
              </p>
              <pre className="ceremony__hash">{groupHash(step.hash)}</pre>
              <button
                type="button"
                className="chip"
                onClick={() => {
                  void navigator.clipboard.writeText(step.hash).then(() => setCopied(true));
                }}
              >
                {copied ? 'Copied' : 'Copy hash'}
              </button>
            </section>
          )}

          <section className="ceremony__list">
            <h2>Contributions so far{status ? ` (${status.contributions.length})` : ''}</h2>
            {loadError && <p>{loadError}</p>}
            {status && status.contributions.length === 0 && <p>None yet. Be the first.</p>}
            {status && status.contributions.length > 0 && (
              <ol>
                {status.contributions.map((c) => (
                  <li key={c.index}>
                    <span className="ceremony__who">
                      #{c.index} {c.name}
                    </span>
                    <code>{c.hash.slice(0, 16)}…</code>
                  </li>
                ))}
              </ol>
            )}
          </section>
        </>
      )}

      <div className="prose">
        <p>
          Everything is public and checkable: the instructions, the frozen circuit and the
          transcript are at{' '}
          <a
            href="https://github.com/moorcash/moor-ceremony"
            target="_blank"
            rel="noopener noreferrer"
          >
            github.com/moorcash/moor-ceremony
          </a>
          .
        </p>
      </div>
    </article>
  );
}
