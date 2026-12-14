// One-off: list or create the text indexes search needs (src/jobs/searchIndexes.js).
//
//   node src/jobs/createSearchIndexes.js --dry-run   # lists present, missing and different; writes nothing
//   node src/jobs/createSearchIndexes.js --write     # creates only the missing ones
//
// Uses MONGODB_URI as the server does (server/.env or the environment). Run it on a copy or
// staging first; on the shared development or production database only with the database
// owner's agreement (Mimansa) and, for production, the deployment owner's (Manish). Building a
// text index reads the whole collection; on a large one, run it at a quiet time. Prints the
// database name and index names only, never the connection string or any content.
import mongoose from 'mongoose';
import '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { searchIndexPlan } from './searchIndexes.js';

const dryRun = process.argv.includes('--dry-run');
if (!dryRun && !process.argv.includes('--write')) {
  console.error('Say --dry-run to list the indexes, or --write to create the missing ones.');
  process.exit(1);
}
// Mongoose would otherwise build every declared index as soon as it connects, dry run or not.
mongoose.set('autoIndex', false);
mongoose.set('autoCreate', false);

try {
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name}${dryRun ? ' (dry run: nothing is written)' : ''}`);
  for (const { collection, name, status } of await searchIndexPlan({ write: !dryRun })) console.log(`${collection}.${name}: ${status}`);
} catch (error) {
  console.error(`Index check failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await disconnectDatabase().catch(() => {});
}
