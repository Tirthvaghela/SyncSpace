import {
  createNote, deleteNote, getNote, listNotes, noteHistory, renameNote, restoreNote,
} from '../services/noteService.js';
import { readNewNote, readNoteChange, readNoteEdit, readNoteList } from '../validators/note.js';

const ok = (res, data) => res.json({ success: true, message: 'OK', data });
const send = (res, { status, body }) => res.status(status).json({ success: true, message: 'OK', data: body });

export async function getNotes(req, res) { ok(res, await listNotes(req.user, readNoteList(req.query))); }
export async function getOneNote(req, res) { ok(res, await getNote(req.user, req.params.id)); }
export async function getNoteHistory(req, res) { ok(res, await noteHistory(req.user, req.params.id)); }
export async function postNote(req, res) { send(res, await createNote(req.user, readNewNote(req.body))); }
export async function patchNote(req, res) { send(res, await renameNote(req.user, req.params.id, readNoteEdit(req.body))); }
export async function deleteNoteRoute(req, res) { send(res, await deleteNote(req.user, req.params.id, readNoteChange(req.body))); }
export async function postRestore(req, res) { send(res, await restoreNote(req.user, req.params.id, req.params.snapshotId, readNoteChange(req.body))); }
