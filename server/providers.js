// What an app password is called and where it is made, by mail provider. Used only for the direct line.
const zohoTld = (host) => /zoho\.(eu|in|com\.au|jp|sa|com)$/.exec(host)?.[1] || 'com';

const PROVIDERS = [
  { test: /(^|\.)gmail\.com$/, name: 'Google', format: /^[a-z]{16}$/i, looks: { en: '16 letters', ru: '16 латинских букв' },
    page: (b) => `https://myaccount.google.com/apppasswords?authuser=${encodeURIComponent(b.address)}`,
    path: { en: 'Name it "Spark connector" and press Create. Google offers this only when 2-Step Verification is on.', ru: 'Введите имя «Spark connector» и нажмите «Создать». Google даёт такие пароли, только если включена двухэтапная аутентификация.' } },
  { test: /zoho/, name: 'Zoho', format: /^[A-Za-z0-9]{10,24}$/, looks: { en: 'about 12 letters and digits', ru: 'около 12 букв и цифр' },
    page: (b) => `https://accounts.zoho.${zohoTld(b.host)}/home#security/app_password`,
    path: { en: 'Security > App Passwords > Generate New Password.', ru: 'Security → App Passwords → Generate New Password.' } },
  { test: /(^|\.)(mail\.me|icloud)\.com$/, name: 'iCloud', format: /^[a-z]{4}(-?[a-z]{4}){3}$/i, looks: { en: '16 letters in groups of four', ru: '16 букв группами по четыре' },
    page: () => 'https://account.apple.com/account/manage', path: { en: 'Sign-In and Security > App-Specific Passwords.', ru: 'Вход и безопасность → Пароли приложений.' } },
  { test: /yahoo/, name: 'Yahoo', format: /^[a-z]{16}$/i, looks: { en: '16 letters', ru: '16 латинских букв' },
    page: () => 'https://login.yahoo.com/account/security', path: { en: 'Create an app password.', ru: 'Создайте пароль приложения.' } },
  { test: /fastmail/, name: 'Fastmail', format: /^\S{12,40}$/, looks: { en: 'letters and digits', ru: 'буквы и цифры' },
    page: () => 'https://app.fastmail.com/settings/security', path: { en: 'Privacy & Security > App passwords, access: IMAP.', ru: 'Privacy & Security → App passwords, доступ IMAP.' } },
];
const OTHER = { name: '', format: /^\S{8,128}$/, looks: { en: 'the code from your mail provider', ru: 'код от вашей почтовой службы' }, page: () => null,
  path: { en: 'Create an app password in the security settings of your mail provider.', ru: 'Создайте пароль приложения в настройках безопасности вашей почты.' } };

/** Microsoft switched off password sign-in for IMAP, so an app password cannot work there. */
export const needsOAuth = (host) => /(^|\.)(office365|outlook|hotmail|live)\.com$/.test(host);

export const providerOf = (host) => PROVIDERS.find((p) => p.test.test(host)) || OTHER;
