import { Board, Card, Comment } from '../models/index.js';
import { htmlToText } from '../utils/htmlText.js';

// Fills the search fields (Phase 19.1, reviewed with Mimansa) on cards and comments written
// before they existed: Card.workspace and Card.descriptionText, Comment.board and
// Comment.workspace. Safe to run any number of times, while the app is running:
// - only documents still missing a field are touched, in _id order, a batch at a time;
// - a card is updated only if its version is still the one read, so an edit made meanwhile
//   (which writes the fields itself) wins, and the card is simply left for the next run;
// - documents whose board or card no longer exists are counted and left alone.
// Writes go through the collections directly: the fields are immutable once set (schema), and
// the conditions above are what keep these writes safe.
// Prints counts only, never content.

const missingCard = { $or: [{ workspace: { $exists: false } }, { descriptionText: { $exists: false } }] };
const missingComment = { $or: [{ board: { $exists: false } }, { workspace: { $exists: false } }] };

async function workspacesOf(boardIds) {
  const boards = await Board.collection.find({ _id: { $in: boardIds } }, { projection: { workspace: 1 } }).toArray();
  return new Map(boards.map((b) => [String(b._id), b.workspace]));
}

async function fillCards({ dryRun, batchSize }) {
  const counts = { scanned: 0, updated: 0, changedMeanwhile: 0, orphaned: 0 };
  let last = null;
  for (;;) {
    const batch = await Card.collection.find({ ...missingCard, ...(last && { _id: { $gt: last } }) }, { projection: { board: 1, description: 1, version: 1, workspace: 1, descriptionText: 1 } })
      .sort({ _id: 1 }).limit(batchSize).toArray();
    if (!batch.length) break;
    last = batch.at(-1)._id;
    counts.scanned += batch.length;
    const workspaces = await workspacesOf([...new Set(batch.map((c) => c.board))]);
    const ops = [];
    for (const card of batch) {
      const workspace = workspaces.get(String(card.board));
      if (!workspace) { counts.orphaned += 1; continue; }
      const set = {};
      if (card.workspace === undefined) set.workspace = workspace;
      if (card.descriptionText === undefined) set.descriptionText = htmlToText(card.description);
      ops.push({ updateOne: { filter: { _id: card._id, version: card.version ?? null, ...missingCard }, update: { $set: set } } });
    }
    if (!ops.length) continue;
    if (dryRun) { counts.updated += ops.length; continue; }
    const result = await Card.collection.bulkWrite(ops, { ordered: false });
    counts.updated += result.modifiedCount;
    counts.changedMeanwhile += ops.length - result.matchedCount;
  }
  return counts;
}

async function fillComments({ dryRun, batchSize }) {
  const counts = { scanned: 0, updated: 0, orphaned: 0 };
  let last = null;
  for (;;) {
    const batch = await Comment.collection.find({ ...missingComment, ...(last && { _id: { $gt: last } }) }, { projection: { card: 1 } })
      .sort({ _id: 1 }).limit(batchSize).toArray();
    if (!batch.length) break;
    last = batch.at(-1)._id;
    counts.scanned += batch.length;
    const cards = await Card.collection.find({ _id: { $in: [...new Set(batch.map((c) => c.card))] } }, { projection: { board: 1 } }).toArray();
    const boardOf = new Map(cards.map((c) => [String(c._id), c.board]));
    const workspaces = await workspacesOf([...new Set(cards.map((c) => c.board))]);
    const ops = [];
    for (const comment of batch) {
      const board = boardOf.get(String(comment.card));
      const workspace = board && workspaces.get(String(board));
      if (!workspace) { counts.orphaned += 1; continue; }
      ops.push({ updateOne: { filter: { _id: comment._id, ...missingComment }, update: { $set: { board, workspace } } } });
    }
    if (!ops.length) continue;
    if (dryRun) { counts.updated += ops.length; continue; }
    counts.updated += (await Comment.collection.bulkWrite(ops, { ordered: false })).modifiedCount;
  }
  return counts;
}

/** Fills the search fields; resolves with counts. `dryRun` writes nothing and counts what it would. */
export async function backfillSearchFields({ dryRun = false, batchSize = 500 } = {}) {
  return { dryRun, cards: await fillCards({ dryRun, batchSize }), comments: await fillComments({ dryRun, batchSize }) };
}
