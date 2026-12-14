import mongoose from 'mongoose';
import { Counter } from './Counter.js';
import { CLIENT_ID_PATTERN, DISPLAY_ID_PATTERN, isCalendarDate, LABEL_PATTERN, PRIORITIES } from './constants.js';

const { ObjectId } = mongoose.Schema.Types;
const date = { type: String, default: null, validate: { validator: isCalendarDate, message: '{PATH} must be a date like 2026-12-01' } };
const distinct = (values) => new Set(values.map(String)).size === values.length;

const checklistItemSchema = new mongoose.Schema({
  id: { type: String, required: true, match: CLIENT_ID_PATTERN }, // created by the frontend
  text: { type: String, required: true, trim: true, maxlength: 200 },
  done: { type: Boolean, default: false },
}, { _id: false });

const cardSchema = new mongoose.Schema({
  // Shown to people as "TND-142". Assigned from the "card" counter on first save.
  displayId: { type: String, match: DISPLAY_ID_PATTERN, unique: true },
  board: { type: ObjectId, ref: 'Board', required: true },
  // Search (Phase 19, approved by Mimansa): the board's workspace, so a text search stays inside
  // one workspace in the index itself. Boards never change workspace and cards never change
  // board, so it never goes stale. Optional for now: filled by createCard and by the backfill
  // (src/jobs/backfillSearchFields.js); to be made required once every card has it.
  workspace: { type: ObjectId, ref: 'Workspace', immutable: true },
  list: { type: ObjectId, ref: 'List', required: true },
  position: { type: Number, required: true, validate: Number.isFinite }, // midpoint of its neighbours
  // When the card last reached a list with the "done" stage; null while it is in any other list.
  // Being done is still the list's stage alone (boardService.js cardView); this only says when.
  // Set and cleared by createCard and moveCard (cardService.js). Cards done before it was
  // recorded have none.
  completedAt: { type: Date, default: null },
  title: { type: String, required: true, trim: true, maxlength: 200 },
  description: { type: String, default: '', maxlength: 50_000 }, // HTML from the editor
  // The description as plain text (src/utils/htmlText.js), written by the server whenever the
  // description is, never sent by a client. Only the first 10,000 characters are searchable.
  descriptionText: { type: String, default: '', maxlength: 10_000 },
  priority: { type: String, enum: PRIORITIES, default: 'medium' },
  assignees: { type: [{ type: ObjectId, ref: 'User' }], default: [], validate: { validator: distinct, message: 'assignees must not repeat' } },
  labels: {
    type: [{ type: String, match: LABEL_PATTERN }],
    default: [],
    validate: { validator: (v) => v.length <= 10 && distinct(v), message: 'Use up to 10 different labels' },
  },
  startDate: date,
  dueDate: date,
  dependencies: { type: [{ type: ObjectId, ref: 'Card' }], default: [], validate: { validator: distinct, message: 'dependencies must not repeat' } },
  checklist: {
    type: [checklistItemSchema],
    default: [],
    validate: { validator: (items) => items.length <= 100 && distinct(items.map((i) => i.id)), message: 'Use up to 100 checklist items with different ids' },
  },
  version: { type: Number, default: 1, min: 1, validate: Number.isInteger },
}, { timestamps: true });

cardSchema.pre('validate', async function assignDisplayId() {
  if (this.isNew && !this.displayId) this.displayId = `TND-${await Counter.next('card')}`;
});

cardSchema.index({ board: 1, list: 1, position: 1 }); // cards of a list, in order
cardSchema.index({ assignees: 1 }); // My Tasks and Home
cardSchema.index({ board: 1, dueDate: 1 });
// Due-date reminders look cards up by due date alone (Phase 18.1, approved by Mimansa).
cardSchema.index({ dueDate: 1 });
// Search: workspace first (a text query must match it exactly), then the words. One text index
// per collection is allowed. `_searchLanguage` is a field no card has, so no document can switch
// the stemming language.
cardSchema.index(
  { workspace: 1, title: 'text', labels: 'text', descriptionText: 'text' },
  { name: 'card_search', weights: { title: 10, labels: 5, descriptionText: 1 }, default_language: 'english', language_override: '_searchLanguage' },
);

export const Card = mongoose.model('Card', cardSchema);
