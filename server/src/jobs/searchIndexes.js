import { Card, Comment, Note } from '../models/index.js';
import { logger } from '../utils/logger.js';

// The text indexes search needs (Phase 19 and 20, approved by Mimansa), as the models declare
// them: card_search, comment_search and note_search. Production should not depend on the server
// building indexes when it starts, so src/jobs/createSearchIndexes.js lists the missing ones and,
// when asked, creates exactly those. An index that exists under the same name is left alone,
// even if its definition differs (reported, never dropped: that is the database owner's call).
export const SEARCH_INDEXES = [[Card, 'card_search'], [Comment, 'comment_search'], [Note, 'note_search']];

const declared = (model, name) => model.schema.indexes().find(([, options]) => options?.name === name);
const sameKeys = (existing, keys) => {
  // A text index is stored as { _fts: 'text', _ftsx: 1, ...prefix } with its fields in `weights`.
  const prefix = Object.entries(keys).filter(([, kind]) => kind !== 'text');
  const fields = Object.entries(keys).filter(([, kind]) => kind === 'text').map(([field]) => field).sort();
  return prefix.every(([field, order]) => existing.key[field] === order)
    && JSON.stringify(Object.keys(existing.weights ?? {}).sort()) === JSON.stringify(fields);
};

/**
 * For each search index: 'present', 'different' (same name, other fields) or 'missing'; with
 * `write`, missing ones are created and reported 'created'. Resolves with
 * `[{ collection, name, status }]`. Never drops or changes an index.
 */
export async function searchIndexPlan({ write = false } = {}) {
  const plan = [];
  for (const [model, name] of SEARCH_INDEXES) {
    const [keys, options] = declared(model, name);
    const existing = (await model.collection.indexes().catch((error) => {
      if (error?.codeName === 'NamespaceNotFound' || error?.code === 26) return [];
      throw error;
    })).find((index) => index.name === name);
    let status = 'missing';
    if (existing) status = sameKeys(existing, keys) ? 'present' : 'different';
    else if (write) {
      const started = Date.now();
      await model.collection.createIndex(keys, options);
      status = 'created';
      logger.info('search.index_created', `Created the search index ${name}`, { collection: model.collection.collectionName, index: name, durationMs: Date.now() - started });
    }
    if (status === 'different') logger.warn('search.index_different', `The search index ${name} exists with other fields; left unchanged`, { collection: model.collection.collectionName, index: name });
    plan.push({ collection: model.collection.collectionName, name, status });
  }
  return plan;
}
