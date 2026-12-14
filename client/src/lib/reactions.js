// The reactions a comment can get, in the order they are shown. The server accepts these only
// (server/src/models/constants.js REACTIONS).
export const REACTIONS = [
  { emoji: '👍', label: 'thumbs up' }, { emoji: '❤️', label: 'heart' }, { emoji: '🎉', label: 'party' },
  { emoji: '😄', label: 'smile' }, { emoji: '👀', label: 'eyes' }, { emoji: '🚀', label: 'rocket' },
];

/** `reactions` ([{ emoji, userIds }]) with `userId`'s `emoji` added or removed, in the usual order. */
export function withReaction(reactions = [], emoji, userId, on) {
  const groups = new Map(reactions.map((r) => [r.emoji, r.userIds.filter((id) => id !== userId || r.emoji !== emoji)]));
  if (on) groups.set(emoji, [...(groups.get(emoji) ?? []), userId]);
  return REACTIONS.map((r) => r.emoji).filter((e) => groups.get(e)?.length).map((e) => ({ emoji: e, userIds: groups.get(e) }));
}
