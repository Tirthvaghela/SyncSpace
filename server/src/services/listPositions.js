import { Counter } from '../models/index.js';

// Lists added in the app take their position from one counter per board, which only ever grows
// (listService.js, endOfBoard). Shared here so a template can keep that counter ahead of the
// lists it is about to replace (cardService.js, applyBoardTemplate).

/** The Counter document of a board's list positions. */
export const listCounterId = (boardId) => `board-lists:${boardId}`;

/**
 * Raises the board's list counter to at least `position`, never lowering it, so every list added
 * from now on is placed after it. Written outside any transaction, as the counter always is: a
 * raise that is not needed in the end only leaves a gap in the positions, never a duplicate.
 */
export async function reserveListPositions(boardId, position) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await Counter.collection.updateOne(
        { _id: listCounterId(boardId) },
        [{ $set: { seq: { $max: [{ $ifNull: ['$seq', 0] }, position] } } }],
        { upsert: true },
      );
      return;
    } catch (error) {
      // Two first-time upserts can collide on _id; the second one simply tries again.
      if (error.code !== 11000 || attempt > 1) throw error;
    }
  }
}
