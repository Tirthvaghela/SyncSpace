import { Bell } from 'lucide-react';
import { useState } from 'react';
import { useCan } from '../../lib/can.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import { Preferences } from '../notifications/InboxPage.jsx';
import Page from '../shell/Page.jsx';
import { PasswordPanel, ProfilePanel, SessionsPanel } from './PersonalSettings.jsx';
import { OwnershipPanel, WorkspacePanel } from './WorkspaceSettings.jsx';

// Settings (Phase 4): one page for every role. Personal settings for everyone; the workspace's
// details for owners and admins; ownership for the owner. Notification preferences are the Inbox's
// own panel. Workspace deletion is not part of this page (not approved).
export default function SettingsPage() {
  const { workspace, role } = useWorkspaceStore();
  const canEditWorkspace = useCan('workspace:edit');
  const isOwner = useCan('workspace:transfer');
  const [sessionsVersion, setSessionsVersion] = useState(0); // a password change ends sessions
  return (
    <Page crumb={workspace?.name.split(' · ')[0] ?? 'SyncSpace'} page="Settings" title="Settings" viewOnly={role === 'viewer'}>
      <div className="grid gap-4 px-0 pb-6 lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          <h2 className="eyebrow px-2">Your account</h2>
          <ProfilePanel />
          <div className="grid gap-4 xl:grid-cols-2 xl:items-start">
            <PasswordPanel onChanged={() => setSessionsVersion((v) => v + 1)} />
            <SessionsPanel version={sessionsVersion} />
          </div>
          {canEditWorkspace && workspace && (
            <>
              <h2 className="eyebrow mt-2 px-2">Workspace</h2>
              <WorkspacePanel key={workspace.id} />
              {isOwner && <OwnershipPanel />}
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-4">
          <h2 className="eyebrow flex items-center gap-2 px-2"><Bell size={13} aria-hidden="true" />Notifications</h2>
          {workspace && <Preferences />}
        </div>
      </div>
    </Page>
  );
}
