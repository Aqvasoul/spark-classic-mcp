// Smoke test: runs every read function against the real Spark database (via a snapshot copy).
// Prints only counts and structure, never email contents.
import * as spark from '../server/spark-db.js';
import * as insights from '../server/insights.js';
import * as files from '../server/files.js';

const t0 = Date.now();
console.log('status:', JSON.stringify(spark.status()));
const accts = spark.listAccounts();
console.log('accounts:', accts.length, '→', accts.map((a) => `${a.messages} msgs / ${a.unread} unread`).join(' | '));
const folders = spark.listFolders();
console.log('folders:', folders.length);
const recent = spark.search({ limit: 3 });
console.log('recent: total', recent.total, 'fields', Object.keys(recent.messages[0] || {}).join(','));
if (accts[0]) console.log('first account INBOX:', spark.search({ folder: 'INBOX', account: String(accts[0].id), limit: 1 }).total);
console.log('full-text "invoice":', spark.search({ query: 'invoice', limit: 1 }).total);
const today = new Date().toLocaleDateString('sv-SE');
console.log('digest today:', JSON.stringify(spark.dailyDigest({ date: today }).totals));
if (recent.messages[0]) {
  const e = spark.getEmail({ id: recent.messages[0].id });
  console.log('getEmail: bodySource =', e.bodySource, '| bodyLen =', e.body.length, '| files =', e.attachmentFiles.length);
  const th = spark.getThread({ id: recent.messages[0].id });
  console.log('getThread: count =', th.count ?? th.messages.length);
}
try { spark.search({ folder: 'NoSuchFolderXYZ' }); } catch (e) { console.log('bad folder → error OK'); }
const w = insights.waiting({ days: 30 });
console.log('waiting: you owe', w.youHaveNotAnswered.people, '| they owe', w.noAnswerToYou.total);
console.log('dates found:', insights.findDates({ days: 30 }).found);
console.log('watch (peek): new', insights.watchCheck({ peek: true }).new);
const att = await files.searchAttachments({ text: 'invoice' });
console.log('attachments: inside', att.foundInside, '| by name', att.foundByName, '| searched', att.searchedFiles);
console.log(`timing: ${Date.now() - t0} ms`);
