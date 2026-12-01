import { useEffect } from 'react';
import { useRouteError } from 'react-router-dom';

// Shown by the router when a page throws while rendering.
export default function ErrorPage() {
  const error = useRouteError();

  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-4 text-center">
      <h1 className="text-3xl font-bold">Something went wrong</h1>
      <p className="mt-4 text-slate-600">An unexpected error occurred.</p>
      <a href="/" className="mt-6 font-medium text-indigo-600 hover:underline">
        Reload SyncSpace
      </a>
    </main>
  );
}
