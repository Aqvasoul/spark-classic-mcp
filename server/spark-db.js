// Read-only access to the Spark Classic (Readdle) local database on macOS.
// Golden rule: the original Spark files are NEVER opened by SQLite.
// We copy them into a private temp folder and query the copy.

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SPARK_DIR = path.join(
  os.homedir(),
  'Library/Group Containers/3L68KQB4HG.group.com.readdle.smartemail/databases'
);
// One private snapshot folder per process: several connector processes (Claude, tests) must never
// delete each other's files. Folders of finished processes are cleaned up automatically.
const SNAP_ROOT = path.join(os.tmpdir(), 'spark-connector');
const SNAP_DIR = path.join(SNAP_ROOT, String(process.pid));

function cleanupStaleSnapshots() {
  let entries = [];
  try { entries = fs.readdirSync(SNAP_ROOT); } catch { return; }
  for (const name of entries) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid === process.pid) continue;
    let alive = true;
    try { process.kill(pid, 0); } catch (e) { alive = e.code === 'EPERM'; }
    if (!alive) fs.rmSync(path.join(SNAP_ROOT, name), { recursive: true, force: true });
  }
}
process.on('exit', () => { try { fs.rmSync(SNAP_DIR, { recursive: true, force: true }); } catch {} });
let cleaned = false;
const DBS = ['messages', 'search_fts5', 'cache']; // cache = original email HTML
const EXTS = ['.sqlite', '.sqlite-wal', '.sqlite-shm'];

// Columns the connector relies on. If a Spark update renames them, spark_status reports it.
const REQUIRED = {
  accounts: ['pk', 'accountType', 'accountTitle'],
  folders: ['pk', 'accountPk', 'folderName', 'folderPath'],
  messages: ['pk', 'accountPk', 'receivedDate', 'messageFrom', 'messageTo', 'messageCc', 'subject',
    'shortBody', 'unseen', 'starred', 'inTrash', 'numberOfFileAttachments', 'conversationPk'],
  messageFoldersInfo: ['messagePk', 'folderPk'],
  messageAttachment: ['messagePk', 'attachmentName', 'attachmentMIMEType', 'attachmentSize'],
};

export class SparkAccessError extends Error {}

function accessMessage() {
  let exe = process.execPath;
  try { exe = fs.realpathSync(exe); } catch {}
  return 'No access to the Spark database. Give Full Disk Access to ' + exe +
    ' (System Settings > Privacy & Security > Full Disk Access) and restart Claude. ' +
    'If it worked before, Node was probably upgraded (brew upgrade) and needs the permission again.';
}

function sourceStamp() {
  const parts = [];
  for (const name of DBS) {
    for (const ext of EXTS.slice(0, 2)) {
      try {
        const s = fs.statSync(path.join(SPARK_DIR, name + ext));
        parts.push(`${s.mtimeMs}:${s.size}`);
      } catch (e) {
        if (e.code === 'EPERM' || e.code === 'EACCES') throw new SparkAccessError(accessMessage());
        if (e.code === 'ENOENT' && ext === '.sqlite' && name === 'messages') {
          throw new Error(`Spark database not found (${name}.sqlite). Is Spark Classic installed, and has it been opened at least once? The newer Spark Desktop is a different app and is not supported.`);
        }
        parts.push('none');
      }
    }
  }
  return parts.join('|');
}

let db = null;
let stamp = '';
let snapshotAt = null;

function copySnapshot() {
  if (!cleaned) { cleanupStaleSnapshots(); cleaned = true; }
  fs.mkdirSync(SNAP_ROOT, { recursive: true, mode: 0o700 });
  fs.rmSync(SNAP_DIR, { recursive: true, force: true });
  fs.mkdirSync(SNAP_DIR, { recursive: true, mode: 0o700 });
  for (const name of DBS) {
    for (const ext of EXTS) {
      const src = path.join(SPARK_DIR, name + ext);
      try {
        // APFS clone: instant, copy-on-write, no extra disk space; falls back to a normal copy.
        fs.copyFileSync(src, path.join(SNAP_DIR, name + ext), fs.constants.COPYFILE_FICLONE);
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        if (e.code === 'EPERM' || e.code === 'EACCES') throw new SparkAccessError(accessMessage());
        throw e;
      }
    }
  }
}

/** Returns an open connection to a fresh copy of the Spark database. */
export function getDb() {
  let st = sourceStamp();
  if (db && st === stamp) return db;
  if (db) { try { db.close(); } catch {} db = null; }

  // Spark may write while we copy: repeat until the source is unchanged across the copy.
  for (let attempt = 0; attempt < 3; attempt++) {
    copySnapshot();
    const after = sourceStamp();
    if (after === st) break;
    st = after;
  }
  const d = new DatabaseSync(path.join(SNAP_DIR, 'messages.sqlite'));
  const fts = path.join(SNAP_DIR, 'search_fts5.sqlite');
  if (fs.existsSync(fts)) d.exec(`ATTACH DATABASE '${fts.replace(/'/g, "''")}' AS s`);
  const cache = path.join(SNAP_DIR, 'cache.sqlite');
  if (fs.existsSync(cache)) d.exec(`ATTACH DATABASE '${cache.replace(/'/g, "''")}' AS c`);
  d.exec('PRAGMA query_only = ON');
  db = d; stamp = st; snapshotAt = new Date();
  return db;
}

// ---------- helpers ----------

export const fmtDate = (sec) => (sec ? new Date(sec * 1000).toLocaleString('sv-SE').slice(0, 16) : null);

export function parseDay(s, endOfDay = false) {
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) throw new Error(`The date must look like YYYY-MM-DD, got: ${s}`);
  const d = new Date(+m[1], +m[2] - 1, +m[3], endOfDay ? 23 : 0, endOfDay ? 59 : 0, endOfDay ? 59 : 0);
  return Math.floor(d.getTime() / 1000);
}

function ftsQuery(q) {
  const terms = q.match(/[\p{L}\p{N}@._'-]+/gu) || [];
  return terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(' AND ');
}

const hasDb = (d, name) => d.prepare('SELECT count(*) c FROM pragma_database_list WHERE name = ?').get(name).c > 0;
export const hasFts = (d) => hasDb(d, 's');

// ---------- HTML -> readable plain text ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-',
  hellip: '...', laquo: '"', raquo: '"', rsquo: "'", lsquo: "'", ldquo: '"', rdquo: '"', euro: 'EUR ',
  pound: 'GBP ', copy: '(c)', reg: '(R)', trade: '(TM)', middot: '-', bull: '-' };
const NBSP = 0xA0;

function decodeEntity(m, e) {
  if (e[0] === '#') {
    const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    try { return Number.isFinite(n) ? String.fromCodePoint(n) : m; } catch { return m; }
  }
  const v = ENTITIES[e.toLowerCase()];
  return v === undefined ? m : v;
}

function htmlToText(html) {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(head|style|script|title|xml)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote|ul|ol)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/t[dh]>/gi, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, decodeEntity);
  s = Array.from(s).filter((ch) => !INVISIBLE.has(ch.codePointAt(0)))
    .map((ch) => (ch.codePointAt(0) === NBSP ? ' ' : ch)).join('');
  return s.replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function originalBody(d, id) {
  if (!hasDb(d, 'c')) return null;
  const r = d.prepare('SELECT data FROM c.messageBodyHtml WHERE messagePk = ?').get(id);
  if (!r || !r.data) return null;
  const raw = Buffer.from(r.data).toString('utf8');
  const text = /<[a-z!?][^>]*>/i.test(raw) ? htmlToText(raw) : htmlToText(raw.replace(/</g, '&lt;'));
  return text || null;
}

export function resolveAccounts(d, account) {
  if (account === undefined || account === null || account === '') return null;
  const rows = /^\d+$/.test(String(account))
    ? d.prepare('SELECT pk FROM accounts WHERE pk = ?').all(Number(account))
    : d.prepare('SELECT pk FROM accounts WHERE accountTitle LIKE ?').all(`%${account}%`);
  if (!rows.length) {
    const all = d.prepare('SELECT accountTitle FROM accounts').all().map((r) => r.accountTitle);
    throw new Error(`No account "${account}". Available: ${all.join(', ')}`);
  }
  return rows.map((r) => r.pk);
}

function resolveFolders(d, folder, accountPks) {
  if (!folder) return null;
  let sql = 'SELECT pk FROM folders WHERE (folderName LIKE ? OR folderPath LIKE ?)';
  const args = [folder, folder];
  if (accountPks) { sql += ` AND accountPk IN (${accountPks.map(() => '?').join(',')})`; args.push(...accountPks); }
  let rows = d.prepare(sql).all(...args); // exact (case-insensitive) match first
  if (!rows.length) rows = d.prepare(sql).all(`%${folder}%`, `%${folder}%`, ...args.slice(2));
  if (!rows.length) throw new Error(`No folder "${folder}". See spark_list_folders.`);
  return rows.map((r) => r.pk);
}

// Marketing emails pad previews with invisible characters (combining grapheme joiner, zero-width, soft hyphen...).
// Code points are listed as numbers on purpose: literal invisible characters in source are fragile.
const INVISIBLE = new Set([0x34F, 0xAD, 0x180E, 0x200B, 0x200C, 0x200D, 0x200E, 0x200F,
  0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0x3164, 0xFEFF]);
export const cleanText = (s) => Array.from(s || '').filter((ch) => !INVISIBLE.has(ch.codePointAt(0)))
  .join('').replace(/\s+/g, ' ').trim();

export const SUMMARY_COLS = `
  m.pk AS id, m.receivedDate AS ts, a.accountTitle AS account, m.messageFrom AS "from",
  m.messageTo AS "to", m.subject, m.shortBody AS snippet, m.unseen, m.starred,
  m.numberOfFileAttachments AS attachments, m.conversationPk AS threadId,
  (SELECT group_concat(f.folderName, ', ') FROM messageFoldersInfo mf
     JOIN folders f ON f.pk = mf.folderPk WHERE mf.messagePk = m.pk) AS folders`;

export function shapeSummary(r) {
  return {
    id: r.id, date: fmtDate(r.ts), account: r.account, from: r.from, to: r.to,
    subject: r.subject, snippet: cleanText(r.snippet).slice(0, 240),
    unread: !!r.unseen, starred: !!r.starred, attachments: r.attachments || 0,
    folders: r.folders || '', threadId: r.threadId,
  };
}

// ---------- public API ----------

export function listAccounts() {
  const d = getDb();
  return d.prepare(`
    SELECT a.pk AS id, a.accountTitle AS account, a.accountType AS type,
      (SELECT count(*) FROM messages m WHERE m.accountPk = a.pk) AS messages,
      (SELECT count(*) FROM messages m WHERE m.accountPk = a.pk AND m.unseen = 1 AND m.inTrash = 0) AS unread,
      (SELECT max(receivedDate) FROM messages m WHERE m.accountPk = a.pk) AS last
    FROM accounts a ORDER BY a.orderNumber, a.pk`).all()
    .map((r) => ({ ...r, last: fmtDate(r.last) }));
}

export function listFolders({ account } = {}) {
  const d = getDb();
  const pks = resolveAccounts(d, account);
  let sql = `
    SELECT f.pk AS id, a.accountTitle AS account, f.folderName AS name, f.folderPath AS path,
      count(mf.messagePk) AS messages, sum(CASE WHEN m.unseen = 1 THEN 1 ELSE 0 END) AS unread
    FROM folders f JOIN accounts a ON a.pk = f.accountPk
    LEFT JOIN messageFoldersInfo mf ON mf.folderPk = f.pk
    LEFT JOIN messages m ON m.pk = mf.messagePk`;
  const args = [];
  if (pks) { sql += ` WHERE f.accountPk IN (${pks.map(() => '?').join(',')})`; args.push(...pks); }
  sql += ' GROUP BY f.pk ORDER BY a.pk, f.folderPath';
  return d.prepare(sql).all(...args).map((r) => ({ ...r, unread: r.unread || 0 }));
}

export function search(p = {}) {
  const d = getDb();
  const where = [];
  const args = [];
  const limit = Math.min(Math.max(Number(p.limit) || 20, 1), 100);
  const offset = Math.max(Number(p.offset) || 0, 0);

  if (p.query) {
    const fq = ftsQuery(p.query);
    if (fq && hasFts(d)) {
      where.push('m.pk IN (SELECT CAST(messagePk AS INTEGER) FROM s.messagesfts WHERE messagesfts MATCH ?)');
      args.push(fq);
    } else if (fq) {
      where.push('(m.subject LIKE ? OR m.shortBody LIKE ?)');
      args.push(`%${p.query}%`, `%${p.query}%`);
    }
  }
  if (p.from) { where.push('m.messageFrom LIKE ?'); args.push(`%${p.from}%`); }
  if (p.to) { where.push('(m.messageTo LIKE ? OR m.messageCc LIKE ?)'); args.push(`%${p.to}%`, `%${p.to}%`); }
  if (p.subject) { where.push('m.subject LIKE ?'); args.push(`%${p.subject}%`); }

  const accountPks = resolveAccounts(d, p.account);
  if (accountPks) { where.push(`m.accountPk IN (${accountPks.map(() => '?').join(',')})`); args.push(...accountPks); }

  const folderPks = resolveFolders(d, p.folder, accountPks);
  if (folderPks) {
    where.push(`m.pk IN (SELECT messagePk FROM messageFoldersInfo WHERE folderPk IN (${folderPks.map(() => '?').join(',')}))`);
    args.push(...folderPks);
  } else if (!p.includeTrash) {
    where.push('m.inTrash = 0');
  }

  const after = parseDay(p.after);
  const before = parseDay(p.before, true);
  if (after) { where.push('m.receivedDate >= ?'); args.push(after); }
  if (before) { where.push('m.receivedDate <= ?'); args.push(before); }
  if (p.unread === true) where.push('m.unseen = 1');
  if (p.unread === false) where.push('m.unseen = 0');
  if (p.starred === true) where.push('m.starred = 1');
  if (p.hasAttachments === true) where.push('m.numberOfFileAttachments > 0');

  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = d.prepare(`SELECT count(*) c FROM messages m ${w}`).get(...args).c;
  const rows = d.prepare(`
    SELECT ${SUMMARY_COLS} FROM messages m JOIN accounts a ON a.pk = m.accountPk
    ${w} ORDER BY m.receivedDate DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  return { total, offset, returned: rows.length, messages: rows.map(shapeSummary) };
}

export function fullText(d, id) {
  if (!hasFts(d)) return null;
  const r = d.prepare('SELECT searchBody FROM s.messagesfts WHERE CAST(messagePk AS INTEGER) = ?').get(id);
  return r && r.searchBody ? r.searchBody : null;
}

export function getEmail({ id, maxChars = 20000 }) {
  const d = getDb();
  const r = d.prepare(`
    SELECT ${SUMMARY_COLS}, m.messageCc AS cc, m.messageBcc AS bcc, m.messageReplayTo AS replyTo,
      m.messageId AS messageId, m.inReplyTo AS inReplyTo
    FROM messages m JOIN accounts a ON a.pk = m.accountPk WHERE m.pk = ?`).get(Number(id));
  if (!r) throw new Error(`No email with id ${id}.`);
  const original = originalBody(d, r.id);
  const text = original || fullText(d, r.id);
  const body = text || r.snippet || '';
  const cap = Math.max(Number(maxChars) || 20000, 500);
  const attachments = attachmentRows(d, r.id).map(({ file, part, ...x }) => x);
  const { snippet, ...summary } = shapeSummary(r);
  return {
    ...summary, cc: r.cc || '', bcc: r.bcc || '', replyTo: r.replyTo || '', messageId: r.messageId,
    bodySource: original ? 'original email (HTML converted to text)'
      : text ? 'search index (lowercased text — exact capitalisation lost)' : 'preview only — Spark has not stored the full text',
    truncated: body.length > cap,
    body: body.slice(0, cap),
    attachmentFiles: attachments.filter((x) => !x.inline),
    inlineImages: attachments.filter((x) => x.inline).length,
  };
}

// ---------- attachments ----------

function fileFromUrl(url) {
  if (!url || !url.startsWith('file://')) return null;
  try { return decodeURIComponent(new URL(url).pathname); } catch { return null; }
}

export function attachmentRows(d, messageId) {
  const rows = d.prepare(`
    SELECT attachmentName AS name, attachmentMIMEType AS mime, attachmentSize AS size, attachmentURL AS url, attachmentId AS part,
      (attachmentContentId IS NOT NULL AND attachmentContentId != '') AS inline
    FROM messageAttachment WHERE messagePk = ? ORDER BY pk`).all(messageId);
  let n = 0;
  return rows.map((x) => {
    const file = fileFromUrl(x.url);
    const inline = !!x.inline;
    return {
      index: inline ? null : ++n, name: x.name, mime: x.mime, size: x.size, inline,
      downloaded: !!(file && fs.existsSync(file)), file, part: x.part,
    };
  });
}

// "My Drive" is translated in the file system, depending on the language of the Google account.
const MY_DRIVE = ['My Drive', 'Mon Drive', 'Meine Ablage', 'Mi unidad', 'Il mio Drive', 'Meu Drive', 'O meu disco', 'Mijn Drive', 'Mój dysk',
  'Můj disk', 'Min enhet', 'Mit drev', 'Min disk', 'Oma Drive', "Drive'ım", 'Мой диск', 'Мій диск', 'マイドライブ', '我的云端硬盘', '我的雲端硬碟', '내 드라이브'];

/** Root of the Google Drive folder synced to this Mac, or null. */
export function driveRoot() {
  const cloud = path.join(os.homedir(), 'Library/CloudStorage');
  let names = [];
  try { names = fs.readdirSync(cloud); } catch { return null; }
  for (const n of names.filter((x) => x.startsWith('GoogleDrive-'))) {
    const inner = MY_DRIVE.find((x) => fs.existsSync(path.join(cloud, n, x)));
    if (inner) return path.join(cloud, n, inner);
  }
  return null;
}

/** "~/x", an absolute path in the home folder, or "drive:Folder/Sub" for Google Drive. */
export function resolveDestination(destination) {
  const home = os.homedir();
  const raw = destination || path.join(home, 'Downloads/Spark');
  const drive = /^drive:\/?(.*)$/i.exec(raw);
  if (drive) {
    const root = driveRoot();
    if (!root) throw new Error('No Google Drive folder on this Mac. Is Google Drive for desktop installed?');
    const p = path.resolve(root, drive[1]);
    if (p !== root && !p.startsWith(root + path.sep)) throw new Error('The folder must be inside Google Drive.');
    return p;
  }
  const dest = path.resolve(raw.replace(/^~(?=$|\/)/, home));
  if (!dest.startsWith(home + path.sep)) throw new Error('The folder must be inside your home folder.');
  const lib = path.join(home, 'Library') + path.sep;
  if (dest.startsWith(lib) && !dest.startsWith(path.join(lib, 'CloudStorage') + path.sep)) {
    throw new Error('Saving into ~/Library is not allowed (except the Google Drive folder).');
  }
  if (path.relative(home, dest).split(path.sep).some((x) => x.startsWith('.'))) throw new Error('Hidden folders are not allowed.');
  return dest;
}

// ---------- daily digest ----------

const CATEGORY = { 1: 'personal', 2: 'notifications', 3: 'newsletters' };

let classify = null;
/** insights.js registers its per-message classifier here. */
export function setClassifier(fn) { classify = fn; }
const emptyBuckets = () => ({ personal: [], sentByYou: [], notifications: [], newsletters: [], coldOffers: [], other: [] });

/** Everything received (and sent) on one day, grouped by account and by Spark's Smart Inbox category. */
export function dailyDigest({ date, account } = {}) {
  const d = getDb();
  const day = date || new Date().toLocaleDateString('sv-SE');
  const from = parseDay(day);
  const to = parseDay(day, true);
  const pks = resolveAccounts(d, account);
  let sql = `SELECT ${SUMMARY_COLS}, m.category, m.inSent, m.inInbox FROM messages m
    JOIN accounts a ON a.pk = m.accountPk
    WHERE m.inTrash = 0 AND m.inDrafts = 0 AND m.receivedDate BETWEEN ? AND ?`;
  const args = [from, to];
  if (pks) { sql += ` AND m.accountPk IN (${pks.map(() => '?').join(',')})`; args.push(...pks); }
  sql += ' ORDER BY m.receivedDate ASC';
  const rows = d.prepare(sql).all(...args);

  const accounts = {};
  for (const a of d.prepare('SELECT accountTitle FROM accounts ORDER BY orderNumber, pk').all()) {
    if (!pks || rows.some((r) => r.account === a.accountTitle)) {
      accounts[a.accountTitle] = emptyBuckets();
    }
  }
  for (const r of rows) {
    const s = shapeSummary(r);
    const extra = !r.inSent && r.category !== 3 && classify ? classify(d, r) : {};
    const bucket = r.inSent ? 'sentByYou' : extra.cold ? 'coldOffers' : (CATEGORY[r.category] || 'other');
    const item = bucket === 'newsletters' || bucket === 'coldOffers'
      ? { id: s.id, time: s.date.slice(11), from: s.from, subject: s.subject }
      : { id: s.id, time: s.date.slice(11), from: s.from, to: s.to, subject: s.subject, snippet: s.snippet,
          unread: s.unread, attachments: s.attachments, threadId: s.threadId,
          ...(extra.missingAttachment ? { warning: 'unknown sender mentions an attachment, but there is none' } : {}) };
    (accounts[r.account] ||= emptyBuckets())[bucket].push(item);
  }
  const totals = { received: rows.filter((r) => !r.inSent).length, sent: rows.filter((r) => r.inSent).length,
    unread: rows.filter((r) => r.unseen && !r.inSent).length };
  const newest = d.prepare('SELECT max(receivedDate) t FROM messages').get().t;
  return { day, totals, newestSyncedMessage: fmtDate(newest), accounts };
}

export function getThread({ id }) {
  const d = getDb();
  const m = d.prepare('SELECT conversationPk FROM messages WHERE pk = ?').get(Number(id));
  if (!m) throw new Error(`No email with id ${id}.`);
  if (!m.conversationPk) return { threadId: null, messages: [getEmail({ id, maxChars: 4000 })] };
  const rows = d.prepare(`
    SELECT ${SUMMARY_COLS} FROM messages m JOIN accounts a ON a.pk = m.accountPk
    WHERE m.conversationPk = ? ORDER BY m.receivedDate ASC`).all(m.conversationPk);
  return {
    threadId: m.conversationPk,
    count: rows.length,
    messages: rows.map((r) => {
      const s = shapeSummary(r);
      const text = originalBody(d, r.id) || fullText(d, r.id);
      return { ...s, body: (text || r.snippet || '').slice(0, 4000) };
    }),
  };
}

export function status() {
  const d = getDb();
  const problems = [];
  for (const [table, cols] of Object.entries(REQUIRED)) {
    const have = new Set(d.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((r) => r.name));
    if (!have.size) { problems.push(`table ${table} is missing`); continue; }
    const missing = cols.filter((c) => !have.has(c));
    if (missing.length) problems.push(`${table}: missing columns ${missing.join(', ')}`);
  }
  if (!hasFts(d)) problems.push('the search index search_fts5 is missing: text search covers only subject and preview');
  const counts = d.prepare(`SELECT count(*) AS messages, max(receivedDate) AS last FROM messages`).get();
  return {
    ok: problems.length === 0,
    problems,
    sparkDatabase: SPARK_DIR,
    snapshotTakenAt: snapshotAt ? snapshotAt.toLocaleString('sv-SE') : null,
    accounts: d.prepare('SELECT count(*) c FROM accounts').get().c,
    messages: counts.messages,
    newestMessage: fmtDate(counts.last),
    note: 'The connector sees what Spark has already synced to this Mac.',
  };
}
