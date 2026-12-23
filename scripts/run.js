// Call any connector function directly from the terminal, e.g.:
//   node --no-warnings scripts/run.js dailyDigest '{"date":"2026-11-27"}'
import * as db from '../server/spark-db.js';
import * as mac from '../server/spark-mac.js';
import * as insights from '../server/insights.js';
import * as files from '../server/files.js';
import * as line from '../server/imap.js';

const spark = { ...db, ...mac, ...insights, ...files, ...line };

const [fn, json] = process.argv.slice(2);
if (!fn || typeof spark[fn] !== 'function') {
  console.error('Usage: run.js <' + Object.keys(spark).filter((k) => typeof spark[k] === 'function').join('|') + '> [json-args]');
  process.exit(1);
}
console.log(JSON.stringify(await spark[fn](json ? JSON.parse(json) : {}), null, 1));
