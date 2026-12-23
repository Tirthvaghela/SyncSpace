import { jest } from '@jest/globals';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase, isDatabaseConnected, readDatabaseUri } from '../../src/config/database.js';
import * as models from '../../src/models/index.js';
import { useTestDatabase } from '../setup/database.js';

describe('database configuration', () => {
  test('tests never see the MONGODB_URI from server/.env', () => {
    expect(process.env.MONGODB_URI).toBe('');
  });

  test('importing the models does not connect', () => {
    expect(Object.keys(models)).toHaveLength(23); // DueReminder (Phase 18); Note, NoteUpdate, NoteSnapshot (notes); Attachment; QrLoginSession (QR sign-in); BoardView (saved views)
    expect(mongoose.connection.readyState).toBe(0);
  });

  test.each([
    [undefined, 'MONGODB_URI is not set'],
    ['', 'MONGODB_URI is not set'],
    ['not a uri', 'not a valid MongoDB connection string'],
    ['http://example.com/db', 'must start with mongodb:// or mongodb+srv://'],
    ['postgres://user:pw@db.example.com/x', 'must start with mongodb:// or mongodb+srv://'],
  ])('refuses %p', (value, message) => {
    expect(() => readDatabaseUri(value)).toThrow(message);
  });

  test.each(['mongodb://127.0.0.1:27017/syncspace', 'mongodb+srv://user:secret@cluster0.example.net/syncspace?retryWrites=true'])('accepts %s', (value) => {
    expect(readDatabaseUri(value)).toBe(value);
  });

  test('reports an unreachable server without leaking the connection string', async () => {
    const secret = 'super-secret-password';
    const attempt = connectDatabase(`mongodb://user:${secret}@127.0.0.1:1/x?serverSelectionTimeoutMS=500`);
    await expect(attempt).rejects.toThrow('Could not connect to MongoDB');
    await expect(attempt).rejects.not.toThrow(secret);
    await disconnectDatabase();
    expect(isDatabaseConnected()).toBe(false);
  }, 20_000);

  test('does not report a disconnection when no connection was ever made', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(connectDatabase('mongodb://127.0.0.1:1/x?serverSelectionTimeoutMS=300')).rejects.toThrow('Could not connect');
      await disconnectDatabase();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  }, 20_000);
});

describe('database connection', () => {
  useTestDatabase();

  test('connects once and can disconnect cleanly', async () => {
    expect(isDatabaseConnected()).toBe(true);
    const again = await connectDatabase(mongoose.connection.getClient().options.hosts.map((h) => `mongodb://${h}/syncspace-test`)[0]);
    expect(again).toBe(mongoose.connection);
  });
});

describe('losing an open connection', () => {
  useTestDatabase();

  test('is reported once', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Mongoose emits this when an open connection drops; a real outage takes 10 s or more.
      mongoose.connection.emit('disconnected');
      mongoose.connection.emit('disconnected');
      expect(warn.mock.calls).toEqual([['MongoDB disconnected']]);
    } finally {
      mongoose.connection.emit('connected'); // the connection itself is still open
      warn.mockRestore();
    }
  });
});
