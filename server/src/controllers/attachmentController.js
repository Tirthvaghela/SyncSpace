import {
  attachmentUrl, confirmUpload, deleteAttachment, listAttachments, startUpload,
} from '../services/attachmentService.js';
import { readAttachmentChange, readNewUpload, readUrlQuery } from '../validators/attachment.js';

const ok = (res, data) => res.json({ success: true, message: 'OK', data });
const send = (res, { status, body }) => res.status(status).json({ success: true, message: 'OK', data: body });

export async function getCardAttachments(req, res) { ok(res, await listAttachments(req.user, req.params.id)); }
export async function postUpload(req, res) { send(res, await startUpload(req.user, req.params.id, readNewUpload(req.body))); }
export async function postConfirm(req, res) { send(res, await confirmUpload(req.user, req.params.id, readAttachmentChange(req.body))); }
export async function deleteAttachmentRoute(req, res) { send(res, await deleteAttachment(req.user, req.params.id, readAttachmentChange(req.body))); }
export async function getAttachmentUrl(req, res) {
  // A signed link: never cached by the browser or a proxy.
  res.set('Cache-Control', 'no-store');
  ok(res, await attachmentUrl(req.user, req.params.id, readUrlQuery(req.query)));
}
