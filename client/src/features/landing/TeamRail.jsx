import QRCode from 'qrcode';
import { useEffect, useRef, useState } from 'react';
import { TeamLanyardRail } from '../../components/ui/team-lanyard-rail.jsx';
import { TEAM } from './parts.jsx';

// The About page's team section: Team 3 on the lanyard rail (components/ui/team-lanyard-rail.jsx).
// Facts only, from the project's own records (CLAUDE.md, "Team Ownership"): each person's area and
// stack, and their GitHub account (a link and a QR code on the back of the badge). No photos exist
// in the project, so each badge shows the person's initials on their own colour, as in the app.

// The member colours (--user-1 … --user-5 in styles/tokens.css), for the portrait images.
const HEX = { 'var(--user-1)': '#FF7A45', 'var(--user-2)': '#EC4899', 'var(--user-3)': '#3B82F6', 'var(--user-4)': '#14B8A6', 'var(--user-5)': '#84CC16' };

const portrait = ({ initials, color }) => `data:image/svg+xml;utf8,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><rect width="120" height="120" fill="${HEX[color] ?? '#5A6382'}"/><text x="60" y="61" text-anchor="middle" dominant-baseline="middle" font-family="Archivo, Arial, sans-serif" font-size="44" font-weight="800" fill="#0B1020">${initials}</text></svg>`,
)}`;

// What each person owns in SyncSpace, in their area's own words (CLAUDE.md and the README).
const ABOUT = {
  'Tirth Vaghela': 'Leads the project and owns the Express API: accounts, sign-in, sessions, invitations and permissions.',
  'Mimansa Patle': 'Owns the MongoDB data model and search, and the test suites that check them.',
  'Priyanka Awachar': 'Owns the React interface: boards, cards, and drag and drop with mouse, touch or keyboard.',
  'Aadarsh Tripathi': 'Owns real-time: Socket.io board events, presence, and live notes built on Yjs.',
  'Manish Sunil Chaudhari': 'Owns deployment: the Docker images, Nginx, CI/CD pipelines and monitoring.',
};

// GitHub accounts: the repository's collaborators and invited members (Tirthvaghela/SyncSpace),
// each matched to the name on the profile; Priyanka's profile shows no name, so hers is matched by
// the invitation to this repository alone.
const GITHUB = {
  'Tirth Vaghela': 'Tirthvaghela',
  'Mimansa Patle': 'MimansaPatle',
  'Priyanka Awachar': 'priyanka-lernern',
  'Aadarsh Tripathi': 'Aadarsh025',
  'Manish Sunil Chaudhari': 'ManishSc',
};

// A scannable QR code of `url` as one SVG path. BitMatrix.get(row, col): row y, column x (the other
// way round draws it mirrored). Level L keeps it small enough to read off a badge on a screen.
function qrCodeFor(url, label) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'L' });
  let path = '';
  for (let y = 0; y < modules.size; y += 1) {
    for (let x = 0; x < modules.size; x += 1) if (modules.get(y, x)) path += `M${x} ${y}h1v1h-1z`;
  }
  return { path, size: modules.size, label };
}

const titleCase = (word) => word.split(/([\s/.-])/).map((p) => (p.length > 2 ? p[0] + p.slice(1).toLowerCase() : p)).join('');
const TAG_NAMES = { 'SOCKET.IO': 'Socket.io', 'DND-KIT': 'dnd-kit', 'CI/CD': 'CI/CD', JWT: 'JWT', YJS: 'Yjs', MONGODB: 'MongoDB', TIPTAP: 'TipTap' };

export const MEMBERS = TEAM.map((person, i) => ({
  id: person.initials.toLowerCase(),
  name: person.name,
  role: person.role,
  team: 'SyncSpace · Team 3',
  image: portrait(person),
  bio: ABOUT[person.name],
  // Two, so they fit on one row above the QR code.
  tags: person.stack.split(' · ').map((tag) => TAG_NAMES[tag] ?? titleCase(tag)).slice(0, 2),
  tone: i + 1,
  ...(GITHUB[person.name] && {
    links: [{ label: 'GitHub', href: `https://github.com/${GITHUB[person.name]}` }],
    qrCode: qrCodeFor(`https://github.com/${GITHUB[person.name]}`, `QR code: ${person.name} on GitHub`),
  }),
}));

const AUTOPLAY_MS = 3200;
// Larger badges than the component's default 124 px; it scales them down to fit narrower screens.
const BADGE_MAX_W = 184;

/**
 * The rail, flipping one badge after another only while it is on screen, and never again once the
 * visitor touches, clicks, focuses or uses a key in it. Reduced motion: the component never plays.
 */
export default function TeamRail() {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    // One call can carry several changes (hidden, then shown after a quick scroll): the last is current.
    const observer = new IntersectionObserver((entries) => setVisible(entries[entries.length - 1].isIntersecting), { threshold: 0.5 });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const stop = () => setTouched(true);
  return (
    <div ref={ref} onPointerDownCapture={stop} onKeyDownCapture={stop} onFocusCapture={stop}
      className="lanyard-theme overflow-hidden rounded-[36px] border border-white bg-surface pt-4 shadow-[0_24px_60px_rgba(75,50,195,.12)]">
      <TeamLanyardRail
        items={MEMBERS}
        caption="Move along the rail to meet someone, pull a badge down, or click it to flip it."
        codes={false}
        autoplay={visible && !touched}
        interval={AUTOPLAY_MS}
        maxBadgeWidth={BADGE_MAX_W}
      />
    </div>
  );
}
