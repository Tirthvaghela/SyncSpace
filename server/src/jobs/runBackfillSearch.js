// One-off: fill the search fields on existing data (src/jobs/backfillSearchFields.js).
//
//   node src/jobs/runBackfillSearch.js --dry-run     # counts only, writes nothing
//   node src/jobs/runBackfillSearch.js --write       # fills the fields
//
// Uses MONGODB_URI as the server does (server/.env or the environment). Run it on a copy or
// staging first; on the shared development or production database only with the database
// owner's agreement (Mimansa) and, for production, the deployment owner's (Manish). Prints the
// database name and counts, never the connection string or any content. Then let the server
// build the text indexes (it does on start), and only then rely on search for old data.
import mongoose from 'mongoose';
import '../config/env.js';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { backfillSearchFields } from './backfillSearchFields.js';

const dryRun = process.argv.includes('--dry-run');
if (!dryRun && !process.argv.includes('--write')) {
  console.error('Say --dry-run to count, or --write to fill the fields.');
  process.exit(1);
}

try {
  await connectDatabase();
  console.log(`Database: ${mongoose.connection.name}${dryRun ? ' (dry run: nothing is written)' : ''}`);
  console.log(JSON.stringify(await backfillSearchFields({ dryRun }), null, 2));
} catch (error) {
  console.error(`Backfill failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  await disconnectDatabase().catch(() => {});
}
