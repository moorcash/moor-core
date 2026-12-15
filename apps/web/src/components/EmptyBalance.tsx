import { Shield } from './Shield';

/** A new user's first step: nothing can be sent or swapped privately until something has been moved in. */
export function EmptyBalance({ onMoveIn }: { onMoveIn: () => void }) {
  return (
    <aside className="empty-bal" aria-labelledby="empty-bal-title">
      <div className="empty-bal__text">
        <h2 id="empty-bal-title">
          <Shield kind="private" size={18} />
          Your private balance is empty
        </h2>
        <p>
          Move tokens in from your wallet, then send or swap them from here. Moving in is public:
          anyone can see your wallet, the token and the amount.
        </p>
      </div>
      <button type="button" className="act act--sm act--primary" onClick={onMoveIn}>
        Move to private
      </button>
    </aside>
  );
}
