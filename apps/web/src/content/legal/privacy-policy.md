# Privacy Policy

Last Updated: December 16, 2026

## Introduction

This Privacy Policy explains what happens to information about you when you use the MOOR app (the "Interface"), including the documentation, Privacy Policy and Terms of Use pages inside it (together, the "Services"). "MOOR", "we", "us" and "our" mean the MOOR contributors, the people who write and publish the MOOR software. MOOR is not a company and has no legal entity.

The MOOR smart contracts that run on public blockchains (the "Protocol") are not part of the Services. Once deployed, nobody runs them, us included, so this policy does not cover them. It does explain what the Protocol makes public, because that matters to your privacy.

MOOR is not live yet. No MOOR contract is deployed on a main network. This policy describes the Interface as it is built today, and we will update it before anything changes.

## Summary

- We run no server that receives your data. The Interface runs in your browser and keeps what it needs on your device.
- We have no accounts, no sign-up, no email list, no analytics, no advertising and no cookies.
- Your browser talks directly to services we do not run: blockchain nodes, a price feed, independent relayers and the web host that serves the files. Each of them can see your IP address.
- Anything you do on a blockchain is public and permanent. MOOR hides some links between transactions, not all of them.
- Because we hold no personal data, there is nothing for us to sell, share, hand over or delete.

## 1.0 What Information We Collect

### 1.1 Information You Provide

The Services have no forms, no sign-up and no contact address that sends information to us. If you open an issue or a discussion on GitHub at https://github.com/moorcash, what you write is public on GitHub and handled under GitHub's own terms and privacy statement. Do not post wallet addresses, transaction details or anything else you want to keep private there.

### 1.2 Information Collected Automatically

We collect nothing automatically. The Interface does not send your wallet address, balances, keys or transaction history to any server run by MOOR, because no such server exists.

The Interface does keep some information in your own browser so it works after a reload. It stays on your device and never reaches us:

| What | Where | Why |
|---|---|---|
| Your settings: price protection, who sends private transactions, a pinned relayer, a custom RPC address, hidden balances, the auto-lock time | `localStorage` | So your choices survive a reload |
| Light or dark theme, and whether you have seen the intro | `localStorage` | Display only |
| Tokens you added by address, and tokens found in the pool: each one's address, symbol, name and decimals | `localStorage` | So those tokens stay in your lists after a reload |
| Your private balance cache: the notes you own, the parts of the pool's record the Interface has read, what you have sent and swapped | IndexedDB, encrypted | So the Interface does not have to read the whole chain again each time |

The private balance cache is encrypted with a key derived from your viewing keys. Someone who copies the database file without your keys sees only ciphertext.

The web host that serves the Interface can see your IP address and which files your browser asked for, like any web server. We have not chosen a host yet. We will name it here, with a link to its privacy policy, before the Interface is published.

### 1.3 Information Seen by Third-Party Services

The Interface contacts other parties to do its job. None of them is run by MOOR, and each follows its own privacy practices. The Interface sends no cookies with these requests and tells your browser not to pass on the page address.

- **Blockchain nodes (RPC providers).** To show balances, read the private pool, look up a token you add by address and get swap quotes, the Interface calls a public node for the chain you picked. Swap quotes come from Uniswap's quoter contracts read through that node, so the node sees which pair and amount you are pricing; no Uniswap or other price service is asked. You can replace the default node with any `https://` node in Settings. The node sees your IP address and every request. When the Interface reads your public wallet balance, the request contains your wallet address. When you send a private transaction, the Interface checks it with the node first and then asks whether it landed, so the node can link your IP address to that transaction even when a relayer sends it.
- **Your wallet.** Your browser wallet (MetaMask, Rabby, Coinbase Wallet or another extension) is separate software with its own policy. When you deposit, or send a private transaction yourself, your wallet sends it through whatever node it is set up to use.
- **The price feed.** About every 30 seconds the Interface asks DefiLlama (`coins.llama.fi`) for token prices in USD. The request names only the tokens MOOR lists, never your address and never a token you added. DefiLlama sees your IP address.
- **Relayers.** Relayers are independent operators who send private transactions to the chain for you. The Interface asks each listed relayer for its fee list, a request that is the same for every visitor. When you use a relayer, it receives your finished proof and the transaction data, and it sees your IP address. It never receives your keys.
- **Block explorers.** If you open a transaction link, your browser goes to that chain's explorer. We do not open these for you.

We use no analytics service, no advertising pixel, no session recording and no chat or support widget. Fonts and icons are bundled with the Interface and served with it, so no font or icon service is contacted.

### 1.4 Blockchain Data

Blockchains are public records that anyone can read, forever. Neither MOOR nor anyone else can change or delete them. When you use the Protocol, everyone can see:

- **Deposits:** your wallet address, the token and the amount.
- **Withdrawals:** the receiving address, the token, the amount and the MOOR fee.
- **Private Swaps:** the token pair and the amounts in and out.
- **Every pool transaction:** that it used the MOOR pool, when it happened, and the relayer's address and fee.
- **Self-sent transactions:** if you send a private transaction from your own wallet instead of through a relayer, your wallet address as the sender.
- **Governance:** tokens you lock, your votes, and the text of any proposal or vote comment you write, each with your wallet address.

These stay hidden inside the pool: who sent to whom, the amount of a Private Send, and which deposit a withdrawal came from. How well they stay hidden depends on how many people use the pool and how you use it. The [How privacy works](/docs/how-privacy-works) page explains this in detail.

## 2.0 How We Use Your Information

### 2.1 Running the Interface

Everything the Interface needs, it handles in your browser: your settings, your encrypted balance cache and your keys while unlocked. We do not receive or use any of it.

### 2.2 Your Keys

When you unlock your private balance, your wallet asks you to sign a message called "MOOR account key" (in the wallet it reads "MOOR account key v1"). It is not a transaction and costs nothing. The Interface turns that signature into the keys that can see and spend your private balance on that chain. Each chain has its own message and its own keys.

Those keys exist only in the page's memory. They are never written to storage and never sent anywhere. They are dropped when you lock the Interface, close the tab, or when auto-lock runs, which is after 15 minutes by default.

### 2.3 Security

The Interface encrypts your local balance cache and keeps your keys out of storage. We do not monitor how you use the Services, and we have no logs of our own to review.

### 2.4 Analytics and Improvements

We use no analytics. We learn what to improve from public GitHub issues and from people who choose to tell us.

### 2.5 Communications

We do not send emails, newsletters or notifications, and we have no list to send them to. Announcements are posted publicly at https://github.com/moorcash.

### 2.6 Legal Requests

We hold no personal data, so we have none to hand over in response to a legal request. We also cannot freeze, move or reveal funds in the Protocol, because the contracts give nobody that power. Changing the contracts takes a vote of MOOR token holders and a 7-day wait, which a legal request to us cannot shortcut.

Nobody from MOOR will ever ask you for your wallet's recovery phrase, your private keys or your "MOOR account key" signature. Anyone who asks is trying to steal from you.

### 2.7 Legal Bases for Processing (EEA, UK and Switzerland)

We do not process your personal data on our servers. The items stored in your browser are kept on your own device, only because the Interface cannot work without them, and you can delete them at any time. Where a third party such as an RPC node, relayer, price feed or web host processes your data, it does so as a separate controller under its own policy.

## 3.0 How We Share Your Information

### 3.1 Service Providers

We have no service providers that receive your data. The parties your browser contacts are listed in section 1.3. They are not our processors, and we do not pass them anything about you.

### 3.2 Blockchain Networks

When you deposit, send, swap or withdraw, the transaction is broadcast to a public blockchain and recorded there permanently. What becomes public is listed in section 1.4. Once a transaction is broadcast, nobody can recall it.

### 3.3 Legal Requirements

We have no user data to disclose. If we are asked for information, the honest answer is that we do not have it.

### 3.4 With Your Consent

We do not share information with anyone, with or without consent, because we do not receive any.

### 3.5 Aggregated Data

We do not build aggregated or anonymised statistics about users. Anyone can study the public blockchain, and we cannot stop that.

### 3.6 No Sale of Personal Information

We do not sell personal information. We have none to sell.

## 4.0 Cookies and Browser Storage

### 4.1 Tracking Technologies

The Services use no tracking technologies: no tracking cookies, pixels, web beacons, fingerprinting or session recording.

### 4.2 Browser Storage We Use

The Interface sets no cookies. The Interface uses `localStorage` and IndexedDB only for the items in the table in section 1.2. That data stays on your device and is never sent to us.

### 4.3 Clearing Browser Storage

You can delete everything the Interface stores by clearing the MOOR app's site data in your browser settings. Your private balance is not lost when you do this. It lives on the blockchain, and the Interface rebuilds the cache the next time you unlock with the same wallet.

## 5.0 Data Retention

### 5.1 Retention Periods

- **Keys:** in memory only, until you lock, close the tab or auto-lock runs.
- **Settings and the encrypted balance cache:** on your device until you clear them.
- **Web host logs:** kept by the host under its own policy. We will state the period here once a host is chosen.
- **Third-party services:** kept by each service under its own policy.
- **Blockchain data:** permanent. Nobody can delete it.

## 6.0 International Data Transfers

We do not transfer your data anywhere, because we do not receive it. The RPC nodes, relayers, price feed and web host your browser contacts may be in any country, and their own policies apply.

## 7.0 Data Security

### 7.1 Security Measures

What the Interface does:

- Keeps your keys in memory only, never in storage.
- Encrypts your local balance cache with a key derived from your viewing keys.
- Locks itself after 15 minutes by default, which you can change in Settings.
- Builds every proof in your browser, so your keys never leave your device.
- Bundles its fonts and icons and sets no cookies.

What you need to do:

- Keep your wallet, its recovery phrase and your device secure.
- Only sign the "MOOR account key" message in the MOOR Interface. Anyone with that signature can see and spend your private balance on that chain.
- Lock the Interface or close the tab when you are done, especially on a shared computer.
- Use your own RPC node or a VPN if you do not want public nodes to see your IP address.

No software is perfectly secure. The [Security](/docs/security) page explains how MOOR is built and what it depends on.

## 8.0 Your Privacy Rights

### 8.1 General Rights

Depending on where you live, you may have the right to access, correct, delete or move personal data held about you. We hold none, so there is nothing for us to give you, correct or delete. The data in your browser is under your control: clear the MOOR app's site data to remove it. For data held by an RPC node, relayer, the price feed, your wallet or the web host, contact that party.

If you think we hold something about you, open an issue at https://github.com/moorcash and we will look into it.

### 8.2 California Residents

We do not sell or share personal information as the California Consumer Privacy Act defines those terms, and we do not collect the categories of personal information the Act covers. You will not be treated differently for asking about your rights.

### 8.3 EEA, UK and Swiss Residents

The rights in section 8.1 apply. Because we do not process your personal data on any system we run, we are not able to act on a request beyond confirming that we hold nothing. You may also contact your local data protection authority.

### 8.4 Residents of Other U.S. States

Residents of states with their own privacy laws have rights similar to those in section 8.1. Our answer is the same: we hold no personal data about you. If you disagree with how we answered a request, reply on the same GitHub issue and we will review it again.

## 9.0 Marketing Communications

We send no marketing of any kind, so there is nothing to opt out of.

## 10.0 Third-Party Links and Services

The Services link to and rely on services we do not run, such as block explorers, RPC nodes, the price feed, relayers, Uniswap and your wallet. This policy does not cover them. Read their policies before you use them.

## 11.0 Children's Privacy

The Services are not meant for anyone under 18. We collect no data, so we hold none about children either.

## 12.0 Changes to This Privacy Policy

If the Interface starts handling data differently, we will update this page and the "Last Updated" date before that version is published. Changes are also visible in the public history of the MOOR repositories.

## 13.0 Do Not Track Signals

The Services do not track you, so a Do Not Track signal changes nothing about how they behave.

## 14.0 Contact Us

MOOR has no email address and no mailing address. To ask about this policy, open an issue or reach the contributors at https://github.com/moorcash. Report security problems privately through the repository's Security tab, not in a public issue.

## 15.0 Additional Information

### 15.1 Pseudonymous Addresses

Wallet addresses and MOOR addresses do not carry your name, but they are not anonymous. Anyone who links an address to you, for example through an exchange account, can follow its public activity on the chain. The Interface makes a fresh MOOR address whenever you ask, so you can give a different one to each person who pays you.

### 15.2 Automated Decision-Making

We make no automated decisions about you. When the Interface picks a relayer, it draws one at random from those near the cheapest fee, weighted by stake. Nothing about you goes into that draw. Chain operators and relayers make their own decisions about which transactions to send. On Robinhood Chain, for example, the chain operator screens transactions and can block or delay them. That is outside our control.

Questions about this policy go to https://github.com/moorcash.
