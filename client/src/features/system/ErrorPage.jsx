import { useEffect } from 'react';
import { useRouteError } from 'react-router-dom';
import { Button, StateCard } from '../../components/ui/index.jsx';

// Shown by the router when a page throws while rendering.
export default function ErrorPage() {
  const error = useRouteError();
  useEffect(() => { console.error(error); }, [error]);
  return (
    <main className="flex min-h-dvh items-center p-4">
      <StateCard role="alert" title="Something went wrong" text="An unexpected error occurred."><Button onClick={() => window.location.assign('/home')}>Reload SyncSpace</Button></StateCard>
    </main>
  );
}
