import { randomBytes } from 'node:crypto';
import { cloudinaryConfig } from '../config/cloudinary.js';
import { Attachment, Board, Card } from '../models/index.js';
import { ATTACHMENT_TYPES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS_PER_CARD } from '../models/Attachment.js';
import { boardEvent, publishBoard } from '../realtime/publish.js';
import { HttpError } from '../utils/httpError.js';
import { boardAccess, EDITORS } from './boardService.js';
import { allOrNothing, claimOrRepeat, logActivity, raiseBoardVersion } from './cardService.js';
import { CloudinaryError, destroyAsset, downloadUrl, findAsset, RESOURCE_TYPES, signedUpload } from './cloudinary.js';
import { verifyStoredContent } from './fileContent.js';
import { completeMutation, earlierMutation, releaseMutation, requestHash } from './mutationRecords.js';
import { logger } from '../utils/logger.js';
import { count } from '../utils/metrics.js';

// File attachments on cards (contract agreed with Priyanka; Tirth). A file follows its card's
// board: whoever may open the board sees and downloads its files (a Viewer: boards shared with
// them), owners, admins and members upload and delete them. Every request checks access afresh
// with boardAccess, as cards do. Nothing the client sends decides the workspace, board, card,
// uploader or where the file is stored.
//
// Uploading: (1) the server records a pending upload and signs it for one private public id it
// chose; (2) the browser posts the file to Cloudinary; (3) the uploader confirms, and the server
// asks Cloudinary for the stored asset and checks its size and type before listing it. Pending
// uploads that are never confirmed expire and are deleted from Cloudinary (jobs/attachmentCleanup.js).

export const PENDING_MS = 70 * 60 * 1000; // past Cloudinary's one-hour signature validity
export const LINK_SECONDS = 300;
export const MAX_PENDING_PER_PERSON = 10; // per card
export const CLEANUP_LEASE_MS = 2 * 60 * 1000;
export const CLEANUP_BATCH = 25;
export const MAX_RETRY_MS = 60 * 60 * 1000;

const OBJECT_ID = /^[a-f0-9]{24}$/;
const DISPLAY_ID = /^TND-[1-9]\d{0,15}$/;
const CARD_GONE = 'This card does not exist or was removed.';
const FILE_GONE = 'This file no longer exists.';
const NOT_SET_UP = 'File attachments are not set up on this server.';
const EXPIRED = 'This upload expired or was cancelled. Upload the file again.';
const NOT_ARRIVED = "The file hasn't reached storage yet. Try again in a moment.";
const STORAGE_DOWN = "Couldn't reach file storage. Try again in a moment.";
const NOT_VERIFIED = `The uploaded file couldn't be verified, so it was removed. Files must be images, PDFs, text, CSV or Office files up to ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB. Upload it again.`;
const FULL = `A card can have up to ${MAX_ATTACHMENTS_PER_CARD} files. Remove one first.`;

function requireStorage() {
  const config = cloudinaryConfig();
  if (!config) throw new HttpError(503, NOT_SET_UP);
  return config;
}

const storageError = (error) => (error instanceof CloudinaryError ? new HttpError(502, STORAGE_DOWN) : error);

/** The public view of one ready attachment. `cardId` is the card's display id. */
export const attachmentView = (a, { role, cardId }) => ({
  id: String(a._id),
  cardId,
  boardId: String(a.board),
  fileName: a.fileName,
  mimeType: a.mimeType,
  size: a.size,
  kind: a.resourceType === 'image' ? 'image' : 'file',
  width: a.width ?? null,
  height: a.height ?? null,
  uploadedBy: String(a.uploadedBy),
  createdAt: a.createdAt.toISOString(),
  canDelete: EDITORS.includes(role),
});

// The card with display id `cardId`, if this person may open (or with `edit`, change) its board.
async function cardAccess(user, cardId, { edit = false } = {}) {
  const card = typeof cardId === 'string' && DISPLAY_ID.test(cardId) ? await Card.findOne({ displayId: cardId }) : null;
  if (!card) throw new HttpError(404, CARD_GONE);
  try {
    return { card, ...await boardAccess(user, String(card.board), { edit }) };
  } catch (error) {
    throw error.status === 404 ? new HttpError(404, CARD_GONE) : error;
  }
}

// The attachment `id` in one of `statuses`, with its card, if this person may open its board.
// Anything else — unknown, another workspace, its card gone — is reported as gone.
async function attachmentAccess(user, id, { edit = false, statuses = ['ready'] } = {}) {
  const attachment = typeof id === 'string' && OBJECT_ID.test(id) ? await Attachment.findOne({ _id: id, status: { $in: statuses } }) : null;
  if (!attachment) throw new HttpError(404, FILE_GONE);
  let access;
  try {
    access = await boardAccess(user, String(attachment.board), { edit });
  } catch (error) {
    throw error.status === 404 ? new HttpError(404, FILE_GONE) : error;
  }
  const card = await Card.findOne({ _id: attachment.card, board: attachment.board });
  if (!card) throw new HttpError(404, FILE_GONE);
  return { attachment, card, ...access };
}

/** GET /api/cards/:id/attachments: `{ attachments }`, oldest first. */
export async function listAttachments(user, cardId) {
  const { card, role } = await cardAccess(user, cardId);
  const attachments = await Attachment.find({ card: card._id, status: 'ready' }).sort({ createdAt: 1, _id: 1 });
  return { attachments: attachments.map((a) => attachmentView(a, { role, cardId: card.displayId })) };
}

// The name the browser sends the file under. Cloudinary makes a raw file's public id end in the
// sent file's extension, changing its case or appending it when they differ (seen on the real
// service: ".pdf" became ".PDF" for SCAN.PDF), so the name is chosen here, lowercase, ending in the
// public id's own extension. The person's file name stays in the record for display and downloads.
function uploadFileName(attachment) {
  if (attachment.resourceType === 'raw') return attachment.publicId.split('/').pop();
  const { extensions } = ATTACHMENT_TYPES[attachment.mimeType];
  const declared = /\.([a-z0-9]{1,8})$/i.exec(attachment.fileName)?.[1]?.toLowerCase();
  return `file.${extensions.includes(declared) ? declared : extensions[0]}`;
}

const uploadAnswer = (config, attachment) => ({
  attachmentId: String(attachment._id),
  upload: {
    ...signedUpload(config, { publicId: attachment.publicId, resourceType: attachment.resourceType, timestamp: attachment.createdAt }),
    fileName: uploadFileName(attachment),
  },
  expiresAt: attachment.cleanupAt.toISOString(),
});

/**
 * POST /api/cards/:id/attachments/uploads: records a pending upload and returns 201
 * `{ attachmentId, upload: { url, fields, fileName }, expiresAt }`. The browser sends the file
 * under `upload.fileName`. Repeat-safe by clientMutationId: a repeat gets the same upload. The
 * stored answer holds no signature; it is made again each time.
 */
export async function startUpload(user, cardId, { clientMutationId, payload, input }) {
  const config = requireStorage();
  const { card, board, workspaceId } = await cardAccess(user, cardId, { edit: true });
  const hash = requestHash('POST', `/cards/${card.displayId}/attachments/uploads`, payload);
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) {
    const earlier = await Attachment.findOne({ _id: repeat.body.attachmentId, uploadedBy: user._id, status: 'pending', cleanupAt: { $gt: new Date() } });
    if (!earlier) throw new HttpError(410, EXPIRED);
    return { status: repeat.status, body: uploadAnswer(config, earlier) };
  }
  try {
    const [ready, mine] = await Promise.all([
      Attachment.countDocuments({ card: card._id, status: 'ready' }),
      Attachment.countDocuments({ card: card._id, status: 'pending', uploadedBy: user._id }),
    ]);
    if (ready >= MAX_ATTACHMENTS_PER_CARD) throw new HttpError(409, FULL);
    if (mine >= MAX_PENDING_PER_PERSON) throw new HttpError(429, 'You have too many uploads in progress on this card. Wait for them to finish.');
    const { resourceType, extensions } = ATTACHMENT_TYPES[input.mimeType];
    // Chosen here, unguessable, inside this workspace's folder; raw files keep their extension.
    const random = randomBytes(16).toString('hex');
    const publicId = `${config.folder}/${workspaceId}/${board._id}/${card._id}/${random}${resourceType === 'raw' ? `.${extensions[0]}` : ''}`;
    const attachment = await Attachment.create({
      workspace: board.workspace, board: board._id, card: card._id, uploadedBy: user._id,
      fileName: input.fileName, mimeType: input.mimeType, size: input.size, resourceType, publicId,
      status: 'pending', cleanupAt: new Date(Date.now() + PENDING_MS),
    });
    await completeMutation(record, { status: 201, body: { attachmentId: String(attachment._id) } });
    return { status: 201, body: uploadAnswer(config, attachment) };
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// Does Cloudinary's stored asset match what was authorised?
function matches(attachment, asset, typeRules) {
  return asset.public_id === attachment.publicId
    && asset.type === 'private'
    && asset.resource_type === attachment.resourceType
    && Number.isInteger(asset.bytes) && asset.bytes > 0 && asset.bytes <= MAX_ATTACHMENT_BYTES
    && (attachment.resourceType !== 'image' || typeRules.formats.includes(String(asset.format).toLowerCase()));
}

// Stops listing it and deletes it from Cloudinary now; on failure the cleanup job retries.
async function discard(attachmentId, fromStatus) {
  const marked = await Attachment.findOneAndUpdate({ _id: attachmentId, status: fromStatus }, { $set: { status: 'deleting', cleanupAt: new Date() } }, { returnDocument: 'after' });
  if (marked) await cleanupNow(marked._id);
}

/**
 * POST /api/attachments/:id/confirm, by the person who started the upload: 201
 * `{ attachment, version }` once Cloudinary holds a matching file; 200 with the same attachment
 * when it was already confirmed. A file of the wrong size or type is deleted and refused.
 */
export async function confirmUpload(user, id, { clientMutationId, payload }) {
  const config = requireStorage();
  const { attachment, card, board, role } = await attachmentAccess(user, id, { edit: true, statuses: ['pending', 'ready'] });
  // Nobody can finish someone else's upload, or list a file they did not upload.
  if (String(attachment.uploadedBy) !== String(user._id)) throw new HttpError(404, FILE_GONE);
  const hash = requestHash('POST', `/attachments/${attachment._id}/confirm`, payload);
  if (attachment.status === 'ready') {
    // A repeat of the confirm that listed it gets that answer; any other confirm, the file as it is.
    const earlier = await earlierMutation({ user, clientMutationId, hash, busy: 'This change is still being saved. Try again in a moment.' });
    if (earlier) return { status: earlier.status, body: earlier.body };
    return { status: 200, body: { attachment: attachmentView(attachment, { role, cardId: card.displayId }), version: board.version } };
  }
  if (attachment.cleanupAt <= new Date()) throw new HttpError(410, EXPIRED);

  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    const asset = await findAsset(config, attachment).catch((error) => { throw storageError(error); });
    if (!asset) throw new HttpError(409, NOT_ARRIVED);
    if (!matches(attachment, asset, ATTACHMENT_TYPES[attachment.mimeType])) {
      // Stored under another id than authorised (Cloudinary renamed it): delete that exact id too.
      // discard() then deletes the authorised id, which also reaches a case-only variant.
      if (typeof asset.public_id === 'string' && asset.public_id !== attachment.publicId) {
        await destroyAsset(config, { resourceType: asset.resource_type, publicId: asset.public_id }).catch((error) => {
          logger.warn('attachments.renamed_delete_failed', `Could not delete renamed upload for attachment ${attachment._id}: ${error.message}`);
        });
      }
      await discard(attachment._id, 'pending');
      throw new HttpError(422, NOT_VERIFIED);
    }
    // A raw file's real content must be what it was declared as (fileContent.js); Cloudinary
    // has already read images. A download that fails leaves it pending, to be confirmed again.
    if (attachment.resourceType === 'raw') {
      const genuine = await verifyStoredContent(config, attachment).catch((error) => { throw storageError(error); });
      if (!genuine) {
        await discard(attachment._id, 'pending');
        throw new HttpError(422, NOT_VERIFIED);
      }
    }
    if (await Attachment.countDocuments({ card: card._id, status: 'ready' }) >= MAX_ATTACHMENTS_PER_CARD) {
      await discard(attachment._id, 'pending');
      throw new HttpError(409, FULL);
    }
    const stored = {
      size: asset.bytes, format: typeof asset.format === 'string' ? asset.format.slice(0, 20) : null,
      width: Number.isInteger(asset.width) ? asset.width : null, height: Number.isInteger(asset.height) ? asset.height : null,
    };
    const { result, events } = await allOrNothing(async (session, undo) => {
      const ready = await Attachment.findOneAndUpdate(
        { _id: attachment._id, status: 'pending' },
        { $set: { ...stored, status: 'ready', cleanupAt: null } },
        { returnDocument: 'after', session },
      );
      if (!ready) throw new HttpError(410, EXPIRED); // confirmed, expired or its card deleted meanwhile
      undo.confirmed = true;
      // Its card again, inside the same step: a card deleted meanwhile takes its files with it.
      if (!await Card.exists({ _id: card._id }).session(session)) throw new HttpError(404, CARD_GONE);
      await logActivity({ user, board, card, texts: [`attached ${ready.fileName}`], session, done: undo });
      const version = await raiseBoardVersion(board, session);
      const body = { attachment: attachmentView(ready, { role, cardId: card.displayId }), version };
      await completeMutation(record, { status: 201, body }, session);
      return { result: { status: 201, body }, events: [boardEvent({ board, user, clientMutationId, name: 'attachment:created', version, attachment: body.attachment })] };
    }, async (undo) => {
      if (undo.confirmed) await Attachment.updateOne({ _id: attachment._id, status: 'ready' }, { $set: { status: 'pending', cleanupAt: attachment.cleanupAt } });
    });
    publishBoard(board._id, events);
    return result;
  } catch (error) {
    await releaseMutation(record);
    // Another confirm of the same upload (another tab, a retry) finished first: same answer as
    // a confirm of a ready attachment.
    const now = error.status === 410 ? await Attachment.findOne({ _id: attachment._id, status: 'ready' }) : null;
    if (now) return { status: 200, body: { attachment: attachmentView(now, { role, cardId: card.displayId }), version: (await Board.findById(board._id, { version: 1 }))?.version ?? board.version } };
    throw error;
  }
}

/** GET /api/attachments/:id/url: `{ url, expiresAt }`, a link that works for five minutes. */
export async function attachmentUrl(user, id, { download }) {
  const config = requireStorage();
  const { attachment } = await attachmentAccess(user, id);
  const expiresAt = new Date(Date.now() + LINK_SECONDS * 1000);
  const url = downloadUrl(config, { ...attachment.toObject(), attachment: download, expiresAt });
  return { url, expiresAt: expiresAt.toISOString() };
}

/**
 * DELETE /api/attachments/:id: `{ attachment: { id, cardId }, version }`. The file stops being
 * listed at once and is deleted from Cloudinary right away; if that fails the record stays
 * (status 'deleting') and the cleanup job retries until Cloudinary confirms. A repeat after a
 * lost response gets the original answer.
 */
export async function deleteAttachment(user, id, { clientMutationId, payload }) {
  const hash = requestHash('DELETE', `/attachments/${id}`, payload);
  const live = typeof id === 'string' && OBJECT_ID.test(id) ? await Attachment.exists({ _id: id, status: 'ready' }) : null;
  if (!live) {
    const earlier = await earlierMutation({ user, clientMutationId, hash, busy: 'This change is still being saved. Try again in a moment.' });
    if (!earlier) throw new HttpError(404, FILE_GONE);
    await boardAccess(user, String(earlier.board), { edit: true }).catch((error) => { throw error.status === 404 ? new HttpError(404, FILE_GONE) : error; });
    return { status: earlier.status, body: earlier.body };
  }
  const { attachment, card, board } = await attachmentAccess(user, id, { edit: true });
  const { record, repeat } = await claimOrRepeat({ user, clientMutationId, hash, board });
  if (repeat) return repeat;
  try {
    const { result, events } = await allOrNothing(async (session, undo) => {
      const marked = await Attachment.findOneAndUpdate(
        { _id: attachment._id, status: 'ready' },
        { $set: { status: 'deleting', cleanupAt: new Date(), deleteAttempts: 0, lastError: null } },
        { returnDocument: 'after', session },
      );
      if (!marked) throw new HttpError(404, FILE_GONE);
      undo.marked = true;
      await logActivity({ user, board, card, texts: [`removed the file ${marked.fileName}`], session, done: undo });
      const version = await raiseBoardVersion(board, session);
      const body = { attachment: { id: String(attachment._id), cardId: card.displayId }, version };
      await completeMutation(record, { status: 200, body }, session);
      return {
        result: { status: 200, body },
        events: [boardEvent({ board, user, clientMutationId, name: 'attachment:deleted', version, attachmentId: String(attachment._id), cardId: card.displayId })],
      };
    }, async (undo) => {
      if (undo.marked) await Attachment.updateOne({ _id: attachment._id, status: 'deleting' }, { $set: { status: 'ready', cleanupAt: null } });
    });
    publishBoard(board._id, events);
    await cleanupNow(attachment._id); // never throws; a failure is retried by the cleanup job
    return result;
  } catch (error) {
    await releaseMutation(record);
    throw error;
  }
}

// ---------- removing files from Cloudinary (also run by jobs/attachmentCleanup.js) ----------

const retryDelay = (attempts) => Math.min(MAX_RETRY_MS, 30_000 * 2 ** Math.max(0, attempts - 1));

// Takes the attachment for this process for a while, so two instances never work on it at once.
const claim = (filter) => Attachment.findOneAndUpdate(
  { ...filter, status: 'deleting', cleanupAt: { $lte: new Date() } },
  { $set: { cleanupAt: new Date(Date.now() + CLEANUP_LEASE_MS) } },
  { sort: { cleanupAt: 1 }, returnDocument: 'after' },
);

// Deletes a claimed attachment's file from Cloudinary, then its record. The file is deleted under
// every resource type: an upload may have been sent under another one than it was authorised for.
async function removeClaimed(config, attachment) {
  try {
    for (const resourceType of [attachment.resourceType, ...RESOURCE_TYPES.filter((t) => t !== attachment.resourceType)]) {
      await destroyAsset(config, { resourceType, publicId: attachment.publicId });
    }
    await Attachment.deleteOne({ _id: attachment._id, status: 'deleting' });
    return true;
  } catch (error) {
    const attempts = attachment.deleteAttempts + 1;
    const message = error instanceof CloudinaryError ? error.message : 'Deleting the file failed.';
    await Attachment.updateOne({ _id: attachment._id, status: 'deleting' }, {
      $set: { deleteAttempts: attempts, lastError: message.slice(0, 300), cleanupAt: new Date(Date.now() + retryDelay(attempts)) },
    });
    count('attachments.cleanup_failures');
    logger.error('attachments.delete_failed', `Could not delete attachment ${attachment._id} from Cloudinary (attempt ${attempts}): ${message}`);
    return false;
  }
}

/** Tries to remove one 'deleting' attachment now. Never throws. */
export async function cleanupNow(id) {
  try {
    const config = cloudinaryConfig();
    if (!config) return false;
    const attachment = await claim({ _id: id });
    return attachment ? await removeClaimed(config, attachment) : false;
  } catch (error) {
    logger.error('attachments.cleanup_failed', `Attachment cleanup failed: ${error.message}`);
    return false;
  }
}

/**
 * One cleanup pass: expired pending uploads become 'deleting', then up to `limit` deletions that
 * are due are attempted. Safe on every instance at once. Resolves with `{ expired, removed, failed }`.
 */
export async function runAttachmentCleanup({ limit = CLEANUP_BATCH } = {}) {
  const config = cloudinaryConfig();
  if (!config) return { expired: 0, removed: 0, failed: 0 };
  const { modifiedCount: expired } = await Attachment.updateMany({ status: 'pending', cleanupAt: { $lte: new Date() } }, { $set: { status: 'deleting' } });
  let removed = 0;
  let failed = 0;
  for (let i = 0; i < limit; i += 1) {
    const attachment = await claim({});
    if (!attachment) break;
    if (await removeClaimed(config, attachment)) removed += 1;
    else failed += 1;
  }
  return { expired, removed, failed };
}
