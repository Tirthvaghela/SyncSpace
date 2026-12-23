import mongoose from 'mongoose';
import { logger } from '../utils/logger.js';

const SCHEMES = ['mongodb:', 'mongodb+srv:'];
let listening = false;
let closing = false; // a disconnect we asked for is not worth a warning
let connected = false; // a connection that never opened cannot be lost

// Checked only when a connection is actually needed, so the app and its tests can run
// without a database.
export function readDatabaseUri(value = process.env.MONGODB_URI) {
  const hint = 'Set MONGODB_URI in server/.env. See server/.env.example.';
  if (!value) {
    throw new Error(`MONGODB_URI is not set. ${hint}`);
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`MONGODB_URI is not a valid MongoDB connection string. ${hint}`);
  }
  if (!SCHEMES.includes(url.protocol) || !url.hostname) {
    throw new Error(`MONGODB_URI must start with mongodb:// or mongodb+srv://. ${hint}`);
  }
  return value;
}

function listenOnce() {
  if (listening) return;
  listening = true;
  // Never log the connection string: it usually contains the password.
  mongoose.connection.on('error', (error) => logger.error('db.error', `MongoDB error: ${error.message}`));
  mongoose.connection.on('connected', () => { connected = true; });
  mongoose.connection.on('disconnected', () => {
    if (connected && !closing) logger.warn('db.disconnected', 'MongoDB disconnected');
    connected = false;
  });
  mongoose.connection.on('reconnected', () => logger.info('db.reconnected', 'MongoDB reconnected'));
}

export async function connectDatabase(uri = process.env.MONGODB_URI) {
  const checked = readDatabaseUri(uri);
  if (mongoose.connection.readyState === 1) return mongoose.connection;
  listenOnce();
  mongoose.set('strictQuery', true);
  try {
    await mongoose.connect(checked, { serverSelectionTimeoutMS: 10_000 });
  } catch (error) {
    throw new Error(`Could not connect to MongoDB: ${error.message}`, { cause: error });
  }
  return mongoose.connection;
}

export async function disconnectDatabase() {
  if (mongoose.connection.readyState === 0) return;
  closing = true;
  try {
    await mongoose.disconnect();
  } finally {
    closing = false;
  }
}

export const isDatabaseConnected = () => mongoose.connection.readyState === 1;
