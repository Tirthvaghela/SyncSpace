import mongoose from 'mongoose';
import { NOTIFICATION_TYPES } from './constants.js';

const { ObjectId } = mongoose.Schema.Types;

const notificationSchema = new mongoose.Schema({
  recipient: { type: ObjectId, ref: 'User', required: true },
  type: { type: String, required: true, enum: NOTIFICATION_TYPES },
  actor: { type: ObjectId, ref: 'User', default: null }, // none for due-date reminders
  board: { type: ObjectId, ref: 'Board', default: null }, // none for workspace events
  card: { type: ObjectId, ref: 'Card', default: null },
  text: { type: String, required: true, trim: true, maxlength: 200 },
  quote: { type: String, default: null, maxlength: 4000 },
  read: { type: Boolean, default: false },
}, { timestamps: true });

notificationSchema.index({ recipient: 1, createdAt: -1 }); // inbox, newest first
notificationSchema.index({ recipient: 1, read: 1, createdAt: -1 }); // unread count and filter

export const Notification = mongoose.model('Notification', notificationSchema);
