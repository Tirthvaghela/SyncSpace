import axios from 'axios';

const baseURL = import.meta.env.VITE_API_URL;

if (!baseURL) {
  throw new Error('VITE_API_URL is not set. Copy client/.env.example to client/.env.');
}

// Every service in this folder should send its requests through this client.
export const apiClient = axios.create({
  baseURL,
  timeout: 10000,
  withCredentials: true,
});
