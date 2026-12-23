#!/usr/bin/env node
// Asks for an app password in a macOS dialog, checks it on the mail server and stores it in the Keychain.
// Started by spark_connect_mailbox. The password never leaves this process except to the mail server and the Keychain.
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findMailbox, withClient, storePassword } from './imap.js';
import { providerOf } from './providers.js';

const run = promisify(execFile);
const box = findMailbox(process.argv[2]);
const provider = providerOf(box.host);
const page = provider.page(box);

// These windows are read by a person, not by Claude, so they follow the language of the Mac: Russian or English.
function language() {
  try { return /^[\s(]*"?ru/i.test(execFileSync('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8' })) ? 'ru' : 'en'; } catch { return 'en'; }
}
const lang = language();
const looks = provider.looks[lang];
const T = {
  en: {
    title: 'Spark connector', cancel: 'Cancel', have: 'I have the code', openPage: 'Open the page', close: 'Close', connect: 'Connect', closeAll: 'Close anyway', back: 'Go back',
    intro: `Connecting ${box.address}\n\nThis needs an app password: a separate code for the connector only. Your usual password will not work here, do not type it.\n\n${provider.path.en}\n\nCheck that the page is open for this very mailbox.`,
    paste: `DO NOT CLOSE this window: move it aside and work in the browser. It will wait.\n\nPaste the app password here with Cmd+V (${looks}), not your usual password.\n${box.address}`,
    notYet: `${box.address} is not connected yet.\n\nIf you only wanted the window out of the way, press "Go back" and move it aside.`,
    wrong: `This does not look like an app password${provider.name && ` from ${provider.name}`} (${looks}). Do not type your usual password.\n\n`,
    done: `Done: ${box.address} is connected.\n\nThe password is in the Keychain of this Mac. To disconnect at any time, delete it on the page where you created it.`,
    failed: (m) => `It did not work: ${m}\n\n`, broken: `Could not open the window for ${box.address}. No password was saved. Ask Claude to open it again.`,
  },
  ru: {
    title: 'Коннектор Spark', cancel: 'Отмена', have: 'Пароль уже есть', openPage: 'Открыть страницу', close: 'Закрыть', connect: 'Подключить', closeAll: 'Закрыть совсем', back: 'Вернуться',
    intro: `Подключаю ящик ${box.address}\n\nНужен «пароль приложения»: отдельный код только для коннектора. Ваш обычный пароль не подойдёт, вводить его не нужно.\n\n${provider.path.ru}\n\nПроверьте, что страница открыта именно для этого ящика.`,
    paste: `НЕ ЗАКРЫВАЙТЕ это окно: отодвиньте его в сторону и работайте в браузере. Оно подождёт.\n\nВставьте сюда пароль приложения, Cmd+V (${looks}), не обычный пароль.\n${box.address}`,
    notYet: `Ящик ${box.address} ещё не подключён.\n\nЕсли вы хотели только убрать окно с экрана, нажмите «Вернуться» и отодвиньте его.`,
    wrong: `Это не похоже на пароль приложения${provider.name && ` ${provider.name}`} (${looks}). Обычный пароль вводить не нужно.\n\n`,
    done: `Готово: ${box.address} подключён.\n\nПароль лежит в Связке ключей этого мака. Отключить можно в любой момент: удалите пароль на странице, где создавали.`,
    failed: (m) => `Не получилось: ${m}\n\n`, broken: `Не получилось открыть окно для ${box.address}. Пароль не сохранён. Попросите Claude открыть его снова.`,
  },
}[lang];

// Steps only, never the password: shows later why a connection did not happen.
const LOG = path.join(process.env.SPARK_CONNECTOR_HOME || path.join(os.homedir(), 'Library/Application Support/spark-connector'), 'connect.log');
function log(step) {
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true, mode: 0o700 });
    fs.appendFileSync(LOG, `${new Date().toISOString()} ${box.address} ${step}\n`, { mode: 0o600 });
  } catch { /* the log is optional */ }
}
const isCancel = (e) => /-128/.test(String(e.stderr || ''));

/** Texts go in as arguments, never into the script itself. */
async function dialog(script, ...args) {
  const { stdout } = await run('/usr/bin/osascript', ['-e', `on run argv\nactivate\n${script}\nend run`, T.title, ...args], { timeout: 8 * 3600 * 1000 });
  return stdout.replace(/\n$/, '');
}
const say = (text, icon = 'note') => dialog(`display dialog (item 2 of argv) with title (item 1 of argv) buttons {"OK"} default button 1 with icon ${icon}`, text).catch(() => {});

try {
  const buttons = page ? [T.cancel, T.have, T.openPage] : [T.cancel, T.have];
  const choice = await dialog(`return button returned of (display dialog (item 2 of argv) with title (item 1 of argv) buttons (items 3 thru -1 of argv) default button ${buttons.length} cancel button 1 with icon note)`,
    T.intro, ...buttons);
  log(`first window: ${choice === T.openPage ? 'open the page' : 'has the code'}`);
  if (choice === T.openPage) {
    await run('/usr/bin/open', [page]);
    // Let the page be seen first: the next window comes to the front and would cover it at once.
    await new Promise((done) => setTimeout(done, 20000));
  }

  let note = '';
  for (;;) {
    let typed;
    try {
      typed = await dialog('return text returned of (display dialog (item 2 of argv) with title (item 1 of argv) default answer "" with hidden answer buttons (items 3 thru 4 of argv) default button 2 cancel button 1 with icon note)',
        note + T.paste, T.close, T.connect);
    } catch (e) {
      if (!isCancel(e)) throw e;
      const back = await dialog('return button returned of (display dialog (item 2 of argv) with title (item 1 of argv) buttons (items 3 thru 4 of argv) default button 2 with icon caution)',
        T.notYet, T.closeAll, T.back);
      if (back === T.back) continue;
      log('closed by the user'); process.exit(0);
    }
    const pass = typed.replace(/\s+/g, '');
    if (!provider.format.test(pass)) {
      log('wrong format, asked again');
      note = T.wrong;
      continue;
    }
    try {
      await withClient(box, (c) => c.list(), pass);
      await storePassword(box.address, pass);
      log('connected');
      await say(T.done);
      break;
    } catch (e) { log(`server refused: ${e.message}`); note = T.failed(e.message); }
  }
} catch (e) {
  // Cancelled by the user (-128) or left open for a whole day: just close, nothing was saved.
  const cancelled = isCancel(e) || e.killed || e.signal;
  log(cancelled ? 'cancelled in the first window or timed out' : `window failed: ${String(e.stderr || e.message).slice(-200)}`);
  // e.message of a failed command contains the whole script: never show it to the user.
  if (!cancelled) await say(T.broken, 'stop');
}
