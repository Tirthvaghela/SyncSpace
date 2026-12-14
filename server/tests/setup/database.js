import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../../src/config/database.js';
import * as models from '../../src/models/index.js';

// A throwaway MongoDB per test file, in memory on this machine. The first run downloads the
// MongoDB binary into the user cache, outside the project.
export async function createTestDatabaseServer() {
  const server = await MongoMemoryServer.create();
  // Belt and braces: never let these tests reach a real database.
  const { hostname } = new URL(server.getUri());
  if (!['127.0.0.1', 'localhost'].includes(hostname)) {
    await server.stop();
    throw new Error(`Refusing to test against ${hostname}`);
  }
  return server;
}

export function useTestDatabase() {
  let server;

  beforeAll(async () => {
    server = await createTestDatabaseServer();
    await connectDatabase(server.getUri('syncspace-test'));
    await Promise.all(Object.values(models).map((model) => model.init()));
  }, 180_000);

  afterEach(async () => {
    await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  });

  afterAll(async () => {
    await disconnectDatabase();
    await server?.stop();
  });
}

export const id = () => new mongoose.Types.ObjectId();
export const PASSWORD_HASH = `$2b$12$${'a'.repeat(53)}`; // shaped like bcrypt output; not a real password

// Resolves with the validation errors by path, or {} when valid.
export async function invalidPaths(doc) {
  try {
    await doc.validate();
    return {};
  } catch (error) {
    return Object.fromEntries(Object.entries(error.errors ?? {}).map(([path, e]) => [path, e.kind]));
  }
}

export async function indexes(model) {
  return (await model.collection.indexes()).map(({ key, unique, expireAfterSeconds, partialFilterExpression }) => ({
    key, unique: Boolean(unique), expireAfterSeconds, partialFilterExpression,
  }));
}
