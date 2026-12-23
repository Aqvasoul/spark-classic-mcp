# Spark Classic MCP (unofficial)

An MCP server that lets Claude Desktop work with the mail in **Spark Classic** on your Mac. It finds emails, sums up the day, lists who is still waiting for your answer, saves attachments and prepares drafts. It cannot send email. This is a deliberate safety limit, so that nothing goes out automatically without you seeing it: you always press Send in Spark yourself.

Русское описание: [README.ru.md](README.ru.md)

> Not made, endorsed or supported by Readdle, Spark Mail Limited or Anthropic. Works only with Spark Classic 2.11.x, the older free app (tested with 2.11.72 on macOS 27). If you use the newer Spark Desktop, take the official [Spark for Claude](https://github.com/readdle/spark-claude-extension) instead.

## What you can ask

- "What came in today? Skip the newsletters."
- "Who have I not answered this month, and who has not answered me?"
- "Read the email I have open and draft a reply."
- "Save every PDF from Lucas since September into my Google Drive, folder Orders."
- "Find the attachment that mentions oak chairs."
- "Which appointments and deadlines are in my mail? Put the real ones in my calendar." (needs a calendar connector)
- "Prepare the weekly report email." (a saved template with the newest file from a folder)

Claude can also run the important-sender check on a schedule and tell you only when someone on your list writes.

## Tools

| Tool | What it does |
|---|---|
| `spark_daily_digest` | One day of mail by account: people, notifications, newsletters. SEO and web-design pitches from strangers go into their own group |
| `spark_waiting` | Conversations you have not answered, and people who have not answered you |
| `spark_search` | Search by words, sender, recipient, subject, account, folder, dates, unread, starred, attachments |
| `spark_get_email`, `spark_get_thread` | Full text of an email or of the whole conversation |
| `spark_get_open_email` | The email selected in Spark right now |
| `spark_find_contact` | Address book built from your mail. Forgives spelling and works across Latin and Cyrillic |
| `spark_watch_list`, `spark_watch_check` | New mail from senders you marked as important |
| `spark_find_dates` | Future dates mentioned in recent emails |
| `spark_search_attachments` | Words in file names and inside PDF, Word and text files |
| `spark_save_attachment`, `spark_save_batch` | Save attachments from one email or from all that match. Batch saving has named rules and a dry run, and a second run does not create duplicates |
| `spark_create_draft`, `spark_open_email` | Open a filled-in draft, or an email with your reply ready to paste |
| `spark_template` | Routine emails: recipients, subject, text, newest file. Warns if the file is old or the email already went out this week |
| `spark_connect_mailbox` | Optional direct line to a mailbox, see below |
| `spark_list_accounts`, `spark_list_folders`, `spark_status` | Accounts, folders and a health check |

## How it works

```mermaid
flowchart LR
  S[(Spark Classic<br>mail on your Mac)] -->|private copy,<br>read-only| M[this server]
  M <--> C[Claude Desktop]
  M -->|draft or clipboard| D[Spark window]
  D -->|you press Send| R((recipient))
```

Spark keeps its mail in SQLite files. The server copies them into a private temporary folder, queries the copy and deletes it on exit. Spark's own files are never opened by the database engine or changed. Drafts are opened through Spark's own link format, `readdle-spark://`.

## Install

You need a Mac with Spark Classic, Claude Desktop and Node.js 22.5 or newer (`brew install node@22`).

1. Download this repository (Code > Download ZIP) or clone it, into a folder where it can stay.
2. In Terminal, in that folder:

   ```sh
   npm install
   npm run setup
   ```

   Setup adds the server to Claude's config and keeps a backup of the old file. `npm run setup -- --print` shows the change without making it.
3. System Settings and a Finder window open. Drag the `node` file into the Full Disk Access list and switch it on. The permission has to be on `node`: giving it to Claude is not enough.
4. Quit Claude with Cmd+Q, open it again and ask: "Check the Spark connector".

The first time you ask about the open email, macOS asks whether node may control Spark. Allow it.

### If something does not work

- "No access to the Spark database": the permission is missing, or Homebrew upgraded Node and the file changed. Add it again. `brew pin node@22` stops silent upgrades.
- "Spark database not found": you have the newer Spark Desktop, or Spark Classic has never been opened.
- After a Spark update, ask Claude to run `spark_status`. It reports missing tables or columns.

## Direct line (optional)

Without it, a file that Spark has not downloaded is fetched by opening its email in a Spark window, three emails per request. Drafts with a file need one Cmd+V.

With a direct line the server talks to your mailbox over IMAP. Attachments arrive without windows, drafts are complete (sender, files, signature, quoted text, right thread), and search also covers files that are only on the server.

You need an app password from your mail provider. Say "connect a direct line to my work mailbox" and paste the password into the window that opens on the Mac. Claude never sees it. It is stored in the macOS Keychain.

There are presets for Google, Zoho, iCloud, Yahoo and Fastmail. Microsoft accounts cannot use it, because Microsoft no longer accepts app passwords over IMAP. The direct line has been tested on a local Dovecot server only, so reports from real mailboxes are welcome.

An app password opens the whole mailbox, and programs running under your macOS user can ask the Keychain for it. Connect only the mailboxes you need.

## Settings

Your lists, templates and rules are in `~/Library/Application Support/spark-connector/config.json`, outside this folder. Claude edits them when you ask. Two lists are for words of your own trade:

```json
{
  "requestWords": ["quote", "reference letter"],
  "autoSenders": ["payroll@"]
}
```

An email with a request word counts as waiting for an answer. Mail from an automatic sender never does.

## Limits

- The server sees only what Spark has synced to this Mac.
- Moving, archiving, flagging and deleting are left out on purpose.
- Without a direct line you cannot choose the sender of a new draft. Check the From field.
- Guessing who expects an answer, cold offers and dates works for English, Russian and Ukrainian mail. Other languages need their words added in `server/insights.js`.
- Spark's database is undocumented. An update may break queries until someone fixes them.

## Privacy and safety

- The server has no telemetry. It connects only to your own mail server, and only for mailboxes with a direct line.
- What Claude reads becomes part of your conversation and is processed by Anthropic. Think twice before using it with other people's confidential mail.
- Emails can contain text written to trick an AI. That is why the server cannot send: keep the human at the Send button.
- Full Disk Access applies to every script run by that `node` file. A separate copy of Node for this server is safer.
- Spark's terms of service restrict reverse engineering and derivative software. This project contains no Spark code and does not modify the app, but read the terms and decide for yourself.

More in [SECURITY.md](SECURITY.md).

## Development

```sh
npm test            # made-up mailbox, needs neither Spark nor a Mac
npm run selftest    # your real Spark, prints counts only
node --no-warnings scripts/run.js search '{"query":"invoice","limit":3}'
```

| File | Contents |
|---|---|
| `server/index.js` | Tool definitions |
| `server/spark-db.js` | Database copy, search, digest, email text |
| `server/insights.js` | Address book, unanswered mail, cold offers, watch list, dates |
| `server/files.js` | Saving and searching attachments |
| `server/spark-mac.js` | Open email, drafts, templates |
| `server/imap.js`, `connect-dialog.js`, `providers.js` | Direct line |

When you report a bug, please do not paste real emails or addresses.

## Licence

MIT. Spark is a trademark of its owner and is named here only to say what the server works with.
