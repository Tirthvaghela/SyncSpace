import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { backfillSearchFields } from '../../src/jobs/backfillSearchFields.js';
import { Board, Card, Comment, Workspace } from '../../src/models/index.js';
import { htmlToText, MAX_SEARCH_TEXT } from '../../src/utils/htmlText.js';
import { readCursor, signCursor } from '../../src/utils/searchCursor.js';
import { highlights, queryWords, SNIPPET_LENGTH, snippetOf } from '../../src/utils/searchSnippet.js';
import { readSearch } from '../../src/validators/search.js';
import { useTestDatabase } from '../setup/database.js';

// The parts of search with no HTTP: plain text from HTML, snippets, cursors, the query reader,
// and the backfill of the search fields on old data.
useTestDatabase();
afterEach(() => { jest.restoreAllMocks(); });
const oid = () => new mongoose.Types.ObjectId();

describe('htmlToText', () => {
  test.each([
    ['<p>Hello <strong>world</strong></p>', 'Hello world'],
    ['<p>One</p><p>Two</p>', 'One Two'],
    ['line<br>break<br/>again', 'line break again'],
    ['<ul><li>a</li><li>b</li></ul>', 'a b'],
    ['<a href="https://example.com/secret">visible</a>', 'visible'],
    ['<img src="x" alt="alt text">caption', 'caption'],
    ['&amp; &lt;tag&gt; &quot;q&quot; &#39;s&#39; &nbsp;x &#x41;&#66; &unknown;', '& <tag> "q" \'s\' x AB &unknown;'],
    ['<script>alert(1)</script><style>p{}</style>text<!-- note -->', 'text'],
    ['', ''],
  ])('%p -> %p', (html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  test('keeps the first 10,000 characters and never splits a character', () => {
    expect(htmlToText(`<p>${'a'.repeat(20_000)}</p>`)).toHaveLength(MAX_SEARCH_TEXT);
    const text = htmlToText(`${'a'.repeat(MAX_SEARCH_TEXT - 1)}😀`);
    expect(text).toHaveLength(MAX_SEARCH_TEXT - 1);
    expect(htmlToText(null)).toBe('');
  });
});

describe('snippets', () => {
  test('whole words starting with a query word, case-insensitive, with escaped input', () => {
    const words = queryWords('Refresh TOKEN refresh');
    expect(words).toEqual(['refresh', 'token']);
    expect(highlights('Refreshing tokens: refresh, not prerefresh.', words)).toEqual([[0, 10], [11, 17], [19, 26]]);
    // Regex characters in the query are matched literally, never as a pattern.
    expect(highlights('a+b (c) aab', queryWords('a+b (c'))).toEqual([[0, 3], [4, 6]]);
    expect(highlights('price 5.5 here', queryWords('5.5'))).toEqual([[6, 9]]);
  });

  test('160 characters around the first match, cut at words, with … and offsets into the snippet', () => {
    const text = `${'lorem ipsum '.repeat(30)}the websocket drops here ${'dolor sit '.repeat(30)}`;
    const { snippet, highlights: marks } = snippetOf(text, ['websocket']);
    expect(snippet.length).toBeLessThanOrEqual(SNIPPET_LENGTH + 2);
    expect(snippet.startsWith('…') && snippet.endsWith('…')).toBe(true);
    expect(marks).toHaveLength(1);
    expect(snippet.slice(...marks[0])).toBe('websocket');
    expect(snippetOf('short text', ['nothing'])).toEqual({ snippet: 'short text', highlights: [] });
    expect(snippetOf('', ['x'])).toEqual({ snippet: '', highlights: [] });
  });
});

describe('cursors', () => {
  const secret = 'cursor-test-secret-that-is-at-least-32-chars';
  const binding = ['user', 'workspace', 'query', 'cards', '10'];
  const payload = { t: 'cards', s: 1.5, i: 'a'.repeat(24), n: 10 };

  test('read back with the same binding before expiry; refused otherwise', () => {
    const now = Date.now();
    const cursor = signCursor({ secret, binding, payload, now });
    expect(readCursor({ secret, binding, cursor, now })).toMatchObject(payload);
    expect(readCursor({ secret, binding: ['other', ...binding.slice(1)], cursor, now })).toBeNull();
    expect(readCursor({ secret: `${secret}x`, binding, cursor, now })).toBeNull();
    expect(readCursor({ secret, binding, cursor, now: now + 15 * 60 * 1000 + 1000 })).toBeNull();
    const [body, mac] = cursor.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), n: 1 })).toString('base64url');
    expect(readCursor({ secret, binding, cursor: `${forged}.${mac}`, now })).toBeNull();
    for (const bad of ['', 'a', 'a.b.c', `${body}.`, '.x', null, 42]) expect(readCursor({ secret, binding, cursor: bad, now })).toBeNull();
  });

  test('a well-signed payload of the wrong shape is refused', () => {
    const now = Date.now();
    for (const wrong of [{ ...payload, i: 'zz' }, { ...payload, n: 0 }, { ...payload, s: 'x' }]) {
      expect(readCursor({ secret, binding, cursor: signCursor({ secret, binding, payload: wrong, now }), now })).toBeNull();
    }
  });
});

describe('readSearch', () => {
  test('normalises the query and reads the defaults', () => {
    expect(readSearch({ q: '  Refresh   "token"  -family ' })).toEqual({ q: 'Refresh token family', displayId: null, type: 'all', limit: 10, cursor: null });
    expect(readSearch({ q: 'ｗｅｂｓｏｃｋｅｔ', type: 'comments', limit: '20' })).toMatchObject({ q: 'websocket', type: 'comments', limit: 20 });
    expect(readSearch({ q: 'tnd-0142' })).toMatchObject({ q: 'tnd 0142', displayId: null });
    expect(readSearch({ q: ' tnd-142 ' })).toMatchObject({ q: null, displayId: 'TND-142' });
    expect(readSearch({ q: "don't stop" }).q).toBe("don't stop");
  });
});

describe('backfillSearchFields', () => {
  async function oldData() {
    const workspace = await Workspace.create({ name: 'W', slug: 'w', badge: 'W', owner: oid() });
    const board = await Board.create({ workspace: workspace._id, name: 'B' });
    const now = new Date();
    // Written as before Phase 19: no search fields.
    const cards = Array.from({ length: 7 }, (_, i) => ({
      _id: oid(), displayId: `TND-${900 + i}`, board: board._id, list: oid(), position: i, title: `Old ${i}`,
      description: `<p>Old <b>text</b> ${i}</p>`, version: 1, createdAt: now, updatedAt: now,
    }));
    const orphan = { _id: oid(), displayId: 'TND-999', board: oid(), list: oid(), position: 9, title: 'Orphan', description: '', version: 1 };
    await Card.collection.insertMany([...cards, orphan]);
    const comments = cards.slice(0, 3).map((card, i) => ({ _id: oid(), clientId: `c_old_${i}`, card: card._id, author: oid(), text: 'old comment', createdAt: now, updatedAt: now }));
    await Comment.collection.insertMany(comments);
    return { workspace, board, cards, comments };
  }

  test('dry run writes nothing; a run fills every field; a second run changes nothing', async () => {
    const { workspace, board, cards } = await oldData();
    const dry = await backfillSearchFields({ dryRun: true, batchSize: 3 });
    expect(dry).toEqual({ dryRun: true, cards: { scanned: 8, updated: 7, changedMeanwhile: 0, orphaned: 1 }, comments: { scanned: 3, updated: 3, orphaned: 0 } });
    expect(await Card.collection.countDocuments({ workspace: { $exists: true } })).toBe(0);

    const run = await backfillSearchFields({ batchSize: 3 });
    expect(run).toEqual({ dryRun: false, cards: { scanned: 8, updated: 7, changedMeanwhile: 0, orphaned: 1 }, comments: { scanned: 3, updated: 3, orphaned: 0 } });
    const card = await Card.collection.findOne({ _id: cards[0]._id });
    expect(card).toMatchObject({ workspace: workspace._id, descriptionText: 'Old text 0' });
    expect(await Comment.collection.countDocuments({ board: board._id, workspace: workspace._id })).toBe(3);

    expect(await backfillSearchFields({ batchSize: 3 })).toEqual({
      dryRun: false, cards: { scanned: 1, updated: 0, changedMeanwhile: 0, orphaned: 1 }, comments: { scanned: 0, updated: 0, orphaned: 0 },
    });
  });

  test('a card edited while the backfill runs keeps the edit; the next run fills it', async () => {
    const { cards } = await oldData();
    const bulk = Card.collection.bulkWrite.bind(Card.collection);
    jest.spyOn(Card.collection, 'bulkWrite').mockImplementationOnce(async (ops, options) => {
      // Someone saves a new description between the backfill's read and its write.
      await Card.collection.updateOne({ _id: cards[0]._id }, { $set: { description: '<p>New</p>', descriptionText: 'New', updatedAt: new Date() }, $inc: { version: 1 } });
      return bulk(ops, options);
    });
    const run = await backfillSearchFields({ batchSize: 10 });
    expect(run.cards).toMatchObject({ updated: 6, changedMeanwhile: 1 });
    expect(await Card.collection.findOne({ _id: cards[0]._id })).toMatchObject({ descriptionText: 'New' });
    expect((await Card.collection.findOne({ _id: cards[0]._id })).workspace).toBeUndefined();
    jest.restoreAllMocks();
    expect((await backfillSearchFields({ batchSize: 10 })).cards).toMatchObject({ updated: 1 });
    expect(await Card.collection.findOne({ _id: cards[0]._id })).toMatchObject({ descriptionText: 'New', workspace: expect.anything() });
  });
});
