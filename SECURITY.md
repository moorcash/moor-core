# Security policy

## Status

This repository is a Phase A preview. Its cryptography is a mock, it provides no privacy, and none of its contracts
are independently reviewed or deployed to a public network. Do not use it with real funds.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's private vulnerability reporting: open the **Security** tab
of this repository and choose **Report a vulnerability**. Do not open a public issue or pull request for a security
problem.

Include what you found, how to reproduce it, and the impact you expect. We aim to acknowledge reports within three
working days and will keep you informed while we fix the issue. We are glad to credit reporters who want to be
named.

## In scope

- Code in this repository: `apps/*`, `packages/*` and the CI configuration.
- Anything that lets a MOOR service receive or keep key material, lets a mock run in a production build, or adds a
  way to freeze, seize or pause user funds.

## Out of scope

- The known limits of Phase A: mock cryptography, mock chain data and the absence of privacy are documented, not
  vulnerabilities.
- Findings in third-party dependencies that are already public; report those upstream.
