// 对本机专用 MySQL 测试库验证限流计数、并发预留、成功回退和到期回收。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { config } from '../src/config.js';
import { closePool, exec, one } from '../src/db.js';

if (!['localhost','127.0.0.1','::1'].includes(config.db.host) || !/_(dev|test)$/.test(config.db.database))
  throw new Error('仅限本地隔离库');
const email = `${randomUUID()}@example.invalid`;
const ip = `2001:db8::${randomUUID().slice(0,4)}`;
try {
  const mod = await import('../src/login-limits.js').catch(e => { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; });
  assert.ok(mod?.reserveLogin, '需要持久化限流');
  const { reserveLogin, loginSucceeded, reserveRegistration, listLimits, releaseLimit, cleanupLimits, limitId, sourceIP } = mod;
  const app = Fastify({ trustProxy: config.trustProxy });
  app.get('/', req => sourceIP(req));
  try {
    const addr = async (remoteAddress: string) => (await app.inject({ method: 'GET', url: '/', remoteAddress,
      headers: { 'x-forwarded-for': '2001:db8::1, 2001:db8::2' } })).body;
    assert.equal(await addr('2001:db8::3'), '2001:db8::3', '公网直连不能信任转发头');
    assert.equal(await addr('127.0.0.1'), '2001:db8::2', '本地代理只信任追加的上一跳');
  } finally { await app.close(); }
  const ids = [limitId('email',email),limitId('ip',ip),limitId('register',ip)];
  try {
    const login = () => reserveLogin(email,ip);
    const attempts = await Promise.all(Array.from({length:14},login));
    assert.equal(attempts.filter(Boolean).length,10);
    const first = attempts.find(Boolean)!;
    const windows = first.map(row => row.windowId);
    const entries = (await listLimits()).filter(row=>windows.includes(row.id));
    assert.equal(entries.length,2);
    assert.equal(entries.find(row=>row.kind==='email')?.count,10);
    assert(!JSON.stringify(entries).includes(email));
    // 第十次预留的请求成功，清空此前失败，不影响该 IP 的其他计数。
    await loginSucceeded(attempts.find(attempt => attempt?.[1].count === 10)!);
    const remaining = (await listLimits()).filter(row=>windows.includes(row.id));
    assert.equal(remaining.length,1); assert.equal(remaining[0].count,9);
    assert.equal(remaining[0].kind,'ip');
    assert(await releaseLimit(remaining[0].id));
    // 两次成功都在后续失败之前预留，按两种顺序完成密码校验。
    for (const newerFirst of [false, true]) {
      assert(await login());
      assert(await login());
      const older = await login();
      const newer = await login();
      assert(older && newer);
      assert(await login());
      const count = async () => (await listLimits()).find(r=>r.id===older[1].windowId)?.count ?? 0;
      await loginSucceeded(newerFirst ? newer : older);
      const afterFirst = await count();
      await loginSucceeded(newerFirst ? older : newer);
      assert.deepEqual([afterFirst, await count()], [newerFirst ? 1 : 2, 1], '成功只清除截至该次预留的邮箱计数');
      assert(await releaseLimit(older[0].windowId));
      assert(await releaseLimit(older[1].windowId));
    }
    const slow = await login();
    assert(slow);
    assert(await login());
    await loginSucceeded(slow);
    assert.equal((await listLimits()).find(r=>r.id===slow[1].windowId)?.count,1, '较慢的成功请求不能抹掉之后的失败');
    const more = Array.from({ length: 4 }, (_, i) => `${i}-${email}`);
    ids.push(...more.map(value => limitId('email',value)));
    for (let i=0; i<29; i++) assert(await reserveLogin(more[i % more.length],ip));
    assert.equal(await reserveLogin(email, ip),null,'跨账号的 IP 上限仍然有效');
    const registers = await Promise.all(Array.from({length:11},()=>reserveRegistration(ip)));
    assert.equal(registers.filter(Boolean).length,10);
    await exec('UPDATE login_limits SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id = ?', [ids[2]]);
    const next = await reserveRegistration(ip);
    assert(next);
    assert.equal((await listLimits()).find(row=>row.id===next[0].windowId)?.count,1);
    assert.equal(await releaseLimit(registers.find(Boolean)![0].windowId), false, '旧窗口不能误解锁新的记录');
    await exec('UPDATE login_limits SET expires_at = UTC_TIMESTAMP() - INTERVAL 1 SECOND WHERE id = ?', [ids[2]]);
    await cleanupLimits();
    assert(!await one('SELECT id FROM login_limits WHERE id = ?', [ids[2]]));
    console.log('login limits: 账号、IP、并发、注册、脱敏、手动解除、到期清理通过');
  } finally { await exec('DELETE FROM login_limits WHERE id IN (?)',[ids]); }
} finally { await closePool(); }
