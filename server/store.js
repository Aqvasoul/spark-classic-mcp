// Small private settings store: watch list, templates, save rules, watcher state.
// Lives outside the project folder, so personal data never gets into the repository.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = process.env.SPARK_CONNECTOR_HOME || path.join(os.homedir(), 'Library/Application Support/spark-connector');

export function load(name, fallback) {
  const p = path.join(DIR, name + '.json');
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return fallback; throw e; }
  try { return { ...fallback, ...JSON.parse(text) }; } catch { throw new Error(`The settings file is damaged: ${p}`); }
}

export function save(name, data) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const p = path.join(DIR, name + '.json');
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p); // atomic: a crash never leaves half a file
}

export const loadConfig = () => load('config', { watch: [], templates: {}, saveRules: {}, lineDeclined: [], requestWords: [], autoSenders: [] });
export const saveConfig = (c) => save('config', c);
