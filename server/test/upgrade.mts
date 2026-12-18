// 只允许集成测试创建的空库，先还原 0.8 的数据库结构和一条用户数据，再执行升级。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { config } from '../src/config.js';
import { closePool, exec, one } from '../src/db.js';
import { migrate } from '../src/migrate.js';

assert.equal(config.db.host, '127.0.0.1');
assert.equal(config.db.database, 'orbox_test');
const dir = new URL('../migrations/', import.meta.url);
const files = (await readdir(dir)).filter(f => f.endsWith('.sql')).sort();
try {
  assert.equal((await one('SELECT COUNT(*) n FROM information_schema.tables WHERE TABLE_SCHEMA = DATABASE()'))!.n, 0);
  await exec('CREATE TABLE schema_migrations (name VARCHAR(190) PRIMARY KEY, applied_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
  for (const file of files.filter(name => name < '009_')) {
    const sql = await readFile(new URL(file, dir), 'utf8');
    for (const stmt of sql.split(/;\s*$/m).map(s => s.trim()).filter(Boolean)) await exec(stmt);
    await exec('INSERT INTO schema_migrations(name) VALUES (?)', [file]);
  }
  assert.equal((await one('SELECT COUNT(*) n FROM schema_migrations'))!.n, 8);
  const email = `${randomUUID()}@example.invalid`;
  const { insertId } = await exec('INSERT INTO users (email,password_hash) VALUES (?,?)', [email, randomUUID()]);
  await migrate();
  await migrate();
  assert.equal((await one('SELECT email FROM users WHERE id = ?', [insertId]))!.email, email);
  assert.equal((await one('SELECT COUNT(*) n FROM schema_migrations'))!.n, files.length);
  assert.equal((await one('SELECT COUNT(*) n FROM login_limits'))!.n, 0);
  await exec('DELETE FROM users WHERE id = ? AND email = ?', [insertId, email]);
  console.log('升级验证：0.8 数据保留，重复迁移不重复建表');
} finally { await closePool(); }
