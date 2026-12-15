# MOOR app

The web app: the private balance, Private Swap, Send and Withdraw, the docs and the legal pages. It is a static site;
every key and proof stays in the browser.

```sh
pnpm --filter @moor/web dev        # dev server; `pnpm dev:chain` in this folder adds a local chain with a real pool
pnpm --filter @moor/web test       # unit tests
pnpm --filter @moor/web build      # production build into dist/
pnpm test:e2e                      # Playwright, from the repository root
```

## Deploying

The app is hosted on Cloudflare Pages (`wrangler.jsonc`). Build-time settings come from `VITE_MOOR_*` variables,
listed with what each one does in [`.env.example`](.env.example). They are public: Vite writes them into the
JavaScript it serves, so only contract addresses and URLs go there.

1. Set the variables in the Pages project (or in `.env.production.local` for a local build) and build:
   `pnpm --filter @moor/web build`.
2. Deploy `dist/` from this folder with your own Cloudflare login: `npx wrangler pages deploy`.

Robinhood Chain stays "Coming soon" until `VITE_MOOR_POOL_ROBINHOOD`, `VITE_MOOR_POOL_ROBINHOOD_BLOCK` and
`VITE_MOOR_PROVING_URL` are all set. The proving key is about 85 MB, over the Pages limit of 25 MiB per file, so
`VITE_MOOR_PROVING_URL` points at an R2 bucket on a public custom domain that serves `joinsplit.wasm` and the
ceremony's final key as `joinsplit.zkey`, with a CORS rule allowing GET from the app's origin.

`public/_headers` carries the Content-Security-Policy. It allows `'wasm-unsafe-eval'` and `blob:` workers because
snarkjs compiles WebAssembly and starts its proving threads from `blob:` URLs; without them no proof can be made.
