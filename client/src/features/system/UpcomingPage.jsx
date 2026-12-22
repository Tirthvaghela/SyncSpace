import { PreviewBadge, StateCard } from '../../components/ui/index.jsx';
import Page from '../shell/Page.jsx';

export default function UpcomingPage({ title }) {
  return (
    <Page crumb="SyncSpace" page={title} title={title} actions={<PreviewBadge />}>
      <StateCard title="Not built yet" text={`${title} is part of a later build step.`} />
    </Page>
  );
}
