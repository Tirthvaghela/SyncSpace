import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import * as Y from 'yjs';
import { MAX_NOTE_STATE, Note } from '../../src/models/Note.js';
import { NoteSnapshot, SNAPSHOT_EVERY_MS, SNAPSHOTS_KEPT } from '../../src/models/NoteSnapshot.js';
import { NoteUpdate } from '../../src/models/NoteUpdate.js';
import {
  acceptUpdate, bytesOf, FRAGMENT, flushNotes, forgetDoc, noteText, openDoc, releaseDoc, resetNoteDocs, restoreDoc, saveDoc,
} from '../../src/services/noteDocs.js';
import { useTestDatabase } from '../setup/database.js';

// The storage of live notes (src/services/noteDocs.js) against a real MongoDB: every edit
// stored before it is acknowledged, folded into Note.state after a pause, recovered after a
// process stops, merged when two writers fold at once, snapshots kept as agreed.
useTestDatabase();
jest.setTimeout(60_000);
afterEach(() => { resetNoteDocs(); jest.restoreAllMocks(); });

const oid = () => new mongoose.Types.ObjectId();
const user = oid();
const newNote = (fields = {}) => Note.create({ workspace: oid(), board: oid(), title: 'Plan', createdBy: user, ...fields });

// An edit as an editor makes it: a paragraph with text, as TipTap writes it.
function edit(base, text, { bold = false } = {}) {
  const doc = new Y.Doc();
  if (base) Y.applyUpdate(doc, base);
  const before = Y.encodeStateVector(doc);
  doc.transact(() => {
    const p = new Y.XmlElement('paragraph');
    const t = new Y.XmlText();
    t.insert(0, text, bold ? { bold: true } : {});
    p.insert(0, [t]);
    const fragment = doc.getXmlFragment(FRAGMENT);
    fragment.insert(fragment.length, [p]);
  });
  return Y.encodeStateAsUpdate(doc, before);
}
const textOfState = (state) => { const d = new Y.Doc(); Y.applyUpdate(d, bytesOf(state)); return noteText(d); };

describe('plain text', () => {
  test('words of every block, formatting dropped, blocks separated', () => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, edit(null, 'Rollout plan'));
    Y.applyUpdate(doc, edit(Y.encodeStateAsUpdate(doc), 'canary', { bold: true }));
    const fragment = doc.getXmlFragment(FRAGMENT);
    const list = new Y.XmlElement('bulletList');
    const item = new Y.XmlElement('listItem');
    const para = new Y.XmlElement('paragraph');
    const text = new Y.XmlText();
    text.insert(0, 'first   step');
    para.insert(0, [text]); item.insert(0, [para]); list.insert(0, [item]);
    fragment.insert(fragment.length, [list]);
    expect(noteText(doc)).toBe('Rollout plan canary first step');
    expect(noteText(new Y.Doc())).toBe('');
  });
});

describe('storing and folding', () => {
  test('an edit is stored before it is acknowledged, then folded into the note and its record removed', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    const id = await acceptUpdate(entry, edit(null, 'hello'), user);
    expect(await NoteUpdate.exists({ _id: id })).toBeTruthy(); // stored when acceptUpdate resolved
    expect((await Note.findById(note._id)).version).toBe(0);
    await saveDoc(entry);
    const saved = await Note.findById(note._id);
    expect(saved).toMatchObject({ version: 1, text: 'hello' });
    expect(textOfState(saved.state)).toBe('hello');
    expect(await NoteUpdate.countDocuments({ note: note._id })).toBe(0);
  });

  test('folds by itself after a pause in editing', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    await acceptUpdate(entry, edit(null, 'later'), user);
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    await entry.saving;
    expect((await Note.findById(note._id)).text).toBe('later');
  });

  test('a process that stops before folding loses nothing it acknowledged', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    await acceptUpdate(entry, edit(null, 'one'), user);
    await acceptUpdate(entry, edit(Y.encodeStateAsUpdate(entry.doc), 'two'), user);
    resetNoteDocs(); // the process stops: nothing folded, the in-memory document is gone
    const reloaded = await openDoc(note._id);
    expect(noteText(reloaded.doc)).toBe('one two');
    await saveDoc(reloaded);
    expect((await Note.findById(note._id)).text).toBe('one two');
    expect(await NoteUpdate.countDocuments({ note: note._id })).toBe(0);
  });

  test('two writers (two server instances) folding at once: neither overwrites the other', async () => {
    const note = await newNote();
    const a = await openDoc(note._id);
    resetNoteDocs();
    const b = await openDoc(note._id); // a second process with its own copy
    await acceptUpdate(a, edit(null, 'from A'), user);
    await acceptUpdate(b, edit(null, 'from B'), user);
    await saveDoc(a);
    await saveDoc(b); // misses on version, merges A's state, writes again
    const saved = await Note.findById(note._id);
    expect(saved.version).toBe(2);
    expect(saved.text.split(' from ').length).toBe(2);
    expect(saved.text).toContain('A');
    expect(saved.text).toContain('B');
    expect(await NoteUpdate.countDocuments({ note: note._id })).toBe(0);
  });

  test('the last socket out folds and closes the note; shutdown folds every open note', async () => {
    const [n1, n2] = await Promise.all([newNote(), newNote()]);
    const e1 = await openDoc(n1._id);
    e1.sockets.add('s1');
    await acceptUpdate(e1, edit(null, 'kept'), user);
    await releaseDoc(n1._id, 's1');
    expect((await Note.findById(n1._id)).text).toBe('kept');
    const e2 = await openDoc(n2._id);
    await acceptUpdate(e2, edit(null, 'flushed'), user);
    await flushNotes();
    expect((await Note.findById(n2._id)).text).toBe('flushed');
  });

  test('a malformed or oversized edit is refused and nothing is stored', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    await expect(acceptUpdate(entry, new Uint8Array([1, 2, 3, 250, 250]), user)).rejects.toMatchObject({ status: 400 });
    await expect(acceptUpdate(entry, 'text', user)).rejects.toMatchObject({ status: 400 });
    entry.size = MAX_NOTE_STATE - 2;
    await expect(acceptUpdate(entry, edit(null, 'too much'), user)).rejects.toMatchObject({ status: 413 });
    expect(await NoteUpdate.countDocuments()).toBe(0);
  });

  test('an edit to a deleted note is refused, and folding stops', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    await acceptUpdate(entry, edit(null, 'x'), user);
    await Note.deleteOne({ _id: note._id });
    forgetDoc(note._id);
    await expect(acceptUpdate(entry, edit(null, 'y'), user)).rejects.toMatchObject({ status: 404 });
  });
});

describe('snapshots', () => {
  test('one at most every 10 minutes while edited, none when nothing changed, the latest 50 kept', async () => {
    const note = await newNote();
    let now = Date.parse('2026-12-04T09:00:00Z');
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const entry = await openDoc(note._id);
    await acceptUpdate(entry, edit(null, 'v0'), user);
    await saveDoc(entry);
    expect(await NoteSnapshot.countDocuments({ note: note._id })).toBe(1); // the first
    await acceptUpdate(entry, edit(Y.encodeStateAsUpdate(entry.doc), 'soon'), user);
    now += 60_000;
    await saveDoc(entry);
    expect(await NoteSnapshot.countDocuments({ note: note._id })).toBe(1); // within 10 minutes
    for (let i = 1; i <= SNAPSHOTS_KEPT + 3; i += 1) {
      now += SNAPSHOT_EVERY_MS;
      await acceptUpdate(entry, edit(Y.encodeStateAsUpdate(entry.doc), `v${i}`), user);
      await saveDoc(entry);
    }
    expect(await NoteSnapshot.countDocuments({ note: note._id })).toBe(SNAPSHOTS_KEPT);
    now += SNAPSHOT_EVERY_MS;
    entry.dirty = true; // folded again with the same text
    await saveDoc(entry);
    expect(await NoteSnapshot.countDocuments({ note: note._id })).toBe(SNAPSHOTS_KEPT);
  });

  test('restoring a snapshot replaces the content as one stored edit, after saving what it replaces', async () => {
    const note = await newNote();
    const entry = await openDoc(note._id);
    await acceptUpdate(entry, edit(null, 'first draft'), user);
    await saveDoc(entry);
    const [first] = await NoteSnapshot.find({ note: note._id });
    await acceptUpdate(entry, edit(Y.encodeStateAsUpdate(entry.doc), 'second thoughts'), user);
    await saveDoc(entry);
    expect(noteText(entry.doc)).toBe('first draft second thoughts');
    await restoreDoc(note._id, first, user);
    expect(noteText(entry.doc)).toBe('first draft');
    expect((await Note.findById(note._id)).text).toBe('first draft');
    const reasons = (await NoteSnapshot.find({ note: note._id }).sort({ createdAt: 1, _id: 1 })).map((s) => [s.reason, s.text]);
    expect(reasons).toEqual([['auto', 'first draft'], ['restore', 'first draft second thoughts']]);
  });
});
