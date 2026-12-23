// Understanding the mailbox: address book, cold offers, who is waiting for whom, important-sender watch, dates.
import {
  getDb, cleanText, fmtDate, SUMMARY_COLS, shapeSummary, resolveAccounts, originalBody, fullText, setClassifier,
} from './spark-db.js';
import { load, save, loadConfig, saveConfig } from './store.js';

const DAY = 86400;
const now = () => Math.floor(Date.now() / 1000);

// ---------- addresses ----------

const ADDR = /(?:"([^"]*)"|([^<>,;"]*?))\s*<\s*([^<>\s]+@[^<>\s]+)\s*>|([^\s<>,;"]+@[^\s<>,;"]+)/g;

/** Parse a From/To header into [{name, email}]. */
export function parseAddresses(header) {
  const out = [];
  for (const m of (header || '').matchAll(ADDR)) {
    const email = (m[3] || m[4] || '').toLowerCase();
    if (email) out.push({ email, name: cleanText(m[1] || m[2] || '').replace(/^['"]|['"]$/g, '') });
  }
  return out;
}

// Public mail services: knowing one person there says nothing about the rest of the domain.
const FREEMAIL = { has: (x) => /^(g(oogle)?mail|icloud|me|mac|aol|msn|proton(mail)?|pm|mail|gmx|web|zoho(mail)?|fastmail|hey|tutanota|tuta|ukr|i|bk|inbox|list|ya|yandex|rambler|seznam|libero|virgilio|orange|wanadoo|free|laposte|t-online|btinternet|sky|comcast|verizon|att|qq|163|126|naver|wp|o2|onet|interia)\.(com|net|me|de|it|fr|ua|ru|by|kz|cz|pl|lv|lt|ee|hu|eu|at|ch|io|org)$|^(outlook|hotmail|live|yahoo|ymail)\.[a-z.]{2,6}$/.test(x) };
const domainOf = (e) => e.slice(e.lastIndexOf('@') + 1);

// Per-snapshot cache: rebuilt only when Spark's database changes.
const cache = new WeakMap();
function people(d) {
  if (cache.has(d)) return cache.get(d);
  const mine = new Set();
  for (const a of d.prepare('SELECT accountTitle, additionalInfo FROM accounts').all()) {
    if (/@/.test(a.accountTitle || '')) mine.add(a.accountTitle.toLowerCase());
    try { const x = JSON.parse(a.additionalInfo || '{}').accountAddress; if (x) mine.add(x.toLowerCase()); } catch {}
  }
  for (const r of d.prepare('SELECT DISTINCT messageFrom f FROM messages WHERE inSent = 1').all()) {
    for (const a of parseAddresses(r.f)) mine.add(a.email);
  }
  const book = new Map();
  const touch = (a, ts, dir) => {
    let c = book.get(a.email);
    if (!c) book.set(a.email, (c = { email: a.email, names: new Map(), sent: 0, received: 0, lastSent: 0, lastReceived: 0 }));
    if (a.name && !/@/.test(a.name)) c.names.set(a.name, (c.names.get(a.name) || 0) + 1);
    if (dir === 'sent') { c.sent++; c.lastSent = Math.max(c.lastSent, ts); }
    if (dir === 'received') { c.received++; c.lastReceived = Math.max(c.lastReceived, ts); }
  };
  for (const r of d.prepare('SELECT messageFrom f, messageTo t, messageCc c, messageBcc b, inSent s, receivedDate ts FROM messages WHERE inDrafts = 0').all()) {
    if (r.s) for (const a of [r.t, r.c, r.b].flatMap(parseAddresses)) touch(a, r.ts, 'sent');
    else {
      for (const a of parseAddresses(r.f)) touch(a, r.ts, 'received');
      for (const a of [r.t, r.c].flatMap(parseAddresses)) touch(a, r.ts, null);
    }
  }
  for (const r of d.prepare('SELECT name, email FROM contacts').all()) {
    if (r.email && r.email.includes('@')) touch({ email: r.email.toLowerCase(), name: cleanText(r.name) }, 0, null);
  }
  const wroteTo = new Set();
  const wroteToDomains = new Set();
  for (const c of book.values()) if (c.sent) {
    wroteTo.add(c.email);
    if (!FREEMAIL.has(domainOf(c.email))) wroteToDomains.add(domainOf(c.email));
  }
  const myDomains = new Set([...mine].map(domainOf).filter((x) => !FREEMAIL.has(x)));
  const isMine = (e) => mine.has(e) || myDomains.has(domainOf(e));
  const res = { isMine, book, wroteTo, wroteToDomains };
  cache.set(d, res);
  return res;
}

const isKnown = (p, email) => p.isMine(email) || p.wroteTo.has(email) || p.wroteToDomains.has(domainOf(email));

// ---------- fuzzy name search, Latin <-> Cyrillic ----------

const TR = { дж: 'j', а: 'a', б: 'b', в: 'v', г: 'g', ґ: 'g', д: 'd', е: 'e', ё: 'e', є: 'e', ж: 'zh', з: 'z', и: 'i', і: 'i', ї: 'i',
  й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh',
  щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'iu', я: 'ia' };
const norm = (s) => (s || '').toLowerCase().replace(/дж|[а-яёєіїґ]/g, (c) => TR[c] ?? c)
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/['`]/g, '');
const tokens = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);
/** Consonant skeleton: "Дэвид" and "David" both give "dvd". */
function skeleton(t) {
  const x = t.replace(/ph/g, 'f').replace(/ck|c(?!h)|q/g, 'k').replace(/w/g, 'v').replace(/x/g, 'ks');
  const first = /[aeiouy]/.test(x[0]) ? 'a' : x[0];
  return first + x.slice(1).replace(/[aeiouyh]/g, '').replace(/(.)\1+/g, '$1');
}
function tokenScore(q, t) {
  if (q === t) return 1;
  if (q.length >= 3 && t.startsWith(q)) return 0.9;
  if (q.length === 2 && t.length === 3 && t.startsWith(q)) return 0.8;
  if (t.length >= 3 && q.startsWith(t) && q.length - t.length <= 2) return 0.85;
  const a = skeleton(q);
  return a.length >= 2 && a === skeleton(t) ? 0.8 : 0;
}
function nameScore(query, c) {
  const q = tokens(query);
  if (!q.length) return 0;
  const local = c.email.slice(0, c.email.indexOf('@'));
  let best = 0;
  for (const n of [...c.names.keys(), local]) {
    const t = tokens(n);
    if (!t.length) continue;
    const each = q.map((x) => Math.max(...t.map((y) => tokenScore(x, y))));
    let s = each.every((x) => x > 0) ? each.reduce((a, b) => a + b, 0) / each.length : 0;
    s = Math.max(s, tokenScore(q.join(''), t.join('')) * 0.95);
    best = Math.max(best, s);
  }
  return best;
}

const topName = (c) => [...c.names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || '';

/** Find people by (approximate) name or address. Works across alphabets. */
export function findContact({ name, limit = 10 }) {
  const d = getDb();
  const p = people(d);
  const q = String(name || '').trim();
  if (!q) throw new Error('Give a name or part of an address.');
  const list = [];
  for (const c of p.book.values()) {
    if (p.isMine(c.email)) continue;
    const score = q.includes('@') || /\.[a-z]{2,}$/i.test(q) ? (c.email.includes(q.toLowerCase()) ? 1 : 0) : nameScore(q, c);
    if (score > 0) list.push({ c, score, weight: c.sent * 3 + c.received });
  }
  list.sort((a, b) => b.score - a.score || b.weight - a.weight);
  return {
    query: q, found: list.length,
    contacts: list.slice(0, limit).map(({ c, score }) => ({
      name: topName(c), email: c.email, match: Math.round(score * 100) / 100,
      youWrote: c.sent, theyWrote: c.received, last: fmtDate(Math.max(c.lastSent, c.lastReceived)),
    })),
  };
}

/** Turn names into addresses; throws with the candidates when it is not obvious who is meant. */
export function resolveRecipients(value) {
  const items = (Array.isArray(value) ? value : value ? String(value).split(/[,;]\s*/) : []).map((s) => s.trim()).filter(Boolean);
  return items.map((item) => {
    const direct = parseAddresses(item);
    if (direct.length) return direct[0].email;
    const { contacts } = findContact({ name: item, limit: 6 });
    if (!contacts.length) throw new Error(`No address found for "${item}". Give the email address.`);
    const w = (c) => c.youWrote * 3 + c.theyWrote;
    const [a, ...rest] = contacts;
    const rival = rest.filter((c) => c.match >= a.match - 0.1).sort((x, y) => w(y) - w(x))[0];
    if (a.match >= 0.8 && w(a) > 0 && (!rival || w(a) >= 5 * Math.max(w(rival), 1))) return a.email;
    throw new Error(`"${item}" matches several people: ${contacts.map((c) => `${c.name || '?'} <${c.email}>`).join('; ')}`);
  });
}

// ---------- message understanding ----------

const QUOTE = new RegExp([
  String.raw`\n\s*On .{5,200}?wrote:`, String.raw`\n\s*From:\s.+\n`, String.raw`\n-{3,}\s*(Original|Forwarded|Пересл)`,
  String.raw`\n\s*_{10,}`, String.raw`\n.{5,160}(пише|написал\(?а?\)?|написав|писал\(?а?\)?)\s*:`, String.raw`\n\s*(От|Від):\s.+\n`,
  String.raw`\n\s*Get Outlook for`, String.raw`\n\s*Sent from my `,
].join('|'), 's');

/** Only what the sender typed: without the quoted history below. */
function ownText(d, id, snippet) {
  const body = '\n' + (originalBody(d, id) || fullText(d, id) || snippet || '');
  const m = QUOTE.exec(body);
  return (m ? body.slice(0, m.index) : body).trim();
}

const AUTO_FROM = /no-?_?reply|do-?not-?reply|notif|mailer-daemon|postmaster|newsletter|security@|alerts?@|automat/i;
const AUTO_SUBJ = /^(automatic reply|auto(matic)?[- ]?(reply|response)|out of office|автоответ|автоматическ|undeliver|delivery status)/i;
const ASKS = /\?|\b(please|could you|can you|would you|let me know|kindly|confirm|need(ed)? (your|you|the|to)|waiting for|asap|urgent|request|advise|send (me|us|over)|provide|sign|fill)\b|пожалуйста|прошу|просьба|можете|можешь|нужн[аоы]|подскаж|пришлите|скиньте|подтверд|будь ласка|чи можна|надішліть|потрібн|просим|дякую заздалегідь/i;
const POLITE = /(if you (have|need|require) any|should you (have|need)|any (further|other|additional) (questions?|quer|assistance|information))[^.!?\n]*[.!?]?|please (see|find|note|be aware|contact us|feel free)[^.!?\n]*[.!?]?|\bI (can |am happy to |hereby )?(confirm|acknowledge)\b|thank(s| you) for (your|the|letting|contacting)[^.!?\n]*|did you know[^?\n]*\?|https?:\/\/\S+|did not request[^.\n]*/gi;
// Words of your own trade go to config.json: "requestWords" (such an email expects an answer) and "autoSenders" (a robot, never expects one).
const hasWord = (list, text) => { const t = text.toLowerCase(); return (list || []).some((w) => w && t.includes(String(w).toLowerCase())); };
const asksFor = (text) => { const t = text.replace(POLITE, ' '); return ASKS.test(t) || hasWord(loadConfig().requestWords, t.slice(0, 1500)); };
const AUTO_TEXT = /reply above this line|thank you for contacting|we (aim|will|endeavou?r) to (respond|reply)|currently taking .{0,20}hours to respond|has been received and|this is an automat/i;

const COLD_WORDS = [
  /\bseo\b|search engine|search visibility|backlinks?|domain authority/i, /first page|page (one|1) (of|on)|rank(ing)?\b.{0,25}(google|#|higher|page)|\btop (of )?google/i,
  /website (review|audit|redesign|design|development|traffic)|(re)?design(ing)? your (web)?site|smarter website|better websites?|slow loading|your business deserves|web (design|development)/i,
  /app development|mobile app (design|develop)|software development (company|services)/i, /lead generation|qualified (leads|visitors|traffic)|more (traffic|leads|customers|visitors)/i,
  /price list|our (packages|pricing|proposal)|send you (our|a) (proposal|quote|pricing|packages)|affordable (price|package|rate)/i,
  /attract(s| and convert)? .{0,12}(visitors|customers|clients)|free (website |seo )?(audit|consultation|mock-?up|demo)|(website|site)[^.\n]{0,40}(noticed|came across|going through|checking)|(noticed|came across|going through|checking) [^.\n]{0,60}(www\.|website|site)/i,
  /digital marketing|social media marketing|guest post|sponsored post|link insertion|explainer video/i,
];

function coldOffer(d, r, p) {
  const from = parseAddresses(r.from)[0]?.email || '';
  if (!from || isKnown(p, from)) return false;
  const text = `${r.subject || ''}\n${ownText(d, r.id, r.snippet)}`.slice(0, 4000);
  const hits = COLD_WORDS.filter((re) => re.test(text)).length;
  const to = parseAddresses(r.to).map((a) => a.email);
  const massMail = !to.length || (to.length === 1 && to[0] === from); // everyone else hidden in Bcc
  return hits >= 2 || (hits === 1 && massMail);
}

function missingAttachment(d, r, p) {
  const from = parseAddresses(r.from)[0]?.email || '';
  if (!from || isKnown(p, from) || r.attachments > 0 || r.category !== 1) return false;
  if (!/\battach(ed|ment|ments|ing)?\b|вложени|во вложении|прикреп|прикріп|вкладенн/i.test(ownText(d, r.id, r.snippet))) return false;
  return !d.prepare('SELECT 1 FROM messageAttachment WHERE messagePk = ? LIMIT 1').get(r.id);
}

setClassifier((d, r) => {
  const p = people(d);
  const cold = coldOffer(d, r, p);
  return { cold, missingAttachment: !cold && missingAttachment(d, r, p) };
});

// ---------- who is waiting for whom ----------

/** Conversations where you owe an answer, and where others owe you one. */
export function waiting({ account, days = 30, minDays = 3, limit = 25 } = {}) {
  const d = getDb();
  const p = people(d);
  const robots = loadConfig().autoSenders;
  const pks = resolveAccounts(d, account);
  const since = now() - days * DAY;
  const rows = d.prepare(`
    SELECT ${SUMMARY_COLS}, m.category, m.inSent, m.accountPk, m.messageCc AS cc, m.messageBcc AS bcc
    FROM messages m JOIN accounts a ON a.pk = m.accountPk
    WHERE m.inTrash = 0 AND m.inDrafts = 0 AND m.receivedDate >= ?
      ${pks ? `AND m.accountPk IN (${pks.map(() => '?').join(',')})` : ''}
    ORDER BY m.receivedDate ASC`).all(since, ...(pks || []));
  const last = new Map();
  for (const r of rows) last.set(r.threadId ? `t${r.accountPk}:${r.threadId}` : `m${r.id}`, r);

  const youOwe = [];
  const theyOwe = [];
  let continuedElsewhere = 0;
  for (const r of last.values()) {
    const age = Math.floor((now() - r.ts) / DAY);
    if (AUTO_SUBJ.test(r.subject || '') || hasWord(robots, `${r.inSent ? '' : r.from} ${r.subject || ''}`)) continue;
    if (r.inSent) {
      const to = [r.to, r.cc].flatMap(parseAddresses).filter((a) => !p.isMine(a.email) && !AUTO_FROM.test(a.email));
      if (!to.length || age < minDays) continue;
      const text = ownText(d, r.id, r.snippet);
      if (!asksFor(text) || /acknowledg|unsubscribe/i.test(r.subject || '')) continue; // a report or a thank-you does not wait for an answer
      if (to.some((a) => (p.book.get(a.email)?.lastReceived || 0) > r.ts)) { continuedElsewhere++; continue; }
      theyOwe.push({ id: r.id, sent: fmtDate(r.ts), daysWaiting: age, account: r.account,
        to: to.map((a) => a.name || a.email).join(', '), subject: r.subject, text: cleanText(text).slice(0, 300) });
    } else {
      const from = parseAddresses(r.from)[0];
      if (!from || p.isMine(from.email) || AUTO_FROM.test(from.email)) continue;
      if (r.category !== 1 && !p.wroteTo.has(from.email)) continue;
      if (coldOffer(d, r, p)) continue;
      if ((p.book.get(from.email)?.lastSent || 0) > r.ts) { continuedElsewhere++; continue; }
      const text = ownText(d, r.id, r.snippet);
      if (AUTO_TEXT.test(text)) continue; // "we received your email" robots
      youOwe.push({ id: r.id, received: fmtDate(r.ts), daysWaiting: age, account: r.account, from: from.name || from.email,
        email: from.email, subject: r.subject, asksSomething: asksFor(`${r.subject || ''}\n${text}`), attachments: r.attachments || 0,
        text: cleanText(text).slice(0, 300) });
    }
  }
  // One line per person: the newest request first, their other open emails listed under it.
  const byPerson = new Map();
  for (const x of youOwe.sort((a, b) => b.asksSomething - a.asksSomething || a.daysWaiting - b.daysWaiting)) {
    const top = byPerson.get(x.email);
    if (!top) { byPerson.set(x.email, x); continue; }
    if (cleanText(top.text) === cleanText(x.text)) continue; // same email delivered to two mailboxes
    (top.alsoOpen ||= []).push({ id: x.id, received: x.received, subject: x.subject, text: x.text.slice(0, 100) });
  }
  const persons = [...byPerson.values()];
  const needReply = persons.filter((x) => x.asksSomething).map(({ asksSomething, ...x }) => x);
  const probablyNot = persons.filter((x) => !x.asksSomething).map((x) => ({ id: x.id, received: x.received, from: x.from, subject: x.subject, text: x.text.slice(0, 120) }));
  theyOwe.sort((a, b) => b.daysWaiting - a.daysWaiting);
  return {
    period: `last ${days} days`,
    youHaveNotAnswered: { people: needReply.length, items: needReply.slice(0, limit) },
    probablyNoReplyNeeded: { people: probablyNot.length, items: probablyNot.slice(0, limit) },
    noAnswerToYou: { total: theyOwe.length, minDays, items: theyOwe.slice(0, limit) },
    continuedElsewhere,
    note: 'The split is a keyword guess: read the text and judge. An answer by phone or in person is invisible here. ' +
      'continuedElsewhere = skipped because the same person was written to later in another thread.',
  };
}

// ---------- important senders ----------

/** Manage the list of important senders. */
export function watchList({ action = 'list', who, label } = {}) {
  const cfg = loadConfig();
  if (action !== 'list') {
    if (!who) throw new Error('Give an address or a domain.');
    const raw = who.trim().toLowerCase().replace(/^@/, '');
    if (action === 'add') {
      const match = raw.includes('@') || /^[a-z0-9.-]+\.[a-z]{2,}$/.test(raw) ? raw : resolveRecipients(who)[0];
      if (!cfg.watch.some((w) => w.match === match)) cfg.watch.push({ match, label: label || who.trim() });
    } else if (action === 'remove') {
      const before = cfg.watch.length;
      cfg.watch = cfg.watch.filter((w) => w.match !== raw && (w.label || '').toLowerCase() !== who.trim().toLowerCase());
      if (cfg.watch.length === before) throw new Error(`"${who}" is not on the list. It has: ${cfg.watch.map((w) => w.match).join(', ') || 'nothing'}`);
    } else throw new Error('action: list, add or remove');
    saveConfig(cfg);
  }
  return { watch: cfg.watch };
}

/** New emails from important senders since the previous check. */
export function watchCheck({ peek = false } = {}) {
  const d = getDb();
  const { watch } = loadConfig();
  if (!watch.length) return { new: 0, messages: [], note: 'The list of important senders is empty. Add some with spark_watch_list.' };
  const state = load('watch-state', { lastPk: null, checkedAt: null });
  const maxPk = d.prepare('SELECT max(pk) m FROM messages').get().m || 0;
  // pk grows with arrival order, so late-synced mail is not missed. The first check covers the last 3 hours.
  const rows = d.prepare(`SELECT ${SUMMARY_COLS} FROM messages m JOIN accounts a ON a.pk = m.accountPk
    WHERE m.inSent = 0 AND m.inTrash = 0 AND m.pk > ? AND m.receivedDate > ? ORDER BY m.receivedDate ASC`)
    .all(state.lastPk ?? 0, now() - (state.lastPk === null ? 3 * 3600 : 4 * DAY));
  const messages = [];
  for (const r of rows) {
    const from = parseAddresses(r.from)[0]?.email || '';
    const hit = watch.find((w) => (w.match.includes('@') ? from === w.match : domainOf(from) === w.match || domainOf(from).endsWith('.' + w.match)));
    if (!hit) continue;
    const s = shapeSummary(r);
    messages.push({ id: s.id, date: s.date, who: hit.label, from: s.from, account: s.account, subject: s.subject,
      attachments: s.attachments, text: cleanText(ownText(d, r.id, r.snippet)).slice(0, 500) });
  }
  if (!peek) save('watch-state', { lastPk: maxPk, checkedAt: new Date().toISOString() });
  return { new: messages.length, previousCheck: state.checkedAt, messages,
    newestSyncedMessage: fmtDate(d.prepare('SELECT max(receivedDate) t FROM messages').get().t) };
}

// ---------- dates and deadlines ----------

const MONTHS = [
  ['jan', 'январ', 'січ'], ['feb', 'феврал', 'лют'], ['mar', 'март', 'берез'], ['apr', 'апрел', 'квіт'], ['may', 'мая', 'май', 'трав'],
  ['jun', 'июн', 'черв'], ['jul', 'июл', 'лип'], ['aug', 'август', 'серп'], ['sep', 'сентябр', 'верес'], ['oct', 'октябр', 'жовт'],
  ['nov', 'ноябр', 'листоп'], ['dec', 'декабр', 'груд']];
const MON = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|' +
  '(?:январ|феврал|апрел|июн|июл|сентябр|октябр|ноябр|декабр)[ьяюе]|марта?|мая|августа?|(?:січ|лют|берез|квіт|трав|черв|лип|серп|верес|жовт|листопад|груд)[а-яії]*';
const L = '(?<![\\p{L}\\p{N}])';
const R = '(?![\\p{L}\\p{N}])';
const DATE_RES = [
  [new RegExp(`${L}(\\d{1,2})(?:st|nd|rd|th|-?го)?\\s+(?:of\\s+)?(${MON})${R}\\.?,?(?:\\s+(20\\d\\d|[2-3]\\d)(?![\\p{L}\\p{N}:]))?`, 'giu'), (m) => [m[1], m[2], m[3]]],
  [new RegExp(`(?<!\\d(?:st|nd|rd|th)?\\s)${L}(${MON})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?${R}(?:,?\\s+(20\\d\\d)${R})?`, 'giu'), (m) => [m[2], m[1], m[3]]],
  [new RegExp(`${L}(\\d{1,2})[./](\\d{1,2})[./](20\\d\\d|\\d\\d)${R}`, 'gu'), (m) => [m[1], +m[2], m[3]]],
  [new RegExp(`${L}(20\\d\\d)-(\\d{2})-(\\d{2})${R}`, 'gu'), (m) => [m[3], +m[2], m[1]]],
];
const EVENTISH = /appointment|meeting|deadline|\bdue\b|\bby\b|before|no later|until|inspect|visit|interview|closing|expir|survey|deliver|collect|arriv|\bcall\b|schedul|book(ed|ing)|install|срок|\bдо\b|встреч|запис|приедет|осмотр|проверк|зустріч|термін/iu;

function monthIndex(x) {
  if (typeof x === 'number') return x - 1;
  const t = x.toLowerCase();
  return MONTHS.findIndex((v) => v.some((a) => t.startsWith(a)));
}

/** Future dates mentioned in recent emails: candidates for calendar events. */
export function findDates({ days = 14, account, id, limit = 30 } = {}) {
  const d = getDb();
  const p = people(d);
  const pks = resolveAccounts(d, account);
  const cond = id ? 'm.pk = ?' : `m.receivedDate >= ? AND m.inSent = 0 AND m.inTrash = 0 AND coalesce(m.category, 0) != 3
    ${pks ? `AND m.accountPk IN (${pks.map(() => '?').join(',')})` : ''}`;
  const rows = d.prepare(`SELECT ${SUMMARY_COLS}, m.category FROM messages m JOIN accounts a ON a.pk = m.accountPk
    WHERE ${cond} ORDER BY m.receivedDate DESC`).all(...(id ? [Number(id)] : [now() - days * DAY, ...(pks || [])]));
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const out = [];
  const seen = new Set();
  for (const r of rows) {
    if (!id && coldOffer(d, r, p)) continue;
    const text = `${r.subject || ''}\n${ownText(d, r.id, r.snippet)}`.slice(0, 12000);
    for (const [re, pick] of DATE_RES) for (const m of text.matchAll(re)) {
      const [dd, mm, yy] = pick(m);
      const mi = monthIndex(mm);
      const day = Number(dd);
      if (mi < 0 || mi > 11 || day < 1 || day > 31) continue;
      const sent = new Date(r.ts * 1000);
      let year = yy ? Number(yy) + (String(yy).length === 2 ? 2000 : 0) : sent.getFullYear();
      let when = new Date(year, mi, day);
      if (!yy && when < new Date(sent.getFullYear(), sent.getMonth(), sent.getDate() - 30)) when = new Date(++year, mi, day);
      if (when.getMonth() !== mi || when < today || when - today > 400 * DAY * 1000) continue;
      const ctx = text.slice(Math.max(0, m.index - 110), m.index + m[0].length + 90);
      const iso = `${year}-${String(mi + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      const key = `${r.threadId || r.id}:${iso}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const near = text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 60).replace(m[0], ' ');
      const t = /(?<!\d)(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b|(?<![\d.])([01]?\d|2[0-3]):([0-5]\d)(?!\d)/i.exec(near);
      const time = t ? (t[3] ? `${String((+t[1] % 12) + (/pm/i.test(t[3]) ? 12 : 0)).padStart(2, '0')}:${t[2] || '00'}`
        : `${t[4].padStart(2, '0')}:${t[5]}`) : null;
      out.push({ date: iso, time, likely: EVENTISH.test(ctx), emailId: r.id, from: parseAddresses(r.from)[0]?.name || r.from,
        subject: r.subject, received: fmtDate(r.ts), context: cleanText(ctx) });
    }
  }
  out.sort((a, b) => b.likely - a.likely || a.date.localeCompare(b.date));
  return { checkedEmails: rows.length, found: out.length, dates: out.slice(0, limit),
    note: 'Candidates found by pattern: read the context, then propose calendar events and create them only after the user agrees.' };
}
