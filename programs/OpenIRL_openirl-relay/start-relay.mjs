#!/usr/bin/env node
// Start the relay with one publish key, so the suite's SRT session can connect.
// The table matches SqliteStorage::migrate() at the pinned commit; the relay adds the rest.
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const [config, database, key] = process.argv.slice(2);
if (!config || !database || !key) throw new Error('Usage: start-relay CONFIG DATABASE PUBLISH_KEY');

const db = new DatabaseSync(database);
db.exec(`CREATE TABLE IF NOT EXISTS stream_mappings (
  id          INTEGER PRIMARY KEY,
  ingest_key  TEXT NOT NULL UNIQUE,
  name        TEXT,
  created_at  TEXT NOT NULL
);`);
db.prepare('INSERT OR IGNORE INTO stream_mappings (ingest_key, name, created_at) VALUES (?, ?, ?)')
  .run(key, 'conformance', new Date().toISOString());
db.close();

process.execve(join(import.meta.dirname, 'relay'), ['relay', '-c', config], process.env);
