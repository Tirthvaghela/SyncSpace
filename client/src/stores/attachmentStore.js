import { create } from 'zustand';
import { newId, newMutationId } from '../lib/ids.js';
import { attachmentsApi, sendToStorage, typeOf } from '../services/api/attachments.js';

// Each card's files, and uploads in progress. Kept outside the card pane so an upload carries on
// when the pane closes. Other people's changes arrive as attachment:created and
// attachment:deleted (services/realtime/connection.js).
//
// An upload goes through: 'starting' (the server authorises it) → 'sending' (to storage, with
// progress) → 'confirming' (the server checks it) → done, when it joins the card's files. A
// failure keeps the upload with its stage, so "Try again" resumes from there.

const byTime = (a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0);

export const useAttachmentStore = create((set, get) => ({
  cards: {}, // cardId -> { status: 'loading' | 'ready' | 'error', error, items }
  uploads: [], // { key, cardId, fileName, size, stage, progress, error, file, attachmentId, upload }

  async load(cardId) {
    set((s) => ({ cards: { ...s.cards, [cardId]: { items: [], ...s.cards[cardId], status: s.cards[cardId]?.status === 'ready' ? 'ready' : 'loading', error: null } } }));
    try {
      const { attachments } = await attachmentsApi.list(cardId);
      set((s) => ({ cards: { ...s.cards, [cardId]: { status: 'ready', error: null, items: attachments.sort(byTime) } } }));
    } catch (error) {
      set((s) => ({ cards: { ...s.cards, [cardId]: { ...s.cards[cardId], status: s.cards[cardId]?.status === 'ready' ? 'ready' : 'error', error: error.message } } }));
    }
  },

  // Adds or replaces one file of a card whose files are loaded.
  put(attachment) {
    set((s) => {
      const card = s.cards[attachment.cardId];
      if (!card || card.status !== 'ready') return {};
      const items = [...card.items.filter((a) => a.id !== attachment.id), attachment].sort(byTime);
      return { cards: { ...s.cards, [attachment.cardId]: { ...card, items } } };
    });
  },
  drop(cardId, id) {
    set((s) => {
      const card = s.cards[cardId];
      return card ? { cards: { ...s.cards, [cardId]: { ...card, items: card.items.filter((a) => a.id !== id) } } } : {};
    });
  },
  forgetCard(cardId) {
    set((s) => {
      const { [cardId]: gone, ...cards } = s.cards;
      return { cards, uploads: s.uploads.filter((u) => u.cardId !== cardId) };
    });
  },

  // Starts uploading `file` to `cardId`; resolves when it has finished or failed.
  upload(cardId, file) {
    const key = newId('u');
    set((s) => ({ uploads: [...s.uploads, { key, cardId, fileName: file.name, size: file.size, stage: 'starting', progress: 0, error: null, file }] }));
    return get().resume(key);
  },
  dismiss(key) {
    const upload = get().uploads.find((u) => u.key === key);
    upload?.controller?.abort();
    set((s) => ({ uploads: s.uploads.filter((u) => u.key !== key) }));
  },

  async resume(key) {
    const change = (fields) => set((s) => ({ uploads: s.uploads.map((u) => (u.key === key ? { ...u, ...fields } : u)) }));
    const current = () => get().uploads.find((u) => u.key === key);
    let upload = current();
    if (!upload) return;
    change({ error: null });
    try {
      // A signed upload expires; an old one is replaced by a new one.
      if (upload.stage === 'starting' || (upload.stage === 'sending' && new Date(upload.expiresAt) <= new Date())) {
        change({ stage: 'starting', progress: 0 });
        const started = await attachmentsApi.start(upload.cardId, { fileName: upload.fileName, mimeType: typeOf(upload.file), size: upload.size, clientMutationId: newMutationId() });
        change({ stage: 'sending', attachmentId: started.attachmentId, upload: started.upload, expiresAt: started.expiresAt });
      }
      upload = current();
      if (!upload) return;
      if (upload.stage === 'sending') {
        const controller = new AbortController();
        change({ controller });
        await sendToStorage(upload.upload, upload.file, { signal: controller.signal, onProgress: (progress) => change({ progress }) });
        change({ stage: 'confirming', progress: 1, controller: null });
      }
      upload = current();
      if (!upload) return;
      const { attachment } = await attachmentsApi.confirm(upload.attachmentId, newMutationId());
      get().put(attachment);
      set((s) => ({ uploads: s.uploads.filter((u) => u.key !== key) }));
    } catch (error) {
      if (error?.name === 'CanceledError' || !current()) return;
      // Expired or refused: the next try starts over.
      const again = [404, 410].includes(error.status) ? { stage: 'starting', progress: 0 } : {};
      // Refused for its size or type: trying again would not help.
      change({ error: error.message, controller: null, refused: error.status === 422, ...again });
    }
  },
}));
