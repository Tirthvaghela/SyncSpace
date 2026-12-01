import { Link } from 'react-router-dom';

export default function NotFoundPage() {
  return (
    <section className="my-auto">
      <p className="font-semibold text-indigo-600">404</p>
      <h1 className="mt-2 text-3xl font-bold">Page not found</h1>
      <p className="mt-4 text-slate-600">The page you are looking for does not exist.</p>
      <Link to="/" className="mt-6 inline-block font-medium text-indigo-600 hover:underline">
        Back to home
      </Link>
    </section>
  );
}
