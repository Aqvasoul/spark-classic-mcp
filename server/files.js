// Files: rule-based saving of many attachments and searching text inside PDF / Word attachments.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import { getDb, search, attachmentRows, resolveDestination } from './spark-db.js';
import { parseAddresses } from './insights.js';
import { load, save, loadConfig, saveConfig } from './store.js';
import { fetchFiles, isConnected, lineDeclined, mailboxes } from './imap.js';
import { openLink } from './spark-mac.js';

const run = promisify(execFile);
const clean = (s) => String(s || '').replace(/[/\\:\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();

const FILTERS = ['query', 'from', 'to', 'subject', 'account', 'folder', 'after', 'before', 'unread', 'starred'];
const RULE_KEYS = [...FILTERS, 'fileName', 'extensions', 'destination', 'naming'];

/** All emails with attachments that match the filters (paged through, capped). */
function emailsWithFiles(p, cap = 500) {
  const filters = Object.fromEntries(FILTERS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
  const out = [];
  for (let offset = 0; offset < cap; offset += 100) {
    const r = search({ ...filters, hasAttachments: true, limit: 100, offset });
    out.push(...r.messages);
    if (offset + 100 >= r.total) break;
  }
  return out;
}

function wantedFile(p) {
  const ext = (Array.isArray(p.extensions) ? p.extensions : p.extensions ? String(p.extensions).split(/[,\s]+/) : [])
    .map((x) => x.toLowerCase().replace(/^\./, '')).filter(Boolean);
  const part = (p.fileName || '').toLowerCase();
  return (name) => (!ext.length || ext.includes(path.extname(name || '').slice(1).toLowerCase())) && (!part || (name || '').toLowerCase().includes(part));
}

// ---------- getting files Spark has not downloaded ----------

const MAX_WINDOWS = 3; // without a direct line Spark downloads a file when its email is opened: fine for a few, noisy for many

/**
 * Bring missing attachments. jobs: [{ emailId, name, part, file, target }] (file = where Spark keeps it).
 * Direct line first (silent, straight to target); otherwise open the email in Spark and wait for the download.
 */
async function bringFiles(jobs) {
  const d = getDb();
  const done = []; const failed = []; const viaSpark = [];
  const boxes = new Map(mailboxes().map((m) => [m.pk, m]));
  const groups = new Map();
  for (const j of jobs) {
    const pk = d.prepare('SELECT accountPk FROM messages WHERE pk = ?').get(j.emailId).accountPk;
    groups.set(pk, [...(groups.get(pk) || []), j]);
  }
  for (const [pk, list] of groups) {
    const box = boxes.get(pk);
    if (!box || !(await isConnected(box.address))) { viaSpark.push(...list); continue; }
    try {
      const r = await fetchFiles(box, list);
      done.push(...r.done); failed.push(...r.failed);
    } catch (e) { failed.push(...list.map((j) => ({ ...j, error: e.message }))); }
  }
  const mails = [...new Set(viaSpark.map((j) => j.emailId))];
  for (const id of mails.slice(0, MAX_WINDOWS)) {
    const list = viaSpark.filter((j) => j.emailId === id);
    await openLink(id, true);
    const until = Date.now() + 25000;
    const ready = (j) => { try { return j.file && Date.now() - fs.statSync(j.file).mtimeMs > 700; } catch { return false; } };
    while (Date.now() < until && !list.every(ready)) await new Promise((r) => setTimeout(r, 500));
    for (const j of list) {
      if (!ready(j)) { failed.push({ ...j, error: 'Spark did not download the file within 25 seconds' }); continue; }
      fs.mkdirSync(path.dirname(j.target), { recursive: true });
      fs.copyFileSync(j.file, j.target, fs.constants.COPYFILE_EXCL);
      done.push(j);
    }
  }
  const skipped = viaSpark.filter((j) => mails.indexOf(j.emailId) >= MAX_WINDOWS);
  return { done, failed, skipped, windowsOpened: Math.min(mails.length, MAX_WINDOWS) };
}

/** What to do about files not fetched yet. A direct line is suggested only where the user has not declined it. */
function leftoverNote(skipped) {
  const declined = skipped.every((j) => {
    const pk = getDb().prepare('SELECT accountPk FROM messages WHERE pk = ?').get(j.emailId)?.accountPk;
    const box = mailboxes().find((m) => m.pk === pk);
    return box && lineDeclined(box.address);
  });
  return `Still to download: ${skipped.length} file(s). Run the same command again: it takes the next ${MAX_WINDOWS} emails and does not duplicate saved files. The opened email windows can be closed.` +
    (declined ? '' : ' To get all of them at once and without windows, the user can connect a direct line (spark_connect_mailbox).');
}

/** Save attachments of one email. Never overwrites. */
export async function saveAttachment({ id, index, name, destination }) {
  const d = getDb();
  const msg = d.prepare('SELECT pk FROM messages WHERE pk = ?').get(Number(id));
  if (!msg) throw new Error(`No email with id ${id}.`);
  const list = attachmentRows(d, msg.pk).filter((x) => !x.inline);
  if (!list.length) throw new Error('This email has no attached files.');
  let picked = list;
  if (index) picked = list.filter((x) => x.index === Number(index));
  else if (name) picked = list.filter((x) => (x.name || '').toLowerCase().includes(String(name).toLowerCase()));
  if (!picked.length) throw new Error(`No such attachment. Available: ${list.map((x) => `${x.index}. ${x.name}`).join('; ')}`);
  const dest = resolveDestination(destination);
  fs.mkdirSync(dest, { recursive: true });
  const taken = new Set();
  const free = (f) => {
    const safe = clean(f.name) || `attachment-${f.index}`;
    const ext = path.extname(safe); const base = safe.slice(0, safe.length - ext.length);
    let t = path.join(dest, safe);
    for (let i = 2; fs.existsSync(t) || taken.has(t); i++) t = path.join(dest, `${base} (${i})${ext}`);
    taken.add(t);
    return t;
  };
  const saved = []; const jobs = [];
  for (const f of picked) {
    const target = free(f);
    if (f.downloaded) { fs.copyFileSync(f.file, target, fs.constants.COPYFILE_EXCL); saved.push(target); }
    else jobs.push({ emailId: msg.pk, name: f.name, part: f.part, file: f.file, target });
  }
  const got = jobs.length ? await bringFiles(jobs) : { done: [], failed: [], windowsOpened: 0 };
  saved.push(...got.done.map((j) => j.target));
  return { saved, failed: got.failed.map((j) => ({ file: j.name, error: j.error })),
    note: got.windowsOpened ? 'Spark downloaded the file, so the email was opened in its own window: it can be closed.' : undefined };
}

/** Save attachments of many emails into one folder. Never overwrites; running it twice does not duplicate files. */
export async function saveBatch(input = {}) {
  const cfg = loadConfig();
  if (input.action === 'list') return { rules: cfg.saveRules };
  if (input.action === 'delete') {
    if (!cfg.saveRules[input.rule]) throw new Error(`No rule named "${input.rule}".`);
    delete cfg.saveRules[input.rule]; saveConfig(cfg); return { deleted: input.rule };
  }
  let p = { ...input };
  if (input.rule && input.action !== 'remember') {
    const saved = cfg.saveRules[input.rule];
    if (!saved) throw new Error(`No rule named "${input.rule}". Available: ${Object.keys(cfg.saveRules).join(', ') || 'none yet'}`);
    p = { ...saved, ...input };
  }
  if (!FILTERS.concat('fileName').some((k) => p[k])) throw new Error('Give at least one filter: sender, subject, dates, words or file name.');
  if (input.action === 'remember') {
    if (!input.rule) throw new Error('Give the rule a name (rule).');
    resolveDestination(p.destination); // validate before storing
    cfg.saveRules[input.rule] = Object.fromEntries(RULE_KEYS.filter((k) => p[k] !== undefined).map((k) => [k, p[k]]));
    saveConfig(cfg);
  }

  const d = getDb();
  const dest = resolveDestination(p.destination);
  const naming = p.naming || '{date} {name}';
  const ok = wantedFile(p);
  const saved = []; const already = []; const jobs = []; const planned = new Set();
  // What was saved where: the only reliable way to know that a file with the same name is the same file.
  const log = load('saved-files', { files: {} });
  const logKey = (emailId, f) => `${dest}|${emailId}|${f.part}|${f.name}`;
  for (const m of emailsWithFiles(p)) {
    for (const f of attachmentRows(d, m.id).filter((x) => !x.inline && ok(x.name))) {
      const ext = path.extname(f.name || '');
      const sender = parseAddresses(m.from)[0];
      const base = clean(naming.replace(/\{(\w+)\}/g, (all, k) => ({
        date: m.date.slice(0, 10), month: m.date.slice(0, 7), year: m.date.slice(0, 4), from: sender?.name || sender?.email || '',
        subject: (m.subject || '').slice(0, 80), name: path.basename(f.name || `file-${f.index}`, ext),
      })[k] ?? all)).slice(0, 180);
      const size = f.downloaded ? fs.statSync(f.file).size : null;
      let target = path.join(dest, base + ext);
      let dup = false;
      const before = log.files[logKey(m.id, f)];
      if (before && fs.existsSync(before)) { already.push(before); continue; }
      for (let i = 2; fs.existsSync(target) || planned.has(target); i++) {
        if (size !== null && !planned.has(target) && fs.statSync(target).size === size) { dup = true; break; }
        target = path.join(dest, `${base} (${i})${ext}`);
      }
      if (dup) { already.push(target); continue; }
      planned.add(target);
      if (!f.downloaded) { jobs.push({ key: logKey(m.id, f), emailId: m.id, name: f.name, part: f.part, file: f.file, target, date: m.date, subject: m.subject }); continue; }
      if (!p.dryRun) { fs.mkdirSync(dest, { recursive: true }); fs.copyFileSync(f.file, target, fs.constants.COPYFILE_EXCL); log.files[logKey(m.id, f)] = target; }
      saved.push(target);
    }
  }
  const got = jobs.length && !p.dryRun ? await bringFiles(jobs) : { done: [], failed: [], skipped: [], windowsOpened: 0 };
  saved.push(...got.done.map((j) => j.target));
  for (const j of got.done) log.files[j.key] = j.target;
  if (!p.dryRun && saved.length) save('saved-files', { files: Object.fromEntries(Object.entries(log.files).slice(-5000)) });
  return {
    dryRun: !!p.dryRun, folder: dest, rule: input.rule || null,
    [p.dryRun ? 'wouldSave' : 'saved']: saved, alreadyThere: already.length,
    ...(p.dryRun ? { wouldFetch: jobs.map((j) => j.target) } : {}),
    failed: got.failed.map((j) => ({ emailId: j.emailId, file: j.name, error: j.error })),
    notFetched: got.skipped.map((j) => ({ emailId: j.emailId, date: j.date, subject: j.subject, file: j.name })).slice(0, 40),
    note: got.skipped.length ? leftoverNote(got.skipped) : got.windowsOpened ? 'Email windows were opened in Spark for the download: they can be closed.' : undefined,
  };
}

// ---------- text inside attachments ----------

// PDFKit is part of macOS: nothing to install. Reads paths from argv, returns JSON.
const JXA = `ObjC.import('PDFKit');
function run(argv) {
  return JSON.stringify(argv.map(function (p) {
    var doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(p));
    if (doc.isNil()) return { error: 'unreadable' };
    if (doc.isLocked) return { error: 'password' };
    var s = doc.string;
    return { pages: Number(doc.pageCount), text: s.isNil() ? '' : ObjC.unwrap(s) };
  }));
}`;

const textCache = new Map(); // memory only: attachment text is never written to disk

async function extractAll(files) {
  const todo = files.filter((f) => !textCache.has(f.key));
  const pdfs = todo.filter((f) => f.kind === 'pdf');
  for (let i = 0; i < pdfs.length; i += 25) {
    const part = pdfs.slice(i, i + 25);
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', JXA, ...part.map((f) => f.file)],
      { timeout: 90000, maxBuffer: 256 * 1024 * 1024 });
    JSON.parse(stdout).forEach((r, k) => textCache.set(part[k].key, r));
  }
  for (const f of todo.filter((x) => x.kind === 'doc')) {
    try {
      const { stdout } = await run('/usr/bin/textutil', ['-convert', 'txt', '-stdout', f.file], { timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
      textCache.set(f.key, { text: stdout });
    } catch { textCache.set(f.key, { error: 'unreadable' }); }
  }
}

const KIND = { '.pdf': 'pdf', '.docx': 'doc', '.doc': 'doc', '.rtf': 'doc', '.odt': 'doc', '.txt': 'doc' };

/** Find attachments by words in the file name or inside the file. */
export async function searchAttachments({ text, limit = 20, fetch = 40, ...filters }) {
  const words = String(text || '').toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}.\-/]*/gu) || [];
  if (!words.length) throw new Error('Say what to look for.');
  const d = getDb();
  const files = []; const byName = []; const absent = [];
  for (const m of emailsWithFiles(filters, 2000)) {
    for (const f of attachmentRows(d, m.id).filter((x) => !x.inline)) {
      const info = { emailId: m.id, index: f.index, file: f.name, date: m.date, from: m.from, subject: m.subject, downloaded: f.downloaded };
      if (words.every((w) => (f.name || '').toLowerCase().includes(w))) byName.push(info);
      const kind = KIND[path.extname(f.name || '').toLowerCase()];
      if (!kind) continue;
      if (!f.downloaded) { absent.push({ f, info, kind }); continue; }
      files.push({ ...f, info, kind, key: `${f.file}:${fs.statSync(f.file).mtimeMs}` });
    }
  }
  // Files Spark has not downloaded: with a direct line fetch the newest ones into a private temp folder, read, delete.
  let missing = absent.length;
  const connected = new Set();
  for (const m of mailboxes()) if (await isConnected(m.address)) connected.add(m.pk);
  const key = (a) => `remote:${a.info.emailId}:${a.f.part}:${a.f.name}`;
  const pkOf = (a) => d.prepare('SELECT accountPk p FROM messages WHERE pk = ?').get(a.info.emailId).p;
  const online = connected.size ? absent.filter((a) => connected.has(pkOf(a)) && a.f.size < 25e6) : [];
  const cached = online.filter((a) => textCache.has(key(a)));
  const wanted = online.filter((a) => !textCache.has(key(a))).slice(0, fetch);
  const tmp = wanted.length ? fs.mkdtempSync(path.join(os.tmpdir(), 'spark-connector-read-')) : null;
  try {
    const jobs = wanted.map((a, i) => ({ emailId: a.info.emailId, name: a.f.name, part: a.f.part, a,
      target: path.join(tmp, `${i}${path.extname(a.f.name).toLowerCase()}`) }));
    const got = jobs.length ? (await bringFiles(jobs)).done : [];
    const remote = [...got.map((j) => ({ ...j.a.f, file: j.target, info: { ...j.a.info, downloaded: false }, kind: j.a.kind, key: key(j.a) })),
      ...cached.map((a) => ({ ...a.f, info: a.info, kind: a.kind, key: key(a) }))];
    files.push(...remote);
    missing -= remote.length;
    await extractAll(files);
  } finally { if (tmp) fs.rmSync(tmp, { recursive: true, force: true }); }
  const inside = []; const locked = []; let noText = 0;
  for (const f of files) {
    const r = textCache.get(f.key) || {};
    if (r.error === 'password') { locked.push(f.name); continue; }
    const body = (r.text || '').replace(/\s+/g, ' ');
    if (!body.trim()) { noText++; continue; }
    const low = body.toLowerCase();
    if (!words.every((w) => low.includes(w))) continue;
    const phrase = low.indexOf(words.join(' '));
    const at = phrase >= 0 ? phrase : low.indexOf(words[0]);
    inside.push({ ...f.info, exactPhrase: phrase >= 0, context: body.slice(Math.max(0, at - 120), at + 180).trim() });
  }
  inside.sort((a, b) => b.exactPhrase - a.exactPhrase || b.date.localeCompare(a.date));
  return {
    query: text, foundInside: inside.length, inside: inside.slice(0, limit), foundByName: byName.length, byName: byName.slice(0, limit),
    searchedFiles: files.length - locked.length - noText,
    notSearched: { notDownloadedBySpark: missing, passwordProtected: locked.length, scansWithoutText: noText },
  };
}
