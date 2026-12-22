import { Download, ExternalLink, FileText, Paperclip, RotateCcw, Trash2, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, SectionTitle, Skeleton } from '../../components/ui/index.jsx';
import { announce } from '../../lib/announce.js';
import { newMutationId } from '../../lib/ids.js';
import { ACCEPT, attachmentsApi, checkFile, openAttachment } from '../../services/api/attachments.js';
import { useAttachmentStore } from '../../stores/attachmentStore.js';
import { toast } from '../../stores/uiStore.js';
import { FormAlert } from '../auth/parts.jsx';

// A card's files (contract agreed with Priyanka; README, "Attachments"). Owners, admins and
// members upload and remove them; everyone who can open the card can open and download them.
// Links are signed by the server and expire after five minutes, so they are fetched when needed.

const ACTION = 'flex size-11 shrink-0 items-center justify-center rounded-full text-muted hover:bg-sunken hover:text-ink';
const links = new Map(); // attachment id -> { url, expiresAt }, reused while it has a minute left

export function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
const typeLabel = (name) => (/\.([a-z0-9]{1,8})$/i.exec(name)?.[1] ?? 'file').toUpperCase();

async function linkFor(id, download = false) {
  const cached = !download && links.get(id);
  if (cached && new Date(cached.expiresAt) - Date.now() > 60_000) return cached.url;
  const link = await attachmentsApi.link(id, { download });
  if (!download) links.set(id, link);
  return link.url;
}

function Preview({ item }) {
  const [src, setSrc] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (item.kind !== 'image') return undefined;
    let live = true;
    linkFor(item.id).then((url) => { if (live) setSrc(url); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [item.id, item.kind]);
  if (item.kind !== 'image' || failed) return <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-sunken text-muted"><FileText size={20} /></span>;
  if (!src) return <Skeleton className="size-12 shrink-0 rounded-xl" />;
  return <img src={src} alt="" onError={() => setFailed(true)} className="size-12 shrink-0 rounded-xl bg-sunken object-cover" />;
}

function FileRow({ item, canEdit, onDelete }) {
  const [busy, setBusy] = useState(null);
  const open = async (download) => {
    setBusy(download ? 'download' : 'open');
    try {
      await openAttachment(() => linkFor(item.id, download), { download, fileName: item.fileName });
    } catch (error) {
      toast({ err: true, text: error.message });
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="flex items-center gap-3 rounded-2xl p-1.5 hover:bg-sunken/60" data-testid="attachment">
      <Preview item={item} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold" title={item.fileName}>{item.fileName}</p>
        <p className="font-mono text-[11px] text-muted">{typeLabel(item.fileName)} · {formatSize(item.size)}</p>
      </div>
      <button type="button" className={ACTION} aria-label={`Open ${item.fileName}`} disabled={Boolean(busy)} onClick={() => open(false)}><ExternalLink size={16} /></button>
      <button type="button" className={ACTION} aria-label={`Download ${item.fileName}`} disabled={Boolean(busy)} onClick={() => open(true)}><Download size={16} /></button>
      {canEdit && item.canDelete && <button type="button" className={`${ACTION} hover:text-danger-ink`} aria-label={`Remove ${item.fileName}`} onClick={() => onDelete(item)}><Trash2 size={16} /></button>}
    </li>
  );
}

const STAGE = { starting: 'Preparing…', sending: 'Uploading', confirming: 'Checking the file…' };

function UploadRow({ upload }) {
  const { resume, dismiss } = useAttachmentStore.getState();
  const percent = Math.round(upload.progress * 100);
  return (
    <li className="flex items-center gap-3 rounded-2xl p-1.5" data-testid="upload" aria-label={`Uploading ${upload.fileName}`}>
      <span aria-hidden="true" className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-sunken text-muted"><Paperclip size={18} /></span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] font-semibold">{upload.fileName}</p>
        {upload.error
          ? <p role="alert" className="text-[12px] text-danger-ink">{upload.error}</p>
          : (
            <div className="flex items-center gap-2">
              <span role="progressbar" aria-label={`Upload of ${upload.fileName}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1.5 flex-1 overflow-hidden rounded-full bg-sunken">
                <span className="block h-full rounded-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
              </span>
              <span className="font-mono text-[11px] text-muted">{upload.stage === 'sending' ? `${percent}%` : STAGE[upload.stage]}</span>
            </div>
          )}
      </div>
      {upload.error && !upload.refused && <button type="button" className={ACTION} aria-label={`Try uploading ${upload.fileName} again`} onClick={() => resume(upload.key)}><RotateCcw size={16} /></button>}
      <button type="button" className={ACTION} aria-label={upload.error ? `Dismiss ${upload.fileName}` : `Cancel uploading ${upload.fileName}`} onClick={() => dismiss(upload.key)}><X size={16} /></button>
    </li>
  );
}

function RemoveDialog({ item, onClose }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await attachmentsApi.remove(item.id, newMutationId());
      useAttachmentStore.getState().drop(item.cardId, item.id);
      links.delete(item.id);
      announce(`Removed ${item.fileName}.`);
      onClose();
    } catch (failure) {
      if (failure.status === 404) { // already removed, by someone else or another tab
        useAttachmentStore.getState().drop(item.cardId, item.id);
        onClose();
        return;
      }
      setError(failure.message);
      setBusy(false);
    }
  };
  return (
    <Dialog title="Remove this file?" onClose={onClose}>
      <div className="flex flex-col gap-4">
        <FormAlert>{error}</FormAlert>
        <p className="text-text2">"{item.fileName}" will be removed from this card for everyone. This can't be undone.</p>
        <div className="flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="danger" busy={busy} disabled={busy} onClick={remove}>Remove file</Button></div>
      </div>
    </Dialog>
  );
}

export default function Attachments({ card, canEdit }) {
  const state = useAttachmentStore((s) => s.cards[card.id]);
  const allUploads = useAttachmentStore((s) => s.uploads);
  const uploads = allUploads.filter((u) => u.cardId === card.id);
  const input = useRef(null);
  const [problems, setProblems] = useState([]);
  const [removing, setRemoving] = useState(null);

  useEffect(() => { useAttachmentStore.getState().load(card.id); }, [card.id]);

  const choose = (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    const refused = [];
    for (const file of files) {
      const problem = checkFile(file);
      if (problem) refused.push(`${file.name}: ${problem}`);
      else useAttachmentStore.getState().upload(card.id, file);
    }
    setProblems(refused);
    if (files.length > refused.length) announce(`Uploading ${files.length - refused.length} file${files.length - refused.length === 1 ? '' : 's'}.`);
  };
  const items = state?.items ?? [];

  return (
    <section aria-label="Files" className="flex flex-col gap-2">
      <div className="flex items-center gap-2.5">
        <SectionTitle as="h3" className="flex-1 text-xl">Files{items.length > 0 && <span className="ml-2 font-mono text-xs font-medium text-muted">{items.length}</span>}</SectionTitle>
        {canEdit && (
          <>
            <input ref={input} type="file" multiple accept={ACCEPT} onChange={choose} className="sr-only" tabIndex={-1} aria-hidden="true" data-testid="file-input" />
            <Button size="sm" variant="surface" onClick={() => input.current.click()}><Paperclip size={14} aria-hidden="true" />Attach file</Button>
          </>
        )}
      </div>
      {problems.map((p) => <p key={p} role="alert" className="rounded-xl bg-danger-tint px-3 py-2 text-[13px] text-danger-ink">{p}</p>)}
      {(!state || state.status === 'loading') && <div aria-busy="true" aria-label="Loading files" className="flex flex-col gap-2"><Skeleton className="h-14" /></div>}
      {state?.status === 'error' && (
        <div role="alert" className="flex items-center gap-2 rounded-xl bg-sunken px-3 py-2 text-[13px] text-text2">
          <span className="flex-1">Couldn't load the files. {state.error}</span>
          <Button size="sm" variant="surface" onClick={() => useAttachmentStore.getState().load(card.id)}>Try again</Button>
        </div>
      )}
      {state?.status === 'ready' && !items.length && !uploads.length && <p className="text-[13px] text-muted">No files attached{canEdit ? '. Images, PDFs, text and Office files up to 10 MB.' : '.'}</p>}
      {(items.length > 0 || uploads.length > 0) && (
        <ul aria-label="Attached files" className="flex flex-col gap-1">
          {items.map((item) => <FileRow key={item.id} item={item} canEdit={canEdit} onDelete={setRemoving} />)}
          {uploads.map((upload) => <UploadRow key={upload.key} upload={upload} />)}
        </ul>
      )}
      {removing && <RemoveDialog item={removing} onClose={() => setRemoving(null)} />}
    </section>
  );
}
