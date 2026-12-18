// 仅用于一次性本地站点（仅初始管理员，注册关闭，未配置系统邮件）和无认证 Mailpit。
// 仓库根目录：node_modules/.bin/tsx server/test/core-api.mts；由启动脚本通过环境变量传入地址和凭据。
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

// 只输出检查项、接口和状态码，不打印请求、响应、Cookie 或验证码。
class Failure extends Error {}
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Failure(message);
}
function env(key: string) {
  const value = process.env[key];
  check(value, `缺少 ${key}`);
  return value;
}
function local(key: string) {
  const url = URL.parse(env(key));
  check(url && url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, `${key} 必须是本地 HTTP 地址`);
  return url.origin;
}
const base = local('ORBOX_URL');
const origin = local('ORBOX_ORIGIN');
const mailpit = local('ORBOX_TEST_MAILPIT_URL');
const host = env('ORBOX_TEST_SMTP_HOST');
const port = env('ORBOX_TEST_MAILPIT_SMTP_PORT');
check(['127.0.0.1', 'localhost', 'mailpit'].includes(host) && /^[1-9]\d{0,4}$/.test(port) && Number(port) <= 65535, '请指定本地 Mailpit SMTP');

class Client {
  private cookie = '';
  async call(method: string, path: string, body?: unknown, expected = 200) {
    const label = `${method} ${path}`;
    const res = await fetch(base + '/api' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { origin, cookie: this.cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: JSON.stringify(body),
    }).catch(() => { throw new Failure(`${label} 请求失败`); });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    check(res.status === expected, `${label} 预期 HTTP ${expected}，实际 ${res.status}`);
    return res.json().catch(() => { throw new Failure(`${label} 响应不是 JSON`); }) as Promise<any>;
  }
  get(path: string, expected = 200) { return this.call('GET', path, undefined, expected); }
  post(path: string, body: unknown = {}, expected = 200) { return this.call('POST', path, body, expected); }
}

type Message = { ID: string; From: { Address: string }; To: { Address: string }[]; Subject: string };
async function inbox<T>(path: string): Promise<T> {
  const res = await fetch(`${mailpit}/api/v1/${path}`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  check(res.ok, `Mailpit HTTP ${res.status}`);
  return await res.json() as T;
}
async function mailCode(email: string, purpose: '验证邮箱' | '重置密码') {
  const deadline = Date.now() + 15_000;
  do {
    const { messages } = await inbox<{ messages: Message[] }>('messages');
    const mail = messages.find(m => m.To.some(to => to.Address === email) && m.Subject.includes(purpose));
    if (mail) {
      check(mail.From.Address === 'system@orbox.test', '系统邮件发件地址不符');
      const { Text } = await inbox<{ Text: string }>(`message/${encodeURIComponent(mail.ID)}`);
      const code = Text.match(/验证码[：:]\s*(\d{6})\b/)?.[1];
      check(code, `${purpose}邮件正文缺少验证码`);
      return code;
    }
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Failure(`Mailpit 未收到${purpose}验证码`);
}

const admin = new Client();
const user = new Client();
const other = new Client();
const password = () => randomBytes(24).toString('hex');
const account = () => ({ email: `core-${randomBytes(12).toString('hex')}@orbox.test`, password: password() });
const a = account();
const b = account();

async function signupAndReset() {
  await user.post('/auth/register', a, 403);
  await admin.call('PUT', '/admin/site', { emailVerification: 'required' }, 400);
  await admin.call('PUT', '/admin/site', { registration: 'open' });
  const peer = await other.post('/auth/register', b);
  check(peer.email === b.email && peer.isAdmin === false, '普通注册未返回普通用户');
  check((await other.get('/me')).id === peer.id, '普通注册未建立会话');

  const mail = await admin.call('PUT', '/admin/integrations/mail', {
    mode: 'smtp', host, port, secure: 'none', from: 'system@orbox.test',
  });
  check(mail.mailReady && (await user.get('/auth/status')).mail, '系统邮件未启用');
  await admin.call('PUT', '/admin/site', { emailVerification: 'required' });
  const pending = await user.post('/auth/register', a);
  check(pending.verify === true && pending.email === a.email, '注册未要求验证邮箱');
  await admin.call('PUT', '/admin/site', { registration: 'closed' });
  check((await user.post('/auth/login', a, 403)).verify === true, '未验证邮箱登录时未要求验证');
  await user.get('/me', 401);
  const email = a.email;
  const verify = { email, code: await mailCode(email, '验证邮箱') };
  const verified = await user.post('/auth/verify', verify);
  check(verified.email === email && verified.emailVerified === true && verified.isAdmin === false, '邮箱验证失败');
  check((await user.get('/me')).id === verified.id, '验证后未建立会话');
  const guest = new Client();
  await guest.post('/auth/verify', verify, 400);
  await guest.post('/auth/forgot', { email });
  const reset = { email, code: await mailCode(email, '重置密码'), password: password() };
  await guest.post('/auth/reset', reset);
  await user.get('/me', 401);
  await guest.post('/auth/reset', reset, 400);
  await user.post('/auth/login', a, 401);
  const login = await user.post('/auth/login', { email, password: reset.password });
  check(login.id === verified.id && login.emailVerified === true, '新密码登录失败');
  check((await other.get('/me')).id === peer.id, '重置密码影响了其他用户的会话');
  console.log('✓ 注册开关、邮箱验证、重置密码、验证码防重用、会话及登录');
}

async function roles() {
  const me = await user.get('/me');
  check(me.email === a.email && Number.isSafeInteger(me.id), '测试用户身份异常');
  const path = `/admin/users/${me.id}`;
  await user.get('/admin/users', 403);
  await user.call('PATCH', path, { isAdmin: true }, 403);
  await admin.call('PATCH', path, { isAdmin: true });
  check((await user.get('/me')).isAdmin === true, '授权后角色未生效');
  await user.get('/admin/users');
  await admin.call('PATCH', path, { isAdmin: false });
  check((await user.get('/me')).isAdmin === false, '撤权后角色未生效');
  await user.get('/admin/users', 403);
  console.log('✓ 普通用户无后台权限，管理员授权、撤权即时生效');
}

async function tasks() {
  const task = await user.post('/tasks', { title: '准备资料' });
  const path = `/tasks/${task.id}`;
  await user.call('PATCH', path, { title: '提交资料', priority: 2 });
  check((await other.get('/tasks')).length === 0, '其他用户读到了待办');
  await other.call('PATCH', path, { title: '越权修改' }, 404);
  await other.post(`${path}/complete`, {}, 404);
  await other.call('DELETE', path, undefined, 404);
  const [open] = await user.get('/tasks');
  check(open?.id === task.id && open.title === '提交资料' && open.priority === 2, '待办修改或隔离异常');
  await user.post(`${path}/complete`);
  const [done] = await user.get('/tasks?status=done');
  check(done?.id === task.id && done.status === 'done' && !(await user.get('/tasks')).length, '待办完成后列表异常');
  check((await user.post(`${path}/reopen`)).status === 'open', '待办重新打开失败');
  await user.call('DELETE', path);
  check((await user.get('/tasks')).length === 0, '待办删除失败');
  console.log('✓ 待办增删改查、完成、重新打开、跨用户隔离');
}

async function recurringBill() {
  // 固定用户时区，使用未来的月末，不依赖运行当日、默认时区或二月天数。
  await user.call('PATCH', '/me', { timezone: 'UTC' });
  const year = new Date().getUTCFullYear() + 1;
  const end = (month: number) => new Date(Date.UTC(year, month, 0, 9)).toISOString();
  const bill = await user.post('/tasks', {
    kind: 'bill', title: '月租', dueAt: end(1), repeat: { freq: 'monthly', interval: 1 },
    meta: { amount: 19.5, currency: 'CNY', autoNote: true },
  });
  const path = `/tasks/${bill.id}`;
  const paid = await user.post(`${path}/complete`);
  check(paid.status === 'open' && paid.due_at === end(2), '付款后没有滚动到二月末');
  await user.post(`${path}/skip`);
  const [next] = await user.get('/tasks');
  check(next?.id === bill.id && next.due_at === end(3) && next.repeat_rule.monthDay === 31, '跳过短月后没有恢复到 31 日');
  const { notes } = await user.get('/notes');
  check(notes.length === 1 && notes[0].source === 'bill' && notes[0].content === '月租' && Number(notes[0].amount) === 19.5,
    '付款应只记一笔，跳过不记账');
  await user.call('DELETE', path);
  console.log('✓ 周期计划月末滚动、跳过、账单自动记账');
}

async function notes() {
  const note = await user.post('/notes', { content: '车票', amount: 10, tags: ['trip'], reimbursable: true });
  const path = `/notes/${note.id}`;
  const ids = [note.id];
  await user.call('PATCH', path, { amount: 12.5 });
  check((await other.get('/notes')).notes.length === 0, '其他用户读到了记录');
  await other.call('PATCH', path, { content: '越权修改' }, 404);
  check((await other.post('/notes/reimbursed', { ids, value: true })).count === 0, '跨用户报销');
  check((await other.post('/notes/delete', { ids })).count === 0, '跨用户删除记录');
  const filtered = await user.get('/notes?tag=trip');
  check(filtered.notes.length === 1 && filtered.notes[0].content === '车票' && filtered.summary.byCurrency.CNY.pending === 12.5,
    '标签筛选或待报销汇总异常');
  await user.post('/notes/reimbursed', { ids, value: true });
  const { notes, summary } = await user.get('/notes');
  check(notes.length === 2 && summary.byCurrency.CNY.pending === 0 && summary.byCurrency.CNY.total === 32, '报销后汇总异常');
  check((await user.post('/notes/delete', { ids: notes.map((n: { id: number }) => n.id) })).count === 2, '批量删除数量异常');
  check((await user.get('/notes')).notes.length === 0, '删除后仍有记录');
  console.log('✓ 简单记增删改查、筛选、报销、汇总、跨用户隔离');
}

// 待验证账号也可能已落库；按本次随机邮箱找回，只删除自己的测试用户。各清理项独立尝试。
async function restore(adminId: number, site: { registration: string; emailVerification: string }, mail: Record<string, string>) {
  const failed: string[] = [];
  async function cleanup(name: string, action: () => Promise<void>) {
    try { await action(); } catch { failed.push(name); }
  }
  await cleanup('注册策略', async () => {
    await admin.call('PUT', '/admin/site', { registration: site.registration, emailVerification: site.emailVerification });
    check(isDeepStrictEqual(await admin.get('/admin/site'), site), '站点配置未恢复');
  });
  await cleanup('系统邮件', async () => {
    await admin.call('PUT', '/admin/integrations/mail', mail);
    const saved = await admin.get('/admin/integrations');
    check(!saved.mailReady && isDeepStrictEqual(saved.values.mail, mail), '系统邮件未恢复');
  });
  for (const { email } of [a, b]) {
    await cleanup('测试用户', async () => {
      const row = (await admin.get('/admin/users')).find((u: { email: string }) => u.email === email);
      if (row && row.id !== adminId) await admin.call('DELETE', `/admin/users/${row.id}`);
    });
  }
  const remaining = await admin.get('/admin/users');
  check(!failed.length && remaining.length === 1 && remaining[0].id === adminId, `清理失败：${failed.join('、') || '用户列表异常'}`);
}

async function run() {
  const login = await admin.post('/auth/login', { email: env('ORBOX_TEST_EMAIL'), password: env('ORBOX_TEST_PASSWORD') });
  try {
    check(login.isAdmin === true, '需要未开启两步验证的测试管理员');
    const site = await admin.get('/admin/site');
    const { values: { mail }, mailReady } = await admin.get('/admin/integrations');
    const users = await admin.get('/admin/users');
    check(users.length === 1 && users[0].id === login.id && site.registration === 'closed' && site.require2fa === 'off'
      && site.emailVerification === 'off' && !mailReady && mail.mode === 'off' && !mail.host && !mail.user && !mail.pass,
      '仅限注册关闭、未启用验证与系统邮件、只有初始管理员的隔离站点');
    try {
      await signupAndReset();
      await roles();
      await tasks();
      await recurringBill();
      await notes();
    } finally {
      await restore(login.id, site, mail);
    }
  } finally {
    await admin.post('/auth/logout');
    await admin.get('/me', 401);
  }
}

try {
  await run();
  console.log('core-api: 全部通过，测试用户已删除，站点配置已恢复');
} catch (error) {
  console.error('core-api:', error instanceof Failure ? error.message : '请求或响应异常，请检查本地服务及 Mailpit');
  process.exitCode = 1;
}
