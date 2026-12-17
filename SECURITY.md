# Security policy

## Status

MOOR has had no independent security review. The contracts, the `JoinSplit(32, 24)` circuit and the wallet library
are real code, and the circuit's proving and verifying keys come from the completed public trusted setup in
[moor-ceremony](https://github.com/moorcash/moor-ceremony). No MOOR pool, registry or governance contract is deployed
on a main network yet. The `apps/api` backend still serves mock data. Treat everything here as experimental and use
it at your own risk.

What MOOR protects, what stays public and what you have to trust are described in
[moor-docs](https://github.com/moorcash/moor-docs/blob/main/security.md).

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: open the **Security** tab
of this repository and choose **Report a vulnerability**. Do not open a public issue or pull request for a security
problem.

Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge reports within three
working days and will keep you informed while we fix the issue. We are glad to credit reporters who want to be
named.

## In scope

- Code in this repository: `apps/*`, `packages/*` and the CI configuration.
- Anything that breaks a note's privacy or ownership: spending a note without its key, spending it twice, linking a
  spend to its deposit through the contracts or the circuit, or reading another user's notes.
- Anything that lets the contracts pay out more than a vault holds, or lets anyone other than the `Governance`
  contract upgrade a proxy or a vault beacon.
- Anything that lets a MOOR service receive or keep key material, lets a mock run in a production build, or adds a
  way to freeze, seize or pause user funds.

## Out of scope

- What is public by design: deposit and withdrawal amounts and addresses, swap pairs and amounts, timing, and the
  relayer and its fee. See the security page in moor-docs for the full list.
- The trust assumption of the trusted setup: the keys are sound if at least one contributor in each phase destroyed
  their randomness.
- Mock data served by `apps/api`.
- Findings in third-party dependencies that are already public; report those upstream.
