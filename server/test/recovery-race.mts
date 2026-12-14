// 仅在隔离的开发库运行：在 server 下执行 node --env-file=../.env --import=tsx test/recovery-race.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { closePool, exec } from '../src/db.js';
import { ensureRecoveryCodes, securityRow } from '../src/routes/security.js';
import { useRecoveryCode } from '../src/totp.js';

if (!['localhost', '127.0.0.1', '::1'].includes(config.db.host) || !/_(dev|test)$/.test(config.db.database))
  throw new Error('仅限本地隔离测试库');

try {
  const email = `${randomUUID()}@example.invalid`;
  const { insertId } = await exec('INSERT INTO users (email, password_hash, email_otp) VALUES (?, ?, 1)', [email, randomUUID()]);
  try {
    // 两个开启请求都已读到空的恢复码；无论后续写入顺序如何，都只能发放一组。
    for (const initial of [null, '[]']) {
      await exec('UPDATE users SET recovery_codes = ? WHERE id = ?', [initial, insertId]);
      const u = (await securityRow(insertId))!;
      const results = await Promise.all([ensureRecoveryCodes(u), ensureRecoveryCodes(u)]);
      const issued = results.filter((codes) => codes !== null);
      assert.equal(issued.length, 1, '并发开启时只应发放一组恢复码');
      const stored = (await securityRow(insertId))!.recovery_codes!;
      assert.equal(issued[0].length, 10);
      assert.ok(issued[0].every((code) => useRecoveryCode(stored, code)), '返回的恢复码都应有效');
    }
  } finally {
    await exec('DELETE FROM users WHERE id = ? AND email = ?', [insertId, email]);
  }
} finally {
  await closePool();
}
