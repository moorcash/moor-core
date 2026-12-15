import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import App from '../src/App';

// No network in unit tests: the price feed and RPC reads fail, as they would offline.
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('offline'))),
  );
  // jsdom has no font loading API; the boot screen waits on it.
  Object.defineProperty(document, 'fonts', {
    value: { ready: Promise.resolve() },
    configurable: true,
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('app without a deployed pool', () => {
  it('opens on Base with every private screen, each waiting on a Coming soon button', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(screen.queryByText(/Not available on this chain yet/)).toBeNull();
    for (const name of ['Swap', 'Send', 'Withdraw']) {
      fireEvent.click(screen.getByRole('tab', { name }));
      expect(screen.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('button', { name: 'Coming soon' })).toBeDisabled();
    }
    fireEvent.change(screen.getByRole('textbox', { name: 'Withdraw amount' }), {
      target: { value: '5' },
    });
    expect(screen.getByText(/MOOR fee: 0\.10% of the amount entered/)).toBeInTheDocument();
    expect(
      screen.getByText(/Relayer fee: quoted once this chain has a MOOR pool/),
    ).toBeInTheDocument();
  });

  it('never says a relayer pays the gas, or quotes a minimum, on a chain with no pool', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole('tab', { name: 'Send' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Send amount' }), {
      target: { value: '5' },
    });
    expect(screen.queryByText('Paid by the relayer')).toBeNull();
    expect(
      screen.getByText('Paid by a relayer once this chain has a MOOR pool'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Withdraw' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Withdraw amount' }), {
      target: { value: '5' },
    });
    expect(screen.queryByText('Paid by the relayer')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Swap' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Sell amount' }), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByRole('switch', { name: 'Send the output to MOOR addresses' }));
    expect(screen.queryByText(/of at least/)).toBeNull();
    expect(screen.queryByText(/Runs now/)).toBeNull();
  });

  it('stops a withdrawal to the zero address or a miscopied address before the review', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getByRole('tab', { name: 'Withdraw' }));
    const to = screen.getByRole('textbox', { name: 'To address' });
    fireEvent.change(to, { target: { value: '0x0000000000000000000000000000000000000000' } });
    expect(
      screen.getByText('That is the zero address. Funds sent there are gone.'),
    ).toBeInTheDocument();
    expect(to).toHaveAttribute('aria-invalid', 'true');
    // The checksummed form is 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266; one letter's case is flipped.
    fireEvent.change(to, { target: { value: '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266' } });
    expect(
      screen.getByText("The capital letters don't match this address's checksum. Copy it again."),
    ).toBeInTheDocument();
    fireEvent.change(to, { target: { value: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266' } });
    expect(to).toHaveAttribute('aria-invalid', 'false');
  });

  it('has no Public mode, mode switch, limit orders or Avalanche', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(screen.queryByRole('switch', { name: /mode/i })).toBeNull();
    expect(screen.queryByRole('tab', { name: 'Limit' })).toBeNull();
    expect(screen.queryByText(/Public swap/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Network:/ }));
    expect(screen.getByRole('button', { name: 'Robinhood Chain' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Avalanche/ })).toBeNull();
  });

  it('opens the Connect Wallet dialog and offers installs, without inventing a wallet', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(screen.getAllByRole('button', { name: 'Connect wallet' })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Connect Wallet' });
    expect(dialog).toHaveTextContent('MetaMask');
    expect(
      screen.getByRole('link', { name: 'Install MetaMask (opens in a new tab)' }),
    ).toHaveAttribute('rel', 'noopener noreferrer');
    expect(dialog).not.toHaveTextContent('Connected');
  });

  it('shows the one-row footer: the two legal pages, Docs and Support, nothing else', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    const footer = screen.getByRole('contentinfo');
    const links = within(footer).getAllByRole('link');
    expect(links.map((l) => l.textContent)).toEqual([
      'Privacy Policy',
      'Terms of Use',
      'Docs',
      'Support (opens in a new tab)',
    ]);
    expect(within(footer).getByRole('link', { name: 'Docs' })).toHaveAttribute('href', '/docs');
    expect(within(footer).getByRole('link', { name: /Support/ })).toHaveAttribute(
      'href',
      'https://github.com/moorcash',
    );
    expect(within(footer).getByRole('link', { name: /Support/ })).toHaveAttribute(
      'rel',
      'noopener noreferrer',
    );
    expect(footer).not.toHaveTextContent(/Risk Policy|Built by/);
  });

  it('keeps Docs out of the header', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    expect(within(screen.getByRole('banner')).queryByRole('link', { name: 'Docs' })).toBeNull();
  });
});

describe('pages inside the app', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('opens a legal page from the footer without a reload, and goes back to the swap screen', async () => {
    render(<App />);
    await act(() => Promise.resolve());
    fireEvent.click(
      within(screen.getByRole('contentinfo')).getByRole('link', { name: 'Terms of Use' }),
    );
    expect(window.location.pathname).toBe('/terms-of-use');
    expect(screen.getByRole('heading', { level: 1, name: 'Terms of Use' })).toBeInTheDocument();
    expect(screen.getByText('Last Updated: December 15, 2026')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Risk Policy/ })).toBeNull();
    expect(document.title).toBe('Terms of Use · MOOR');

    act(() => {
      window.history.back();
    });
    await screen.findByRole('tab', { name: 'Swap' });
    expect(window.location.pathname).toBe('/');
  });

  it('shows a doc with its sidebar and next link, and follows an in-text link', async () => {
    window.history.replaceState(null, '', '/docs');
    render(<App />);
    await act(() => Promise.resolve());
    expect(screen.getByRole('heading', { level: 1, name: 'Introduction' })).toBeInTheDocument();
    const sidebar = screen.getByRole('navigation', { name: 'Docs' });
    expect(within(sidebar).getByRole('link', { name: 'Introduction' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    fireEvent.click(screen.getByRole('link', { name: /Next\s*What is MOOR/ }));
    expect(window.location.pathname).toBe('/docs/what-is-moor');
    expect(screen.getByRole('heading', { level: 1, name: 'What is MOOR' })).toBeInTheDocument();
    expect(document.activeElement).toBe(document.getElementById('main'));
  });

  it('shows its own 404 for an unknown path, and has no Risk Policy page', async () => {
    window.history.replaceState(null, '', '/risk-policy');
    render(<App />);
    await act(() => Promise.resolve());
    expect(
      screen.getByRole('heading', { level: 1, name: "This page isn't here" }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the app' })).toHaveAttribute('href', '/');
  });
});
