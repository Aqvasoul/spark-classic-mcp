// A made-up Spark database for tests. All people, companies and domains here are invented (example.* never belongs to anyone).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOUR = 3600; const DAY = 24 * HOUR;

/** Creates a temporary home folder with a fake Spark in it and points this process to it. Call before importing server files. */
export function fakeSpark() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spark-test-')));
  process.env.HOME = home;
  process.env.SPARK_CONNECTOR_HOME = path.join(home, 'settings');
  const dir = path.join(home, 'Library/Group Containers/3L68KQB4HG.group.com.readdle.smartemail/databases');
  fs.mkdirSync(dir, { recursive: true });

  const db = new DatabaseSync(path.join(dir, 'messages.sqlite'));
  db.exec(`CREATE TABLE accounts(pk INTEGER, accountType INTEGER, accountTitle TEXT, orderNumber INTEGER, additionalInfo TEXT);
    CREATE TABLE folders(pk INTEGER, accountPk INTEGER, folderName TEXT, folderPath TEXT, imapPath TEXT, imapFlags INTEGER, imapLastSyncUidValidity INTEGER);
    CREATE TABLE messages(pk INTEGER PRIMARY KEY, accountPk INTEGER, receivedDate INTEGER, messageFrom TEXT, messageTo TEXT, messageCc TEXT, messageBcc TEXT,
      messageReplayTo TEXT, subject TEXT, shortBody TEXT, unseen INTEGER DEFAULT 0, starred INTEGER DEFAULT 0, inTrash INTEGER DEFAULT 0, inSent INTEGER DEFAULT 0,
      inDrafts INTEGER DEFAULT 0, inInbox INTEGER DEFAULT 1, numberOfFileAttachments INTEGER DEFAULT 0, conversationPk INTEGER, messageId TEXT, inReplyTo TEXT,
      messageReferences TEXT, gmailMessageId INTEGER, category INTEGER DEFAULT 1);
    CREATE TABLE messageFoldersInfo(messagePk INTEGER, folderPk INTEGER, messageImapUID INTEGER);
    CREATE TABLE messageAttachment(pk INTEGER PRIMARY KEY, messagePk INTEGER, attachmentName TEXT, attachmentMIMEType TEXT, attachmentSize INTEGER,
      attachmentURL TEXT, attachmentId TEXT, attachmentContentId TEXT);
    CREATE TABLE contacts(name TEXT, email TEXT);`);
  const fts = new DatabaseSync(path.join(dir, 'search_fts5.sqlite'));
  fts.exec('CREATE VIRTUAL TABLE messagesfts USING fts5(messagePk, messageFrom, messageTo, subject, searchBody, additionalText)');
  const cache = new DatabaseSync(path.join(dir, 'cache.sqlite'));
  cache.exec('CREATE TABLE messageBodyHtml(messagePk INTEGER, data BLOB)');

  const me = 'me@example.com';
  db.prepare('INSERT INTO accounts VALUES(1, 0, ?, 0, ?)').run('Work', JSON.stringify({ accountAddress: me, mailServer: 'imap.example.com:993' }));
  db.prepare('INSERT INTO folders VALUES(1, 1, ?, ?, ?, 0, 1)').run('INBOX', 'INBOX', 'INBOX');
  db.prepare('INSERT INTO contacts VALUES(?, ?)').run('David Smith', 'david.smith@example.org');

  const now = Math.floor(Date.now() / 1000);
  const soon = new Date(Date.now() + 20 * DAY * 1000);
  const visit = `${soon.getDate()} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][soon.getMonth()]} ${soon.getFullYear()}`;

  const add = (m) => {
    db.prepare(`INSERT INTO messages(pk, accountPk, receivedDate, messageFrom, messageTo, subject, shortBody, unseen, inSent, inDrafts, numberOfFileAttachments,
      conversationPk, messageId, category) VALUES(?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.id, m.ts, m.from, m.to ?? me, m.subject, m.text.slice(0, 80), m.unread ? 1 : 0, m.sent ? 1 : 0, m.draft ? 1 : 0, m.files?.length || 0,
        m.thread ?? m.id, `m${m.id}@example.net`, m.category ?? 1);
    db.prepare('INSERT INTO messageFoldersInfo VALUES(?, 1, ?)').run(m.id, 100 + m.id);
    fts.prepare('INSERT INTO messagesfts VALUES(?, ?, ?, ?, ?, ?)').run(String(m.id), m.from, m.to ?? me, m.subject, m.text.toLowerCase(), '');
    cache.prepare('INSERT INTO messageBodyHtml VALUES(?, ?)').run(m.id, Buffer.from(`<div>${m.text.replace(/\n/g, '<br>')}</div><script>bad()</script>`));
    for (const [i, f] of (m.files || []).entries()) {
      const p = path.join(dir, 'messagesData/1', String(m.id), f.name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, f.data);
      db.prepare('INSERT INTO messageAttachment(messagePk, attachmentName, attachmentMIMEType, attachmentSize, attachmentURL, attachmentId) VALUES(?, ?, ?, ?, ?, ?)')
        .run(m.id, f.name, 'text/plain', f.data.length, 'file://' + encodeURI(p), String(i + 2));
    }
  };
  const minute = 60;
  add({ id: 1, ts: now - 10 * DAY, from: 'Me <me@example.com>', to: 'Lucas Bell <lucas@shop.example>', subject: 'Order', text: 'Hello Lucas, could you send me the price of 20 chairs?', sent: true });
  add({ id: 2, ts: now - 5 * minute, from: 'Lucas Bell <lucas@shop.example>', subject: 'Order 1001', text: `The order is ready. Could you confirm the delivery on ${visit} at 10:30?`, unread: true,
    files: [{ name: 'order.txt', data: 'twenty oak chairs' }] });
  add({ id: 3, ts: now - 4 * minute, from: 'Growth Team <sales@rank.example>', subject: 'First page of Google', text: 'We offer SEO and backlinks for your website. Reply for our packages and pricing.' });
  add({ id: 4, ts: now - 3 * minute, from: 'Weekly News <newsletter@news.example>', subject: 'This week', text: 'Five stories to read.', category: 3 });
  add({ id: 5, ts: now - 2 * minute, from: 'Me <me@example.com>', to: 'x@shop.example', subject: 'Unfinished', text: 'draft text', sent: true, draft: true });
  add({ id: 6, ts: now - 9 * DAY, from: 'Me <me@example.com>', to: 'Boris Lee <boris@build.example>', subject: 'Roof', text: 'Hi Boris, can you tell me when the roof will be finished?', sent: true });
  add({ id: 7, ts: now - minute, from: 'Lucas Bell <lucas@shop.example>', subject: 'Order 1002', text: 'Second order attached.', files: [{ name: 'order.txt', data: 'five pine tables' }] });
  db.close(); fts.close(); cache.close();
  return { home, dir, me, visitDate: soon.toLocaleDateString('sv-SE') };
}
