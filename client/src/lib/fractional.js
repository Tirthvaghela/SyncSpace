export const MIN_GAP = 1e-6;
export const byPosition = (a, b) => a.position - b.position || (a.id < b.id ? -1 : 1);

// Position between two neighbours; either may be missing at the ends of a list.
export function between(prev, next) {
  const low = prev ?? 0;
  return (low + (next ?? low + 2)) / 2;
}

// Position that puts a card before `beforeId`, or last when it is null.
export function positionFor(cards, beforeId, movingId) {
  const others = cards.filter((card) => card.id !== movingId).sort(byPosition);
  const found = beforeId ? others.findIndex((card) => card.id === beforeId) : -1;
  const index = found === -1 ? others.length : found;
  return between(others[index - 1]?.position, others[index]?.position);
}

export const needsRebalance = (sorted) =>
  sorted.some((card, i) => i > 0 && card.position - sorted[i - 1].position < MIN_GAP);
