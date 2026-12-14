// 数据库一致性回归测试；只创建一次性测试用户，不需要管理员或运行中的网站。
// 在 server 下运行 node --env-file=../.env --import=tsx test/passkey-store.mts
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { config } from '../src/config.js';
import { closePool, exec, one } from '../src/db.js';
import * as store from '../src/routes/passkeys.js';

assert(['localhost', '127.0.0.1', '::1'].includes(config.db.host) && /_(dev|test)$/.test(config.db.database));
const key = () => ({ id: randomUUID(), publicKey: new Uint8Array(32), counter: 0 });
const email = `${randomUUID()}@example.invalid`;
const sid = randomUUID();
try {
  assert.equal(typeof store.storePasskey, 'function', '缺少统一的通行密钥注册事务');
  assert.equal(typeof store.commitPasskeyLogin, 'function', '缺少统一的会话提交事务');
  const { insertId: id } = await exec('INSERT INTO users (email, password_hash) VALUES (?, ?)', [email, randomUUID()]);
  const enroll = (credential = key()) => store.storePasskey(id, sid, credential, false, '测试设备');
  try {
    await assert.rejects(enroll(), { statusCode: 401 });
    await exec('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 5 MINUTE)', [sid, id]);
    const first = key();
    const groups = await Promise.all([enroll(first), enroll()]);
    assert.equal(groups.filter((codes) => codes?.length === 10).length, 1);
    for (let i = 2; i < 19; i++) await enroll();
    const atLimit = await Promise.allSettled([enroll(), enroll()]);
    assert.equal(atLimit.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal((await one('SELECT COUNT(*) n FROM passkeys WHERE user_id = ?', [id]))!.n, 20);
    const saved = await one('SELECT * FROM passkeys WHERE user_id = ? AND credential_id = ?', [id, first.id]);
    const verified = { row: saved, counter: 1, backedUp: false };
    const login = await store.commitPasskeyLogin(verified, 'test');
    assert.equal(login.user.id, id);
    assert.equal((await one('SELECT COUNT(*) n FROM sessions WHERE user_id = ?', [id]))!.n, 2);
    // 模拟已完成的管理员重置，旧的验证结果和原有会话均不能再写入。
    await exec('DELETE FROM sessions WHERE user_id = ?', [id]);
    await exec('DELETE FROM passkeys WHERE user_id = ?', [id]);
    await assert.rejects(store.commitPasskeyLogin({ ...verified, row: { ...saved, counter: 1 }, counter: 2 }, 'test'), { statusCode: 401 });
    await assert.rejects(enroll(), { statusCode: 401 });
    assert.equal((await one('SELECT COUNT(*) n FROM sessions WHERE user_id = ?', [id]))!.n, 0);
    assert.equal((await one('SELECT COUNT(*) n FROM passkeys WHERE user_id = ?', [id]))!.n, 0);
    console.log('passkey-store: 事务、恢复码、并发上限、重置与会话一致性通过');
  } finally {
    await exec('DELETE FROM users WHERE id = ? AND email = ?', [id, email]);
  }
} finally {
  await closePool();
}
