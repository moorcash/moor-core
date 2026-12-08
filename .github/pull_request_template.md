## What changes

<!-- One or two sentences. Link the ADR or spec section this follows, if any. -->

## How it was checked

- [ ] `pnpm check` passes (format, lint, typecheck, test, build)
- [ ] `pnpm contracts:test` passes, if contracts changed
- [ ] `pnpm test:e2e` passes, if apps/web changed

## Rules this change keeps

- [ ] No privacy property is claimed that the code does not implement and test
- [ ] New mock code is labelled `MOCK_NOT_PRIVATE` and refuses to run in a production build
- [ ] No freeze, seize, pause, withdraw-only switch or other intervention power
- [ ] The backend never receives, stores or requests private keys, viewing keys or detection-capable secrets
- [ ] Network gas, relayer service fee and MOOR protocol fee stay separate charges
- [ ] No secrets, real keys or real endpoints with credentials are committed
- [ ] No production UI is added before the UX/UI design is approved
