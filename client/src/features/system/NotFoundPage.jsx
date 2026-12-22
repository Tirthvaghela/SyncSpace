import { Link } from 'react-router-dom';
import { StateCard } from '../../components/ui/index.jsx';
import Page from '../shell/Page.jsx';

export default function NotFoundPage() {
  return (
    <Page crumb="SyncSpace" page="Not found" title="Page" accent="not found">
      <StateCard title="404" text="The page you are looking for does not exist."><Link to="/home" className="inline-flex min-h-11 items-center font-semibold text-link">Go to Home</Link></StateCard>
    </Page>
  );
}
