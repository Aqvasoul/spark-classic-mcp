// Talking to the running Spark app: AppleScript (which email is open) and the readdle-spark:// URL scheme (drafts).
// Nothing here sends email: drafts open in a Spark window and the user presses Send.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { getDb, getEmail, resolveDestination } from './spark-db.js';
import { resolveRecipients } from './insights.js';
import { directDraft, findMailbox, isConnected } from './imap.js';
import { loadConfig, saveConfig } from './store.js';

const run = promisify(execFile);

async function osascript(lines) {
  const args = lines.flatMap((l) => ['-e', l]);
  try {
    const { stdout } = await run('/usr/bin/osascript', args, { timeout: 15000 });
    return stdout.trim();
  } catch (e) {
    const msg = String(e.stderr || e.message);
    if (/-1743|not allowed|Not authorized/i.test(msg)) {
      throw new Error('macOS did not allow controlling Spark. System Settings > Privacy & Security > Automation > node: switch Spark on.');
    }
    if (/-600|isn.t running|not running/i.test(msg)) throw new Error('Spark is not running. Open Spark and try again.');
    throw new Error('AppleScript: ' + msg.trim());
  }
}

/** Decode Spark backlink: readdle-spark://bl=<base64 of "A:account;ID:message-id;gID:gmail-id;…"> */
export function decodeBacklink(link) {
  const m = /bl=([^&]+)/.exec(link || '');
  if (!m) return null;
  const b64 = decodeURIComponent(m[1]).replace(/\s+/g, '');
  const text = Buffer.from(b64, 'base64').toString('utf8');
  const out = { raw: text };
  for (const part of text.split(';')) {
    const i = part.indexOf(':');
    if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

/** The email currently selected/open in Spark, read in full from the database. */
export async function getOpenEmail({ maxChars } = {}) {
  const res = await osascript([
    'tell application "Spark"',
    'if not (HasSelectedMessage) then return "NONE"',
    'return (GetSelectedMessageTitle) & linefeed & (GetSelectedMessageBacklink)',
    'end tell',
  ]);
  if (res === 'NONE' || !res) return { open: false, note: 'No email is selected in Spark right now.' };
  const [title, ...rest] = res.split('\n');
  const backlink = rest.join('').trim();
  const bl = decodeBacklink(backlink) || {};

  const d = getDb();
  let row = null;
  if (bl.ID) row = d.prepare('SELECT pk FROM messages WHERE messageId = ? OR messageId = ? ORDER BY receivedDate DESC').get(bl.ID, `<${bl.ID}>`);
  if (!row && bl.gID && /^\d+$/.test(bl.gID)) row = d.prepare('SELECT pk FROM messages WHERE gmailMessageId = ?').get(Number(bl.gID));
  if (!row && title) row = d.prepare('SELECT pk FROM messages WHERE subject = ? ORDER BY receivedDate DESC').get(title);
  if (!row) {
    return { open: true, title, account: bl.A || null, found: false,
      note: 'The email is open in Spark but not in its database yet. Try again in a few seconds.' };
  }
  return { open: true, ...getEmail({ id: row.pk, maxChars }), sparkLink: backlink };
}

const HOME = os.homedir();

/** Files the user may attach: real files in the home folder, not hidden and not in ~/Library (Google Drive is fine). */
function checkAttachable(file) {
  const p = path.resolve(String(file).replace(/^~(?=$|\/)/, HOME));
  const real = fs.existsSync(p) ? fs.realpathSync(p) : null;
  if (!real || !fs.statSync(real).isFile()) throw new Error(`File not found: ${file}`);
  const rel = path.relative(HOME, real);
  const parts = rel.split(path.sep);
  const cloud = parts[0] === 'Library' && parts[1] === 'CloudStorage';
  if (parts[0] === '..' || (parts[0] === 'Library' && !cloud) || parts.some((x) => x.startsWith('.'))) {
    throw new Error(`This file may not be attached (hidden, in ~/Library or outside the home folder): ${file}`);
  }
  return real;
}

/** Put files on the clipboard as files: Cmd+V in a Spark draft attaches them. */
async function filesToClipboard(files) {
  await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('AppKit');
function run(argv) {
  var pb = $.NSPasteboard.generalPasteboard; pb.clearContents;
  return pb.writeObjects($(argv.map(function (p) { return $.NSURL.fileURLWithPath(p); }))) ? 'ok' : 'fail';
}`, ...files], { timeout: 15000 });
}

function textToClipboard(text) {
  return new Promise((resolve, reject) => {
    const c = execFile('/usr/bin/pbcopy', { env: { ...process.env, LC_ALL: 'en_US.UTF-8' } }, (e) => (e ? reject(e) : resolve()));
    c.stdin.end(text);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** After a direct draft: wait a little for Spark to sync it, then show it. */
async function showDraft(messageId, seconds = 20) {
  for (let i = 0; i < seconds; i += 2) {
    await sleep(2000);
    const r = getDb().prepare('SELECT pk FROM messages WHERE messageId = ? OR messageId = ?').get(messageId, `<${messageId}>`);
    if (r) { await openLink(r.pk); return true; }
  }
  return false;
}

/**
 * Prepare an email. With account or replyTo and a connected mailbox: a finished draft (sender, files, thread, signature) in Drafts.
 * Otherwise: a pre-filled window in Spark, files on the clipboard. The user reviews and presses Send in both cases.
 */
export async function createDraft({ to, cc, bcc, subject = '', body = '', attach, account, replyTo, replyAll }) {
  if (account || replyTo) {
    const pk = replyTo ? getDb().prepare('SELECT accountPk FROM messages WHERE pk = ?').get(Number(replyTo))?.accountPk : null;
    if (replyTo && !pk) throw new Error(`No email with id ${replyTo}.`);
    const box = findMailbox(account || pk);
    if (await isConnected(box.address)) {
      const files = (Array.isArray(attach) ? attach : attach ? [attach] : []).map(checkAttachable);
      const r = await directDraft({ account: box.address, replyTo, replyAll, to: resolveRecipients(to), cc: resolveRecipients(cc), bcc: resolveRecipients(bcc), subject, body, files });
      const shown = await showDraft(r.messageId);
      return { draftSaved: true, ...r, openedInSpark: shown,
        note: (shown ? 'The draft is open in Spark' : 'The draft is in Drafts and shows up in Spark after its next sync') + ': the user checks it and presses Send.' };
    }
    if (replyTo) {
      // Without a direct line a reply goes in two steps, because the clipboard holds one thing at a time: text, then files.
      const files = (Array.isArray(attach) ? attach : attach ? [attach] : []).map(checkAttachable);
      if (files.length && !body) {
        await filesToClipboard(files);
        return { fileOnClipboard: files, note: 'The file is on the clipboard: click into the text of the open reply and press Cmd+V. Then check it and press Send.' };
      }
      const r = await openEmail({ id: replyTo, reply: body });
      return files.length ? { ...r, filesNext: files, note: `${r.note} Do not send yet: once the text is pasted, the user says so and you put the file on the clipboard (this same call with replyTo and attach, without body).` } : r;
    }
  }
  const people = { recipient: resolveRecipients(to), cc: resolveRecipients(cc), bcc: resolveRecipients(bcc) };
  const bad = Object.values(people).flat().filter((r) => !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(r));
  if (bad.length) throw new Error(`Invalid address: ${bad.join(', ')}`);
  const files = (Array.isArray(attach) ? attach : attach ? [attach] : []).map(checkAttachable);
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(people)) if (v.length) q.set(k, v.join(','));
  if (subject) q.set('subject', subject);
  // Spark treats the URL body as HTML: plain line breaks are dropped, only <br> works (tested).
  // Escape &, <, > first so text like "<name@example.com>" or "A & B" is shown literally.
  if (body) {
    const html = String(body).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\r\n|\r|\n/g, '<br>');
    q.set('body', html);
  }
  const url = 'readdle-spark://compose?' + q.toString().replace(/\+/g, '%20');
  if (url.length > 60000) throw new Error('The text is too long for a draft link. Shorten the body.');
  if (files.length) await filesToClipboard(files);
  await run('/usr/bin/open', [url], { timeout: 15000 });
  return {
    opened: true, to: people.recipient, cc: people.cc, bcc: people.bcc, subject,
    fileOnClipboard: files.length ? files : undefined,
    note: (files.length ? 'The file is on the clipboard: press Cmd+V in the opened email to attach it. ' : '') +
      'Check the From field and the recipients, then press Send.',
  };
}

/** Open an email in its own Spark window. background keeps the user's current window in front. */
export async function openLink(id, background = false) {
  const r = getDb().prepare(`SELECT m.messageId mid, CAST(m.gmailMessageId AS TEXT) gid, m.subject, m.messageFrom AS "from", a.additionalInfo info
    FROM messages m JOIN accounts a ON a.pk = m.accountPk WHERE m.pk = ?`).get(Number(id));
  if (!r) throw new Error(`No email with id ${id}.`);
  let address = '';
  try { address = JSON.parse(r.info || '{}').accountAddress || ''; } catch {}
  if (!address || !r.mid) throw new Error('Cannot build a Spark link for this email.');
  const raw = `A:${address};ID:${r.mid.replace(/^<|>$/g, '')}` + (r.gid && r.gid !== '0' ? `;gID:${r.gid}` : '');
  await run('/usr/bin/open', [...(background ? ['-g'] : []), 'readdle-spark://bl=' + encodeURIComponent(Buffer.from(raw).toString('base64'))], { timeout: 15000 });
  return r;
}

/** Open an email; optionally put a prepared reply on the clipboard. */
export async function openEmail({ id, reply }) {
  if (reply) await textToClipboard(String(reply));
  const r = await openLink(id);
  return { opened: true, subject: r.subject, from: r.from,
    note: reply ? 'The email is open and the reply text is on the clipboard: press Reply, then Cmd+V, check it and press Send. The answer stays in the thread and goes from the right mailbox.'
      : 'The email is open in its own Spark window.' };
}

// ---------- templates of routine emails ----------

function newestFile(folder, pattern) {
  const root = resolveDestination(folder);
  const re = new RegExp('^' + String(pattern || '*').normalize('NFC').split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  let best = null;
  const walk = (dir, depth) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (/^(\.|~\$)/.test(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); continue; }
      if (!re.test(e.name.normalize('NFC'))) continue;
      const t = fs.statSync(p).mtimeMs;
      if (!best || t > best.t) best = { p, t };
    }
  };
  if (!fs.existsSync(root)) throw new Error(`Folder not found: ${root}`);
  walk(root, 0);
  if (!best) throw new Error(`No file matching "${pattern}" in ${root}.`);
  return best;
}

/** Saved routine emails: recipients, subject, text and the newest file from a folder. */
export async function template({ action = 'list', name, preview = false, ...t } = {}) {
  const cfg = loadConfig();
  if (action === 'list') return { templates: cfg.templates };
  if (!name) throw new Error('Give the template name.');
  const key = Object.keys(cfg.templates).find((k) => k.toLowerCase() === name.trim().toLowerCase());
  if (action === 'delete') {
    if (!key) throw new Error(`No template named "${name}".`);
    delete cfg.templates[key]; saveConfig(cfg); return { deleted: key };
  }
  if (action === 'save') {
    const next = { ...(key ? cfg.templates[key] : {}) };
    for (const k of ['to', 'cc', 'bcc']) if (t[k] !== undefined) next[k] = resolveRecipients(t[k]);
    if (t.account !== undefined) next.account = findMailbox(t.account).address;
    for (const k of ['subject', 'body', 'folder', 'filePattern']) if (t[k] !== undefined) next[k] = t[k];
    if (!next.to?.length) throw new Error('A template needs at least one recipient (to).');
    if (next.folder) resolveDestination(next.folder);
    cfg.templates[key || name.trim()] = next; saveConfig(cfg);
    return { saved: key || name.trim(), template: next };
  }
  if (action !== 'use') throw new Error('action: list, save, use or delete');
  if (!key) throw new Error(`No template named "${name}". Available: ${Object.keys(cfg.templates).join(', ') || 'none yet'}`);
  const tpl = { ...cfg.templates[key], ...Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined)) };
  const warnings = [];
  let file = null;
  if (tpl.folder) {
    const f = newestFile(tpl.folder, tpl.filePattern);
    file = f.p;
    const age = Math.floor((Date.now() - f.t) / 86400000);
    if (age >= 6) warnings.push(`The file was changed ${age} days ago: check that it is the latest version.`);
  }
  const today = new Date().toLocaleDateString('sv-SE');
  const fill = (s) => (s || '').replace(/\{fileName\}/g, file ? path.basename(file, path.extname(file)) : '').replace(/\{date\}/g, today);
  const subject = fill(tpl.subject);
  const sent = getDb().prepare(`SELECT max(receivedDate) t FROM messages WHERE inSent = 1 AND inDrafts = 0 AND inTrash = 0 AND subject = ? AND messageTo LIKE ?`)
    .get(subject, `%${tpl.to[0]}%`).t;
  if (sent && Date.now() / 1000 - sent < 5 * 86400) {
    warnings.push(`An email with this subject already went out on ${new Date(sent * 1000).toLocaleString('sv-SE').slice(0, 16)}: do not send it twice.`);
  }
  const draft = { to: tpl.to, cc: tpl.cc, bcc: tpl.bcc, subject, body: fill(tpl.body), attach: file || undefined, account: tpl.account };
  if (preview) return { preview: true, ...draft, warnings };
  return { ...(await createDraft(draft)), warnings };
}
