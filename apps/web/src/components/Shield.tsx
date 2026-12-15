/** One mark for privacy across the app: a closed shield for private, a struck-through shield for public. */
export function Shield({ kind, size = 16 }: { kind: 'private' | 'public'; size?: number }) {
  return (
    <svg
      className={`shield shield--${kind}`}
      viewBox="0 0 20 20"
      width={size}
      height={size}
      aria-hidden="true"
    >
      <path
        d="M10 2.2 3.8 4.6v4.6c0 4 2.6 7.1 6.2 8.6 3.6-1.5 6.2-4.6 6.2-8.6V4.6z"
        fill={kind === 'private' ? 'currentColor' : 'none'}
        fillOpacity={kind === 'private' ? 0.16 : 0}
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
      {kind === 'private' ? (
        <path
          d="m7.2 9.9 2 2 3.8-4"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M3.4 3.4 16.6 16.6"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}
