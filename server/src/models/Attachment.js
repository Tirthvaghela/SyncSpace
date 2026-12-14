import mongoose from 'mongoose';

// A file attached to a card (approved by Mimansa). The file itself is in Cloudinary as a private
// asset; this record says where, and who may reach it: whoever may open the card's board. No URL
// or credential is stored: links are signed on request and expire (src/services/attachmentService.js).
//
// Lifecycle:
//   pending  — upload authorised, not yet confirmed. Never listed. `cleanupAt` is when the
//              upload expires (after Cloudinary's one-hour signature validity).
//   ready    — confirmed with Cloudinary (size and type checked there). Listed on the card.
//   deleting — removed by a person, its card deleted, its upload expired or refused. Never
//              listed. `cleanupAt` is the next attempt to delete it from Cloudinary; the record
//              is removed only once Cloudinary confirms (src/jobs/attachmentCleanup.js).
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_CARD = 20;
export const MAX_FILE_NAME = 255;
export const ATTACHMENT_STATUSES = ['pending', 'ready', 'deleting'];

// The allowed types: MIME type → file extensions, Cloudinary resource type, and for images the
// formats Cloudinary must report after reading the file. SVG and HTML are never allowed.
export const ATTACHMENT_TYPES = {
  'image/png': { extensions: ['png'], resourceType: 'image', formats: ['png'] },
  'image/jpeg': { extensions: ['jpg', 'jpeg'], resourceType: 'image', formats: ['jpg', 'jpeg'] },
  'image/gif': { extensions: ['gif'], resourceType: 'image', formats: ['gif'] },
  'image/webp': { extensions: ['webp'], resourceType: 'image', formats: ['webp'] },
  'application/pdf': { extensions: ['pdf'], resourceType: 'raw' },
  'text/plain': { extensions: ['txt'], resourceType: 'raw' },
  'text/csv': { extensions: ['csv'], resourceType: 'raw' },
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': { extensions: ['docx'], resourceType: 'raw' },
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': { extensions: ['xlsx'], resourceType: 'raw' },
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': { extensions: ['pptx'], resourceType: 'raw' },
};

const { ObjectId } = mongoose.Schema.Types;
const ref = (model) => ({ type: ObjectId, ref: model, required: true, immutable: true });
const dimension = { type: Number, default: null, min: 0, validate: { validator: (v) => v === null || Number.isInteger(v) } };

const attachmentSchema = new mongoose.Schema({
  workspace: ref('Workspace'),
  board: ref('Board'),
  card: ref('Card'),
  uploadedBy: ref('User'),
  fileName: { type: String, required: true, trim: true, minlength: 1, maxlength: MAX_FILE_NAME },
  mimeType: { type: String, required: true, enum: Object.keys(ATTACHMENT_TYPES) },
  // Declared by the uploader while pending; the size Cloudinary reports once ready.
  size: { type: Number, required: true, min: 0, max: MAX_ATTACHMENT_BYTES, validate: Number.isInteger },
  resourceType: { type: String, required: true, enum: ['image', 'raw'], immutable: true },
  publicId: { type: String, required: true, unique: true, immutable: true, maxlength: 400 },
  format: { type: String, default: null, maxlength: 20 },
  width: dimension,
  height: dimension,
  status: { type: String, required: true, enum: ATTACHMENT_STATUSES, default: 'pending' },
  cleanupAt: { type: Date, default: null },
  deleteAttempts: { type: Number, default: 0, min: 0 },
  lastError: { type: String, default: null, maxlength: 300 }, // never a credential (see services/cloudinary.js)
}, { timestamps: true });

attachmentSchema.index({ card: 1, status: 1, createdAt: 1 }); // a card's files, in order
attachmentSchema.index({ status: 1, cleanupAt: 1 }); // expired uploads and deletions to retry

export const Attachment = mongoose.model('Attachment', attachmentSchema);
