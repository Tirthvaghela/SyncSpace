import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Avatar, Button } from '../../components/ui/index.jsx';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { toast } from '../../stores/uiStore.js';
import Page from '../shell/Page.jsx';

const ROLE_NAMES = { owner: 'an Owner', admin: 'an Admin', member: 'a Member', viewer: 'a Viewer' };

export default function ForbiddenPage({ page, title = 'This page is for admins' }) {
  const { role, members, workspace } = useWorkspaceStore();
  const navigate = useNavigate();
  const [state, setState] = useState('idle');
  const owner = members.find((m) => m.role === 'owner');

  const ask = async () => {
    setState('sending');
    try {
      await workspacesApi.requestAccess(page);
      setState('sent');
    } catch (error) {
      setState('idle');
      toast({ err: true, text: error.message });
    }
  };

  return (
    <Page crumb="Admin" page={page} viewOnly={role === 'viewer'}>
      <div className="flex flex-1 flex-wrap items-center gap-x-16 gap-y-6 px-4 py-8 lg:px-[72px]">
        <span aria-hidden="true" className="display text-[clamp(140px,24vw,360px)] text-primary">403</span>
        <div className="flex max-w-[480px] flex-1 basis-72 flex-col gap-[18px]">
          <h1 className="display text-[clamp(40px,5vw,64px)]">{title}</h1>
          <p className="text-base leading-relaxed text-text2">You're {ROLE_NAMES[role]} in {workspace?.name.split(' · ')[0]}, so {page} isn't available. Ask an Owner or Admin if you need access.</p>
          {owner && (
            <div className="flex flex-wrap items-center gap-3 rounded-panel bg-surface p-3">
              <Avatar user={owner} size={36} /><span className="flex-1"><b>{owner.name}</b> · Owner</span>
              <Button variant="tint" size="sm" busy={state === 'sending'} disabled={state === 'sent'} onClick={ask}>{state === 'sent' ? 'Request sent' : 'Ask for access'}</Button>
            </div>
          )}
          <div className="flex gap-2"><Button variant="ink" onClick={() => navigate('/home')}>Go to Home</Button><Button variant="surface" onClick={() => navigate(-1)}>Go back</Button></div>
        </div>
      </div>
    </Page>
  );
}
