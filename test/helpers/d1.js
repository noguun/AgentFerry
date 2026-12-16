import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export class D1 {
  constructor(through) {
    this.db = new DatabaseSync(':memory:');
    const directory = new URL('../../migrations/', import.meta.url);
    for (const file of readdirSync(directory).filter(f => f.endsWith('.sql') && (!through || f.slice(0,4) <= through)).sort()) this.db.exec(readFileSync(new URL(file, directory), 'utf8'));
  }
  prepare(query) {
    const stmt = this.db.prepare(query); let args = [];
    const wrapper = {
      bind(...values) { args = values.map(v => v instanceof ArrayBuffer ? new Uint8Array(v) : v); return wrapper; },
      async run() { return { meta: { changes: stmt.run(...args).changes } }; },
      async first() { return stmt.get(...args) || null; },
      async all() { return { results: stmt.all(...args) }; }
    }; return wrapper;
  }
  async batch(statements) {
    this.db.exec('BEGIN');
    try { const results = []; for (const stmt of statements) results.push(await stmt.run()); this.db.exec('COMMIT'); return results; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
}
