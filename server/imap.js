// Direct line to the mail server (IMAP): fetch attachments Spark has not downloaded, put finished drafts into Drafts.
// Rules: folders are opened read-only for fetching (nothing is marked as read), there is no SMTP code at all (cannot send),
// app passwords live only in the macOS Keychain and are typed by the user into a macOS dialog, never passed through Claude.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { getDb, cleanText, originalBody, fullText } from './spark-db.js';
import { parseAddresses } from './insights.js';
import { loadConfig, saveConfig } from './store.js';
import { needsOAuth } from './providers.js';

const run = promisify(execFile);
const SERVICE = 'spark-connector';
const MAX_FILE = 40 * 1024 * 1024;

// ---------- mailboxes and passwords ----------

/** Mailboxes configured in Spark, with their IMAP servers. */
export function mailboxes() {
  return getDb().prepare('SELECT pk, accountTitle AS title, additionalInfo AS info FROM accounts ORDER BY orderNumber, pk').all().flatMap((a) => {
    let i = {};
    try { i = JSON.parse(a.info || '{}'); } catch {}
    const m = /^([a-z0-9.-]+)(?::(\d+))?$/i.exec(i.mailServer || '');
    if (!i.accountAddress || !m) return [];
    return [{ pk: a.pk, title: a.title, address: i.accountAddress.toLowerCase(), host: m[1].toLowerCase(), port: Number(m[2]) || 993 }];
  });
}

export function findMailbox(account) {
  const all = mailboxes();
  const q = String(account ?? '').trim().toLowerCase();
  const hit = all.filter((m) => String(m.pk) === q || m.address === q || m.title.toLowerCase() === q);
  const list = hit.length ? hit : all.filter((m) => q && (m.address.includes(q) || m.title.toLowerCase().includes(q)));
  if (list.length === 1) return list[0];
  throw new Error(`Say which mailbox. Available: ${all.map((m) => m.address).join(', ')}`);
}

export async function isConnected(address) {
  try { await run('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', address], { timeout: 10000 }); return true; } catch { return false; }
}

async function password(address) {
  try {
    const { stdout } = await run('/usr/bin/security', ['find-generic-password', '-s', SERVICE, '-a', address, '-w'], { timeout: 60000 });
    return stdout.replace(/\n$/, '');
  } catch { return null; }
}

/** Store the password through stdin, so it never appears in the process list. */
export function storePassword(address, pass) {
  if (!/^[\x21-\x7e]{8,128}$/.test(pass) || /["'\\]/.test(pass) || !/^[^\s"'\\]+@[^\s"'\\]+$/.test(address)) throw new Error('The password has characters that cannot be stored safely (quotes or a backslash). Create another app password.');
  return new Promise((resolve, reject) => {
    const c = spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    c.stderr.on('data', (x) => { err += x; });
    c.on('error', reject);
    c.on('close', (code) => (code === 0 && !/error|failed/i.test(err) ? resolve() : reject(new Error('Could not save to the Keychain.'))));
    c.stdin.end(`add-generic-password -U -s "${SERVICE}" -a "${address}" -l "Spark connector: ${address}" -T /usr/bin/security -w "${pass}"\n`);
  });
}

/** The user decided to live without a direct line for this mailbox: stop suggesting it. */
export const lineDeclined = (address) => (loadConfig().lineDeclined || []).includes(address);
function setDeclined(address, on) {
  const cfg = loadConfig();
  const rest = (cfg.lineDeclined || []).filter((a) => a !== address);
  saveConfig({ ...cfg, lineDeclined: on ? [...rest, address] : rest });
}

/** Show, start or remove the direct line of a mailbox. */
export async function connectMailbox({ action = 'status', account } = {}) {
  if (action === 'status') {
    return { mailboxes: await Promise.all(mailboxes().map(async (m) => ({ address: m.address, server: m.host, connected: await isConnected(m.address),
      ...(lineDeclined(m.address) ? { declined: 'The user decided not to connect this mailbox. Do not suggest it.' } : {}) }))) };
  }
  const box = findMailbox(account);
  if (action === 'disconnect') {
    if (!(await isConnected(box.address))) return { address: box.address, connected: false };
    await run('/usr/bin/security', ['delete-generic-password', '-s', SERVICE, '-a', box.address], { timeout: 10000 });
    return { address: box.address, connected: false, note: 'The password was removed from this Mac. Revoke it on the mail provider\'s page too, so it stops working altogether.' };
  }
  if (action === 'decline') {
    setDeclined(box.address, true);
    return { address: box.address, declined: true, note: 'It will not be suggested again. It can still be connected at any time: action=connect.' };
  }
  if (action !== 'connect') throw new Error('action: status, connect, decline or disconnect');
  if (needsOAuth(box.host)) throw new Error(`Microsoft no longer accepts app passwords over IMAP, so ${box.address} cannot get a direct line. Attachments and drafts work through Spark windows instead.`);
  setDeclined(box.address, false);
  const open = await run('/usr/bin/pgrep', ['-f', `connect-dialog.js ${box.address}`]).then(() => true, () => false);
  if (open) return { address: box.address, dialogOpened: true, note: 'The window for this mailbox is already open on the Mac, perhaps behind other windows.' };
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'connect-dialog.js');
  spawn(process.execPath, ['--no-warnings', script, box.address], { detached: true, stdio: 'ignore' }).unref();
  return { address: box.address, dialogOpened: true,
    note: 'A window for the app password opened on the Mac. Only the user types it there; never ask for it in the chat. Result: action=status.' };
}

// ---------- connection ----------

/** Run fn with a connected client. box: {address, host, port}. */
export async function withClient(box, fn, pass) {
  const secret = pass ?? await password(box.address);
  if (!secret) throw new Error(`No direct line for ${box.address}.`);
  const client = new ImapFlow({
    host: box.host, port: box.port, secure: true, auth: { user: box.address, pass: secret }, logger: false, disableAutoIdle: true,
  });
  client.on('error', () => {}); // the failing command rejects on its own; do not crash the server
  try {
    await client.connect();
  } catch (e) {
    if (e.authenticationFailed) throw new Error(`The server did not accept the app password for ${box.address}. Create a new one and connect the mailbox again.`);
    throw new Error(`No connection to ${box.host}: ${e.code || e.message}`);
  }
  try { return await fn(client); } finally { try { await client.logout(); } catch { client.close(); } }
}

/** IMAP "modified UTF-7" folder names, as Spark stores them. */
export function decodeFolder(s) {
  return s.replace(/&([^-]*)-/g, (m, b) => {
    if (!b) return '&';
    const buf = Buffer.from(b.replace(/,/g, '/'), 'base64');
    let out = '';
    for (let i = 0; i + 1 < buf.length; i += 2) out += String.fromCharCode(buf.readUInt16BE(i));
    return out;
  });
}

// ---------- attachments ----------

function fileParts(node, out = []) {
  if (!node) return out;
  for (const c of node.childNodes || []) fileParts(c, out);
  const name = node.dispositionParameters?.filename || node.parameters?.name || '';
  if (!node.childNodes?.length && (name || node.disposition === 'attachment')) out.push({ part: node.part || '1', name, size: node.size || 0 });
  return out;
}
const same = (a, b) => (a || '').normalize('NFC').trim().toLowerCase() === (b || '').normalize('NFC').trim().toLowerCase();

/**
 * Fetch several attachments over one connection.
 * jobs: [{ emailId, name, part, target }]; target is an absolute path that must not exist yet.
 */
export async function fetchFiles(box, jobs, pass) {
  const d = getDb();
  const done = []; const failed = [];
  await withClient(box, async (client) => {
    const byMail = new Map();
    for (const j of jobs) byMail.set(j.emailId, [...(byMail.get(j.emailId) || []), j]);
    for (const [emailId, list] of byMail) {
      const mid = d.prepare('SELECT messageId FROM messages WHERE pk = ?').get(emailId)?.messageId?.replace(/^<|>$/g, '');
      const places = d.prepare(`SELECT f.imapPath path, f.imapLastSyncUidValidity validity, mf.messageImapUID uid
        FROM messageFoldersInfo mf JOIN folders f ON f.pk = mf.folderPk
        WHERE mf.messagePk = ? AND mf.messageImapUID > 0 AND f.imapPath IS NOT NULL
        ORDER BY (f.imapFlags & 128) DESC`).all(emailId);
      let ok = false; let problem = 'email not found on the server';
      for (const p of places) {
        let lock;
        try { lock = await client.getMailboxLock(decodeFolder(p.path), { readOnly: true }); } catch { continue; }
        try {
          const fetch = (uid) => client.fetchOne(String(uid), { uid: true, envelope: true, bodyStructure: true }, { uid: true });
          const right = (m) => m && (!mid || (m.envelope?.messageId || '').replace(/^<|>$/g, '') === mid);
          let msg = String(client.mailbox.uidValidity) === String(p.validity) ? await fetch(p.uid) : null;
          if (!right(msg) && mid) { // the server renumbered the folder, or the email moved
            const [uid] = (await client.search({ header: { 'message-id': `<${mid}>` } }, { uid: true })) || [];
            msg = uid ? await fetch(uid) : null;
          }
          if (!right(msg)) continue;
          const parts = fileParts(msg.bodyStructure);
          for (const j of list) {
            const part = parts.find((x) => x.part === String(j.part) && same(x.name, j.name)) || parts.find((x) => same(x.name, j.name))
              || parts.find((x) => x.part === String(j.part));
            if (!part) { failed.push({ ...j, error: 'attachment not found in the email' }); continue; }
            if (part.size > MAX_FILE * 1.4) { failed.push({ ...j, error: 'file larger than 40 MB' }); continue; }
            const tmp = path.join(os.tmpdir(), `spark-connector-${crypto.randomUUID()}.part`);
            try {
              const { content } = await client.download(String(msg.uid), part.part, { uid: true });
              fs.mkdirSync(path.dirname(j.target), { recursive: true });
              await pipeline(content, fs.createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
              fs.copyFileSync(tmp, j.target, fs.constants.COPYFILE_EXCL); // never overwrites; works in Google Drive folders too
              done.push(j);
            } catch (e) { failed.push({ ...j, error: e.message }); } finally { fs.rmSync(tmp, { force: true }); }
          }
          ok = true;
          break;
        } catch (e) { problem = e.message; } finally { lock.release(); }
      }
      if (!ok) failed.push(...list.map((j) => ({ ...j, error: problem })));
    }
  }, pass);
  return { done, failed };
}

// ---------- drafts ----------

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r\n|\r|\n/g, '<br>\n');

/** Signature (with its logo) from the latest sent email of the mailbox. */
function signature(d, pk) {
  const rows = d.prepare(`SELECT m.pk FROM messages m WHERE m.accountPk = ? AND m.inSent = 1 AND m.inDrafts = 0 ORDER BY m.receivedDate DESC LIMIT 40`).all(pk);
  for (const r of rows) {
    let html = '';
    try { html = Buffer.from(d.prepare('SELECT data FROM c.messageBodyHtml WHERE messagePk = ?').get(r.pk)?.data || '').toString('utf8'); } catch { return null; }
    const start = html.indexOf('<div name="messageSignatureSection">');
    if (start < 0) continue;
    // cut exactly one balanced <div>…</div>
    let depth = 0; let end = -1;
    for (const m of html.slice(start).matchAll(/<(\/?)div\b[^>]*?(\/?)>/gi)) {
      depth += m[1] ? -1 : m[2] ? 0 : 1;
      if (depth === 0) { end = start + m.index + m[0].length; break; }
    }
    if (end < 0) continue;
    const sig = html.slice(start, end);
    const images = [];
    for (const [, cid] of sig.matchAll(/cid:([^"'\s>]+)/gi)) {
      const a = d.prepare('SELECT attachmentName n, attachmentMIMEType t, attachmentURL u FROM messageAttachment WHERE messagePk = ? AND attachmentContentId = ?').get(r.pk, cid);
      let file = null;
      try { file = decodeURIComponent(new URL(a.u).pathname); } catch {}
      if (file && fs.existsSync(file)) images.push({ cid, filename: a.n, path: file, contentType: (a.t || 'image/jpeg').toLowerCase(), contentDisposition: 'inline' });
    }
    const known = new Set(images.map((x) => x.cid));
    const htmlOut = sig.replace(/<img\b[^>]*cid:([^"'\s>]+)[^>]*>/gi, (all, cid) => (known.has(cid) ? all : ''));
    return { html: htmlOut, text: cleanText(htmlOut.replace(/<br\s*\/?>|<\/div>/gi, '\u0001').replace(/<[^>]+>/g, '')).replace(/\s*\u0001\s*/g, '\n').replace(/\n{2,}/g, '\n').trim(), images };
  }
  return null;
}

/** Headers and quoted text for a reply inside the thread. */
function replyParts(d, id, replyAll, own) {
  const r = d.prepare(`SELECT m.pk, m.accountPk, m.messageId mid, m.messageReferences refs, m.inReplyTo irt, m.messageFrom f, m.messageReplayTo rt, m.messageTo t,
    m.messageCc c, m.subject, m.receivedDate ts, m.inSent, m.shortBody FROM messages m WHERE m.pk = ?`).get(Number(id));
  if (!r) throw new Error(`No email with id ${id}.`);
  const mid = r.mid ? `<${r.mid.replace(/^<|>$/g, '')}>` : null;
  const refs = [...`${r.refs || r.irt || ''}`.matchAll(/[^\s<>,;"'[\]()]+@[^\s<>,;"'[\]()]+/g)].map((m) => `<${m[0]}>`);
  if (mid) refs.push(mid);
  const addr = (h) => parseAddresses(h).map((a) => a.email).filter((e) => !own.has(e));
  let to = addr(r.inSent ? r.t : r.rt || r.f);
  if (!to.length) to = addr(r.f);
  const cc = replyAll ? [...new Set([...addr(r.inSent ? '' : r.t), ...addr(r.c)])].filter((e) => !to.includes(e)) : [];
  const text = (originalBody(d, r.pk) || fullText(d, r.pk) || r.shortBody || '').slice(0, 20000);
  const when = new Date(r.ts * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  return {
    accountPk: r.accountPk, to, cc, subject: /^re:/i.test(r.subject || '') ? r.subject : `Re: ${r.subject || ''}`.trim(),
    inReplyTo: mid, references: [...new Set(refs)].slice(-20), quote: { intro: `On ${when}, ${cleanText(r.f)} wrote:`, text },
  };
}

/**
 * Put a finished draft (recipients, signature, files, thread) into the Drafts folder of the right mailbox.
 * Spark shows it after its next sync. There is no way to send from here.
 */
export async function directDraft({ account, replyTo, replyAll = false, to, cc, bcc, subject, body = '', files = [], box: given, pass }) {
  const d = getDb();
  const own = new Set(mailboxes().map((m) => m.address));
  const rep = replyTo ? replyParts(d, replyTo, replyAll, own) : null;
  const box = given || findMailbox(account || rep?.accountPk);
  const total = files.reduce((n, f) => n + fs.statSync(f).size, 0);
  if (total > 20 * 1024 * 1024) throw new Error('Attachments are larger than 20 MB: most mail servers will not send that.');
  const sig = signature(d, box.pk);
  const fromName = parseAddresses(d.prepare('SELECT messageFrom f FROM messages WHERE accountPk = ? AND inSent = 1 AND inDrafts = 0 ORDER BY receivedDate DESC LIMIT 1').get(box.pk)?.f)
    .find((a) => a.email === box.address)?.name || '';
  const messageId = `<${crypto.randomUUID()}@${box.address.split('@')[1]}>`;
  const final = {
    to: to?.length ? to : rep?.to || [], cc: cc?.length ? cc : rep?.cc || [], bcc: bcc || [],
    subject: subject || rep?.subject || '',
  };
  const mail = {
    ...final, from: { name: fromName, address: box.address }, messageId,
    ...(rep?.inReplyTo ? { inReplyTo: rep.inReplyTo, references: rep.references } : {}),
    text: [body, sig?.text, rep && `${rep.quote.intro}\n${rep.quote.text.replace(/^/gm, '> ')}`].filter(Boolean).join('\n\n'),
    html: `<div name="messageBodySection">${esc(body)}</div>\n${sig?.html || ''}` +
      (rep ? `\n<div name="messageReplySection">${esc(rep.quote.intro)}<br>\n<blockquote type="cite" style="margin:5px;padding-left:10px;border-left:1px solid #999">${esc(rep.quote.text)}</blockquote></div>` : ''),
    attachments: [...files.map((f) => ({ filename: path.basename(f).normalize('NFC'), path: f })), ...(sig?.images || [])],
  };
  const raw = (await nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' }).sendMail(mail)).message; // builds only
  const folder = await withClient(box, async (client) => {
    const list = await client.list();
    const spark = d.prepare('SELECT imapPath p FROM folders WHERE accountPk = ? AND (imapFlags & 512) != 0').get(box.pk)?.p;
    const target = list.find((f) => f.specialUse === '\\Drafts')?.path || list.find((f) => spark && f.path === decodeFolder(spark))?.path;
    if (!target) throw new Error('No Drafts folder on the server.');
    await client.append(target, raw, ['\\Draft', '\\Seen']);
    return target;
  }, pass);
  return { from: box.address, ...final, files: files.map((f) => path.basename(f)), folder, inThread: !!rep?.inReplyTo, signature: !!sig, messageId: messageId.slice(1, -1) };
}
