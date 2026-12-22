import { useEffect, useState } from 'react';
import { onAnnounce } from '../lib/announce.js';

export default function Announcer() {
  const [message, setMessage] = useState('');
  useEffect(() => onAnnounce(setMessage), []);
  return <div aria-live="assertive" className="sr-only" data-testid="announcer">{message}</div>;
}
