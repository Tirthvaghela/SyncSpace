import './backdrop.css';

// The SyncSpace background: soft colour light with thin lines drifting across it. Behind the
// log-in pages (with features/auth/auth.css's moving mesh), the public pages, and the signed-in
// app (AppBackdrop, light or dark with the app's theme). Decoration only.

// Gentle waves across the whole screen; each one drifts at its own speed.
const LINES = Array.from({ length: 10 }, (_, i) => ({
  d: `M-60 ${80 + i * 70} C 260 ${-20 + i * 76}, 560 ${300 + i * 44}, 900 ${140 + i * 64} S 1400 ${60 + i * 72}, 1700 ${190 + i * 58}`,
  opacity: 0.10 + (i % 4) * 0.05,
  duration: 18 + i * 2.5,
}));

export function BackdropLines() {
  return (
    <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full" viewBox="0 0 1600 900" preserveAspectRatio="xMidYMid slice" fill="none">
      {LINES.map((line, i) => (
        <path key={i} d={line.d} stroke="#7C5CFF" strokeWidth="1.2" strokeOpacity={line.opacity} className="backdrop-line" style={{ animationDuration: `${line.duration}s` }} />
      ))}
    </svg>
  );
}

// The signed-in app's background, fixed behind every page. The colour light stays still here
// (only the lines move): a full-screen moving gradient would repaint the whole screen every frame
// under busy boards.
export function AppBackdrop() {
  return (
    <div aria-hidden="true" data-backdrop className="app-mesh pointer-events-none fixed inset-0 -z-10">
      <BackdropLines />
    </div>
  );
}
