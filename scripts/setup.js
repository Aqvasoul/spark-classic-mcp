#!/usr/bin/env node
// Registers the connector in Claude Desktop and shows the one permission macOS needs.
//   npm run setup               do it (a backup of Claude's config is kept next to it)
//   npm run setup -- --print    only show what would be written
//   npm run setup -- --force    replace an existing "spark" entry that points somewhere else
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = new Set(process.argv.slice(2));
const stop = (text) => { console.error(`\n✗ ${text}`); process.exit(1); };
const home = os.homedir();
const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/index.js');
const node = fs.realpathSync(process.execPath); // the real file: macOS permissions do not follow links
const config = path.join(home, 'Library/Application Support/Claude/claude_desktop_config.json');

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) stop(`Node.js 22.5 or newer is needed, this is ${process.versions.node}. With Homebrew: brew install node@22`);
if (process.platform !== 'darwin' && !args.has('--print')) stop('Spark Classic runs on macOS only.');
if (!fs.existsSync(path.join(path.dirname(server), '../node_modules/@modelcontextprotocol'))) stop('Run "npm install" first.');

const entry = { command: node, args: ['--no-warnings', server] };
console.log(`Node.js:  ${node}\nServer:   ${server}\nConfig:   ${config}\n\n"spark": ${JSON.stringify(entry, null, 2)}`);
if (args.has('--print')) process.exit(0);

let current = {};
if (fs.existsSync(config)) {
  try { current = JSON.parse(fs.readFileSync(config, 'utf8') || '{}'); } catch { stop(`Claude's config is not valid JSON, so it was left alone:\n  ${config}`); }
}
const old = current.mcpServers?.spark;
const same = JSON.stringify([old?.command, old?.args]) === JSON.stringify([entry.command, entry.args]);
if (old && !same && !args.has('--force')) stop('Claude already has a "spark" server that points somewhere else. To replace it: npm run setup -- --force');
if (same) console.log('\n✓ Claude already knows this connector.');
else {
  fs.mkdirSync(path.dirname(config), { recursive: true });
  if (fs.existsSync(config)) fs.copyFileSync(config, `${config}.before-spark-${Date.now()}`);
  const next = { ...current, mcpServers: { ...current.mcpServers, spark: { ...old, ...entry } } };
  fs.writeFileSync(`${config}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 });
  fs.renameSync(`${config}.tmp`, config);
  console.log('\n✓ Added to Claude Desktop.');
}

console.log(`
Two steps are left, and only you can do them:

1. Full Disk Access. System Settings and a Finder window with the "node" file open now.
   Drag "node" into the Full Disk Access list and switch it on.
   Every script started by this very node gets the same access. A separate copy of Node
   just for the connector is safer.
2. Quit Claude completely (Cmd+Q) and open it again, then ask: "Check the Spark connector".
`);
try {
  execFileSync('/usr/bin/open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles']);
  execFileSync('/usr/bin/open', ['-R', node]);
} catch { /* the text above is enough */ }
