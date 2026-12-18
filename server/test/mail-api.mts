// 仅限一次性本地站点（专用管理员、注册关闭）和 GreenMail；从仓库根目录运行 node --import tsx server/test/mail-api.mts。
// greenmail/standalone:2.1.3，映射 127.0.0.1 随机端口到 3143 (IMAP)、3025 (SMTP)。
// scripts/integration.mjs 为每轮测试生成独立邮箱口令。
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

function required(name: string) {
  const value = process.env[name];
  assert(value, `缺少 ${name}`);
  return value;
}
function port(name: string) {
  const value = Number(required(name));
  assert(Number.isInteger(value) && value > 1023 && value <= 65535, `${name} 必须是本地测试端口`);
  return value;
}
const base = required('ORBOX_URL');
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(base), '仅限本地隔离测试站点');
const origin = required('ORBOX_ORIGIN');
const imapPort = port('ORBOX_TEST_IMAP_PORT');
const smtpPort = port('ORBOX_TEST_SMTP_PORT');
const mailbox = 'mail@orbox.test';

class Client {
  cookie = '';
  async request(method: string, path: string, body?: object, status = 200) {
    const json = body !== undefined && !(body instanceof FormData);
    const res = await fetch(`${base}/api${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { origin, cookie: this.cookie, ...(json ? { 'content-type': 'application/json' } : {}) },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
    const label = path.startsWith('/admin/invites/') ? '/admin/invites/:code' : path;
    assert.equal(res.status, status, `${method} ${label} → HTTP ${res.status}，预期 ${status}`);
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    return res;
  }
  async api(method: string, path: string, body?: object) {
    return (await this.request(method, path, body)).json() as Promise<any>;
  }
}
const admin = new Client();
const other = new Client();
const owner = await admin.api('POST', '/auth/login', {
  email: required('ORBOX_TEST_EMAIL'), password: required('ORBOX_TEST_PASSWORD'),
});
assert.equal(owner.isAdmin, true, '需要未开启两步验证的专用管理员');
const site = await admin.api('GET', '/admin/site');
assert.equal(site.registration, 'closed');
assert.equal(site.emailVerification, 'off');
assert.equal(site.require2fa, 'off');
const { version, accounts } = await admin.api('GET', '/admin/overview');
assert.equal(accounts, 0, '只在尚未添加邮箱的隔离站点运行');
const cache = '/admin/attachment-cache';
// 0.8.0 只验收邮件链路；0.9 起还验冷读与命中。版本号未更新的开发快照可传 --cache。
const checkCache = version !== '0.8.0' || process.argv.includes('--cache');

async function waitForInbox(accountId: number, subject: string) {
  const deadline = Date.now() + 30_000;
  do {
    const { items } = await admin.api('GET', `/messages?view=inbox&accountId=${accountId}`);
    const message = items.find((m: { subject: string }) => m.subject === subject);
    // 信封可能先于首轮同步完成入库；等文件夹 UIDVALIDITY 就绪后再验证缓存。
    if (message) {
      const [account] = await admin.api('GET', '/accounts');
      assert.equal(account.id, accountId);
      assert.notEqual(account.sync_state, 'error', 'IMAP 同步失败');
      if (account.sync_state === 'ok' && account.last_sync_at) return message;
    }
    await sleep(250);
  } while (Date.now() < deadline);
  assert.fail('IMAP 同步超时：未收到本轮 SMTP 自投邮件或同步未完成');
}

// 只在注册第二个用户时短暂切换为邀请制，不开放公共注册。
async function registerOther() {
  const { codes: [invite] } = await admin.api('POST', '/admin/invites', {});
  try {
    await admin.api('PUT', '/admin/site', { registration: 'invite' });
    return await other.api('POST', '/auth/register', {
      invite, email: `reader-${randomUUID()}@orbox.test`, password: randomBytes(24).toString('hex'),
    });
  } finally {
    await admin.api('PUT', '/admin/site', { registration: 'closed' });
    await admin.api('DELETE', `/admin/invites/${invite}`);
  }
}

const { id: accountId } = await admin.api('POST', '/accounts', {
  name: 'GreenMail', email: mailbox, username: 'mail', password: required('ORBOX_TEST_MAIL_PASSWORD'), notify: false, save_sent: false,
  imap_host: '127.0.0.1', imap_port: imapPort, imap_secure: false,
  smtp_host: '127.0.0.1', smtp_port: smtpPort, smtp_secure: false,
});
assert(Number.isInteger(accountId));
try {
  const subject = `Orbox ${randomUUID()}`;
  const bytes = randomBytes(1024);
  const form = new FormData();
  form.set('payload', JSON.stringify({ accountId, to: [mailbox], subject, text: subject, html: `<p>${subject}</p>` }));
  form.set('file', new Blob([bytes]), 'sample.bin');
  assert.equal((await admin.api('POST', '/send', form)).ok, true);
  assert.equal((await admin.api('POST', `/accounts/${accountId}/sync`)).ok, true);
  const message = await waitForInbox(accountId, subject);
  assert.equal(message.account_id, accountId);
  assert.equal(message.from_addr, mailbox);
  const detail = await admin.api('GET', `/messages/${message.id}`);
  assert.equal(detail.bodyError, null);
  assert.equal(detail.body_text.trim(), subject);
  assert.equal(detail.attachments.length, 1);
  const [att] = detail.attachments;
  assert.equal(att.filename, 'sample.bin');
  assert.equal(att.size, bytes.length);
  const path = `/messages/${message.id}/attachments/${att.i}`;
  const before = checkCache && await admin.api('GET', cache);
  if (checkCache) {
    assert.equal(before.enabled, true);
    assert.equal(before.files, 0, '只在空缓存的隔离站点运行');
  }
  for (let i = 0; i < 2; i++) {
    const res = await admin.request('GET', path);
    if (checkCache) assert.match(res.headers.get('cache-control') ?? '', /\bno-store\b/);
    assert.equal(res.headers.get('content-type'), 'application/octet-stream');
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment;.*sample\.bin$/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert(bytes.equals(Buffer.from(await res.arrayBuffer())), `第 ${i + 1} 次下载内容不符`);
    if (checkCache) {
      const stats = await admin.api('GET', cache);
      assert.equal(stats.files, 1);
      assert(stats.bytes > 0);
      assert.equal(stats.misses, before.misses + 1);
      assert.equal(stats.hits, before.hits + i);
    }
  }
  const reader = await registerOther();
  assert(reader.id && reader.id !== owner.id && !reader.isAdmin);
  try {
    assert.equal((await other.api('GET', '/me')).id, reader.id);
    const denied = await other.request('GET', path, undefined, 404);
    assert.match(denied.headers.get('content-type') ?? '', /^application\/json/);
    if (checkCache) {
      const after = await admin.api('GET', cache);
      assert.equal(after.misses, before.misses + 1);
      assert.equal(after.hits, before.hits + 1, '越权请求不应访问缓存');
      await admin.api('DELETE', cache);
      const cleared = await admin.api('GET', cache);
      assert.equal(cleared.files, 0);
      assert.equal(cleared.bytes, 0);
    }
  } finally {
    await admin.api('DELETE', `/admin/users/${reader.id}`);
  }
} finally {
  await admin.api('DELETE', `/accounts/${accountId}`);
  await admin.api('POST', '/auth/logout');
}
console.log(`mail-api ${version}: 邮箱添加、SMTP 自投、IMAP 同步、两次附件下载、跨用户拒绝${checkCache ? '、缓存命中与清理' : ''}通过`);
