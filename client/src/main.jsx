import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import Providers from './app/providers.jsx';
import './styles/globals.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <Providers />
  </StrictMode>,
);
