// 强制两步验证的端到端测试。需要开发服务器在运行，且站点允许注册（测试会临时打开、结束后恢复）。
// ORBOX_URL=http://localhost:8787 ORBOX_TEST_EMAIL=管理员 ORBOX_TEST_PASSWORD=... tsx test/enforce2fa.e2e.mts
import { base32Decode, totpAt } from '../src/totp.ts';
import { randomBytes } from 'node:crypto';

const BASE = (process.env.ORBOX_URL || 'http://localhost:8787') + '/api';
const ORIGIN = process.env.ORBOX_ORIGIN || 'http://localhost:5173';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('仅限本地隔离测试站点');
const EMAIL = process.env.ORBOX_TEST_EMAIL!;
const PASSWORD = process.env.ORBOX_TEST_PASSWORD!;

class Client {
  cookie = '';
  async call(method: string, path: string, body?: unknown) {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), cookie: this.cookie, origin: ORIGIN },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    return { status: res.status, data: (await res.json().catch(() => ({}))) as any };
  }
  post = (p: string, b: unknown = {}) => this.call('POST', p, b);
  get = (p: string) => this.call('GET', p);
  put = (p: string, b: unknown) => this.call('PUT', p, b);
}
const code = (secret: string, offset = 0) => totpAt(base32Decode(secret), Math.floor(Date.now() / 30_000) + offset);

let bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) bad++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ${(detail as { error?: string })?.error ?? '结果与预期不符'}`}`);
};

const admin = new Client();
let r = await admin.post('/auth/login', { email: EMAIL, password: PASSWORD });
if (r.status !== 200 || !r.data.isAdmin) throw new Error('需要专用测试管理员（未开启两步验证）');
const adminId = r.data.id;
if (r.data.challenge) throw new Error('测试管理员已开启两步验证，请先关闭');
const site0 = (await admin.get('/admin/site')).data;
if (site0.require2fa !== 'off' || site0.emailVerification === 'required') throw new Error('只在未强制验证的隔离测试站点运行');
r = await admin.call('PATCH', `/admin/users/${adminId}`, { reset2fa: true });
check('不能从后台重置自己的安全设置', r.status === 400);

console.log('== 管理员自己没开就不能强制别人');
r = await admin.put('/admin/site', { require2fa: 'all' });
check('拒绝', r.status === 400, r.data);

console.log('== 管理员先开启动态码');
r = await admin.post('/me/2fa/totp/setup', { password: PASSWORD });
if (r.status !== 200 || !r.data.secret) throw new Error(`无法设置动态码（HTTP ${r.status}），请检查测试站点或稍后再试`);
const adminSecret = r.data.secret;
r = await admin.post('/me/2fa/totp/enable', { code: code(adminSecret, -1) });
check('管理员开启动态码', r.status === 200, r.data);
r = await admin.put('/admin/site', { require2fa: 'all', registration: 'open' });
check('现在可以要求所有人开启', r.status === 200 && r.data.require2fa === 'all', r.data);
r = await admin.post('/me/2fa/totp/disable', { password: PASSWORD });
check('强制时不能关掉自己最后一种方式', r.status === 400, r.data);

console.log('== 没开两步验证的普通用户');
const email = `enforce-${Date.now()}@ormail.test`;
const pw = randomBytes(24).toString('hex');
const u = new Client();
r = await u.post('/auth/register', { email, password: pw });
check('注册后登录，标记为必须开启', r.status === 200 && r.data.mustSetup2fa === true, r.data);
const uid = r.data.id;
r = await u.get('/accounts');
check('其他接口被拦住', r.status === 403 && r.data.setup2fa === true, r.data);
r = await u.get('/tasks');
check('计划也被拦住', r.status === 403);
r = await u.call('PATCH', '/me', { name: 'not yet' });
check('强制设置期间不能修改通用资料', r.status === 403);
r = await u.get('/me/security');
check('安全设置可以访问', r.status === 200 && r.data.required === true, r.data);
r = await u.post('/me/2fa/totp/setup', { password: pw });
const secret = r.data.secret;
check('可以开始设置动态码', r.status === 200 && !!secret, r.data);
r = await u.post('/me/2fa/totp/enable', { code: code(secret, -1) });
check('开启成功', r.status === 200, r.data);
r = await u.get('/me');
check('不再被要求', r.data.mustSetup2fa === false && r.data.twoFactor === true, r.data);
r = await u.get('/accounts');
check('其他接口恢复正常', r.status === 200, r.data);

console.log('== 只强制管理员');
r = await admin.put('/admin/site', { require2fa: 'admins' });
check('切换为只要求管理员', r.status === 200);
r = await u.post('/me/2fa/totp/disable', { password: pw });
check('普通用户可以关掉', r.status === 200, r.data);
r = await u.get('/accounts');
check('关掉后普通用户照常使用', r.status === 200);

r = await admin.call('PATCH', `/admin/users/${uid}`, { reset2fa: true });
check('管理员可以重置其他用户的两步验证', r.status === 200);
r = await u.get('/me');
check('重置后旧会话失效', r.status === 401);

console.log('== 恢复现场');
r = await admin.put('/admin/site', { require2fa: 'off', registration: site0.registration });
check('关闭强制', r.status === 200);
r = await admin.call('DELETE', `/admin/users/${uid}`);
check('删除测试用户', r.status === 200);
r = await admin.post('/me/2fa/totp/disable', { password: PASSWORD });
check('关闭管理员的动态码', r.status === 200, r.data);

console.log(bad ? `\nenforce2fa: ${bad} 项不符` : '\nenforce2fa: 全部通过');
process.exit(bad ? 1 : 0);
