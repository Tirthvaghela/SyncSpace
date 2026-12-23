import { useEffect } from 'react';
import { RouterProvider } from 'react-router-dom';
import Announcer from '../components/Announcer.jsx';
import { useAuthStore } from '../stores/authStore.js';
import { router } from './router.jsx';

let started = false;

export default function Providers() {
  useEffect(() => {
    if (started) return; // StrictMode runs effects twice
    started = true;
    useAuthStore.getState().init();
  }, []);
  return (
    <>
      <RouterProvider router={router} />
      <Announcer />
    </>
  );
}
