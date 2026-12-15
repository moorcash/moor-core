import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Inline } from '../src/content/Markdown';

describe('inline markdown', () => {
  it('renders code, bold, in-app links and outside links', () => {
    const { container } = render(
      <p>
        <Inline text="Use `**raw**`, **bold**, the [Fees](/docs/fees) page or https://github.com/moorcash." />
      </p>,
    );
    expect(container.querySelector('code')).toHaveTextContent('**raw**');
    expect(container.querySelector('strong')).toHaveTextContent('bold');
    expect(screen.getByRole('link', { name: 'Fees' })).toHaveAttribute('href', '/docs/fees');
    expect(screen.getByRole('link', { name: 'Fees' })).not.toHaveAttribute('target');
    const out = screen.getByRole('link', { name: 'github.com/moorcash' });
    expect(out).toHaveAttribute('target', '_blank');
    expect(out).toHaveAttribute('rel', 'noopener noreferrer');
    expect(container.textContent?.endsWith('github.com/moorcash.')).toBe(true);
  });
});
