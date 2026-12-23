// npm test: checks the connector against a made-up mailbox. Needs neither Spark nor a real account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeSpark } from './fake-spark.js';

const fake = fakeSpark();
const db = await import('../server/spark-db.js');
const insights = await import('../server/insights.js');
const files = await import('../server/files.js');
const store = await import('../server/store.js');
const { template } = await import('../server/spark-mac.js');
const { providerOf, needsOAuth } = await import('../server/providers.js');
const { decodeFolder, storePassword } = await import('../server/imap.js');
test.after(() => fs.rmSync(fake.home, { recursive: true, force: true }));

test('status: database is readable and has the expected structure', () => {
  const s = db.status();
  assert.equal(s.ok, true, s.problems.join('; '));
  assert.equal(s.messages, 7);
});

test('the original database is never changed', () => {
  assert.throws(() => db.getDb().exec("UPDATE messages SET subject = 'x'"), /readonly|query_only/i);
});

test('search by word, sender and attachment', () => {
  assert.deepEqual(db.search({ query: 'chairs' }).messages.map((m) => m.id), [1]);
  assert.deepEqual(db.search({ from: 'lucas', hasAttachments: true }).messages.map((m) => m.id), [7, 2]);
  assert.throws(() => db.search({ folder: 'NoSuchFolder' }), /No folder/);
  assert.throws(() => db.search({ after: '31.12.2026' }), /YYYY-MM-DD/);
});

test('email text is clean: scripts are dropped', () => {
  const e = db.getEmail({ id: 2 });
  assert.match(e.body, /The order is ready/);
  assert.doesNotMatch(e.body, /bad\(\)|<div>/);
  assert.equal(e.attachmentFiles[0].name, 'order.txt');
});

test('digest separates people, newsletters and cold offers, and ignores drafts', () => {
  const day = new Date(Date.now() - 5 * 60000).toLocaleDateString('sv-SE');
  const { accounts } = db.dailyDigest({ date: day });
  const sum = (group) => Object.values(accounts).flatMap((a) => a[group].map((m) => m.id));
  assert.ok(sum('personal').includes(2));
  assert.deepEqual(sum('coldOffers'), [3]);
  assert.deepEqual(sum('newsletters'), [4]);
  assert.ok(!sum('sentByYou').includes(5));
});

test('unanswered mail: who waits for you and who owes you', () => {
  const w = insights.waiting({ days: 30 });
  assert.ok(w.youHaveNotAnswered.items.some((x) => x.email === 'lucas@shop.example'));
  assert.deepEqual(w.noAnswerToYou.items.map((x) => x.id), [6]); // Lucas answered, Boris did not
});

test('own words for "expects an answer" and "robot" come from the settings', () => {
  store.saveConfig({ ...store.loadConfig(), autoSenders: ['shop.example'] });
  assert.equal(insights.waiting({ days: 30 }).youHaveNotAnswered.people, 0);
  store.saveConfig({ ...store.loadConfig(), autoSenders: [] });
});

test('address book forgives spelling and alphabet', () => {
  for (const name of ['david smith', 'Devid Smit', 'Дэвид Смит']) {
    const r = insights.findContact({ name });
    assert.equal((r.contacts || r)[0].email, 'david.smith@example.org', name);
  }
});

test('dates in emails become calendar candidates', () => {
  const hit = insights.findDates({ days: 14 }).dates.find((x) => x.emailId === 2);
  assert.equal(hit.date, fake.visitDate);
  assert.equal(hit.time, '10:30');
});

test('watch list reports a new email once', () => {
  insights.watchList({ action: 'add', who: 'shop.example', label: 'Shop' });
  assert.deepEqual(insights.watchCheck().messages.map((m) => m.id), [2, 7]);
  assert.equal(insights.watchCheck().new, 0);
});

test('batch saving: equal names are kept apart, a second run adds nothing', async () => {
  const run = () => files.saveBatch({ from: 'lucas', destination: '~/Orders' });
  assert.equal((await run()).saved.length, 2);
  const again = await run();
  assert.deepEqual([again.saved.length, again.alreadyThere], [0, 2]);
  const texts = fs.readdirSync(path.join(fake.home, 'Orders')).map((f) => fs.readFileSync(path.join(fake.home, 'Orders', f), 'utf8')).sort();
  assert.deepEqual(texts, ['five pine tables', 'twenty oak chairs']);
  await assert.rejects(files.saveBatch({ destination: '~/Orders' }), /at least one filter/);
});

test('files are saved only in sensible places', () => {
  for (const bad of ['/etc', '~/Library/Mail', '~/.ssh', '~/../other']) assert.throws(() => db.resolveDestination(bad), undefined, bad);
  assert.equal(db.resolveDestination('~/Documents'), path.join(fake.home, 'Documents'));
});

test('Google Drive folder is found in any language', () => {
  const root = path.join(fake.home, 'Library/CloudStorage/GoogleDrive-me@example.com/Meine Ablage');
  fs.mkdirSync(root, { recursive: true });
  assert.equal(db.resolveDestination('drive:Work/Orders'), path.join(root, 'Work/Orders'));
  assert.throws(() => db.resolveDestination('drive:../../x'), /inside Google Drive/);
});

test('template picks the newest file and warns when it is old', async () => {
  const dir = path.join(fake.home, 'Reports'); fs.mkdirSync(dir);
  for (const [name, days] of [['Report 1.txt', 30], ['Report 2.txt', 10]]) {
    fs.writeFileSync(path.join(dir, name), name);
    const t = Date.now() / 1000 - days * 86400; fs.utimesSync(path.join(dir, name), t, t);
  }
  await template({ action: 'save', name: 'Weekly', to: 'lucas@shop.example', subject: '{fileName}', folder: '~/Reports', filePattern: 'Report*.txt' });
  const p = await template({ action: 'use', name: 'weekly', preview: true });
  assert.equal(p.subject, 'Report 2');
  assert.match(p.warnings.join(), /10 days ago/);
});

test('mail providers for the direct line', () => {
  assert.equal(providerOf('imap.gmail.com').name, 'Google');
  assert.match(providerOf('imap.zoho.eu').page({ host: 'imap.zoho.eu' }), /zoho\.eu/);
  assert.ok(providerOf('imap.mail.me.com').format.test('abcd-efgh-ijkl-mnop'));
  assert.ok(providerOf('imap.example.com').format.test('s0me!code'));
  assert.ok(needsOAuth('outlook.office365.com'));
  assert.equal(decodeFolder('&BCcENQRABD0EPgQyBDgEOgQ4-'), 'Черновики');
  assert.throws(() => storePassword('me@example.com', 'has"quote99'), /cannot be stored/);
});
