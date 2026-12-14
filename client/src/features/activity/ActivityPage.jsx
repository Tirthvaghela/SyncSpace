import { Link } from 'react-router-dom';
import { Avatar, Panel, ScreenState, SectionTitle, Skeleton, StateCard } from '../../components/ui/index.jsx';
import { dayOf, longDate, stamp, todayISO, addDaysISO } from '../../lib/dates.js';
import { useResource } from '../../lib/useResource.js';
import { boardsApi } from '../../services/api/boards.js';
import { workspacesApi } from '../../services/api/workspaces.js';
import { useWorkspaceStore } from '../../stores/workspaceStore.js';
import Page from '../shell/Page.jsx';

// What happened recently on boards I may open (GET /api/activity: the latest 12 entries, as on
// Home), grouped by the local day, with links to the card and board.
function dayName(day) {
  const today = todayISO();
  if (day === today) return 'Today';
  if (day === addDaysISO(today, -1)) return 'Yesterday';
  return longDate(day);
}

export default function ActivityPage() {
  const { workspace, members, role } = useWorkspaceStore();
  const { status, data, error, reload } = useResource(async () => {
    const [activity, boards] = await Promise.all([workspacesApi.activity(), boardsApi.list()]);
    return { activity, boards: new Map(boards.map((b) => [b.id, b.name])) };
  }, [role]);
  const days = [];
  for (const entry of data?.activity ?? []) {
    const day = dayOf(entry.createdAt);
    if (days.at(-1)?.[0] !== day) days.push([day, []]);
    days.at(-1)[1].push(entry);
  }

  return (
    <Page crumb={workspace.name.split(' · ')[0]} page="Activity" title="Activity" viewOnly={role === 'viewer'}>
      <ScreenState status={status} error={error} onRetry={reload} skeleton={<Skeleton className="h-80" />}>
        {data && !data.activity.length && <StateCard title="Nothing has happened yet" text="Changes to cards on your boards will show here."><Link to="/boards" className="inline-flex min-h-11 items-center font-semibold text-link">Go to Boards</Link></StateCard>}
        {days.length > 0 && (
          <div className="flex flex-col gap-4 pb-4">
            {days.map(([day, entries]) => (
              <Panel key={day} className="flex flex-col gap-1 px-3">
                <SectionTitle className="px-2.5 pb-1.5">{dayName(day)}</SectionTitle>
                <ul aria-label={dayName(day)} className="flex flex-col">
                  {entries.map((entry) => {
                    const who = members.find((m) => m.id === entry.userId);
                    const board = data.boards.get(entry.boardId);
                    return (
                      <li key={entry.id} className="flex items-start gap-3 rounded-xl px-2.5 py-2">
                        {who ? <Avatar user={who} size={30} /> : <span className="size-[30px] shrink-0 rounded-full bg-sunken" />}
                        <div className="min-w-0 flex-1">
                          <p className="text-[14px] text-text2"><b className="text-ink">{who?.name ?? 'Someone'}</b> {entry.text}</p>
                          <p className="flex flex-wrap gap-x-3 text-[12.5px] text-muted">
                            <span>{stamp(entry.createdAt)}</span>
                            {board && <Link to={`/b/${entry.boardId}`} className="font-semibold text-link">{board}</Link>}
                            {board && entry.cardId && <Link to={`/b/${entry.boardId}/c/${entry.cardId}`} className="font-mono text-link">{entry.cardId}</Link>}
                          </p>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </Panel>
            ))}
            <p className="px-2 text-[13px] text-muted">Showing the latest {data.activity.length} changes.</p>
          </div>
        )}
      </ScreenState>
    </Page>
  );
}
