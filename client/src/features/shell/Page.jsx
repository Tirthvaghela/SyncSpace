import TopBar from './TopBar.jsx';
import ConnectionBanner from './ConnectionBanner.jsx';

// Top bar, title row and a scrolling body. `fixed` pages manage their own scrolling.
export default function Page({ crumb, page, eyebrow, title, accent, actions, viewOnly, fixed, children }) {
  return (
    <>
      <TopBar crumb={crumb} page={page} viewOnly={viewOnly} />
      <main className={`flex min-h-0 flex-1 flex-col pb-20 lg:pb-0 ${fixed ? 'max-md:overflow-y-auto' : 'overflow-y-auto'}`}>
        {title && (
          <div className="flex flex-wrap items-end gap-x-6 gap-y-4 px-2 pt-5 pb-5">
            <div className="flex min-w-0 flex-1 basis-64 flex-col gap-2.5">
              {eyebrow && <span className="eyebrow flex items-center gap-2.5">{eyebrow}</span>}
              <h1 className="display page-title">{title}{accent !== undefined && <> <span className="font-accent text-link">{accent}</span></>}</h1>
            </div>
            {actions}
          </div>
        )}
        <ConnectionBanner />
        {children}
      </main>
    </>
  );
}
