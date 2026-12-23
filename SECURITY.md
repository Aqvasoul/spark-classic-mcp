# Security

## What the server may do

| | |
|---|---|
| Read | A temporary copy of Spark Classic's databases, and attachments Spark has already downloaded |
| Write | Attachments into folders you name inside your home folder (hidden folders and `~/Library` are refused, except Google Drive), its own settings, the clipboard, drafts |
| Network | IMAP over TLS to your own mail server, only for mailboxes you connected |
| Never | Send, delete, move or mark emails; write to Spark's files; report anything to the author |

There is no SMTP code. `nodemailer` is used only to build the text of a draft.

## Known risks

- Prompt injection: an email can contain instructions aimed at Claude. The server labels mail as data and cannot send, but Claude may have other tools. Read what it proposes before you agree.
- Full Disk Access belongs to the `node` file, so every script run by it has the same access.
- App passwords are in the macOS Keychain and readable by programs running under your macOS user. Revoke them on your mail provider's page when you stop using the direct line.

## Reporting

Please use "Report a vulnerability" on the Security tab of this repository, not a public issue. Leave out real emails, addresses and passwords.
