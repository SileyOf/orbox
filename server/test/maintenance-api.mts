import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const base = new URL(process.env.ORBOX_URL!);
if (!['localhost','127.0.0.1','[::1]'].includes(base.hostname)) throw new Error('仅限本机测试站点');
const origin = process.env.ORBOX_ORIGIN || 'http://localhost:5173';
const user = {email: process.env.ORBOX_TEST_EMAIL!, password: process.env.ORBOX_TEST_PASSWORD!};
let cookie = '';
async function request(path: string, method = 'GET', data?: unknown, status = 200, session = cookie) {
  const res = await fetch(new URL('/api' + path, base), { method, headers: { origin, cookie: session, ...(data ? {'content-type':'application/json'} : {}) },
    body: data ? JSON.stringify(data) : undefined, redirect: 'error' });
  assert.equal(res.status, status, `${method} ${path}: ${res.status} ≠ ${status}`);
  if (res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie')!.split(';')[0];
  return await res.json() as any;
}
const cache = '/admin/attachment-cache', limits = '/admin/login-limits';
const admin = await request('/auth/login','POST',user);
assert(admin.isAdmin);
const previous = await request(cache);
const options = { enabled: previous.enabled, maxMB: previous.maxMB, ttlDays: previous.ttlDays };
if (process.argv.includes('--resume')) {
  assert.equal(previous.maxMB, 48);
  assert.equal(previous.ttlDays, 2);
  const active = await request(limits);
  const lock = active.find((row: any)=> row.kind === 'email' && row.count === 10);
  assert(lock, '重启后计数应保留');
  await request(limits+'/'+lock.id,'DELETE');
  assert(!(await request(limits)).some((row: any)=>row.id===lock.id));
  await request(cache,'PUT',{ enabled:true, maxMB:512, ttlDays:7 });
  console.log('maintenance: 重启后缓存设置、锁定记录与手动解除通过');
} else {
  await request(cache,'GET',undefined,401,'');
  await request(limits,'GET',undefined,401,'');
  const adminSession = cookie;
  const policy = await request('/admin/site');
  const invite = { email: randomUUID() + '@example.invalid', password: randomUUID() };
  let member;
  try {
    await request('/admin/site', 'PUT', {registration:'open'});
    member = await request('/auth/register','POST',invite,200,'');
    assert(!member.isAdmin);
    for (const [path,method] of [[cache,'GET'], [cache,'DELETE'], [cache,'PUT'], [limits,'GET'],[limits+'/'+'a'.repeat(32),'DELETE']]) {
      await request(path, method, method==='PUT'?options:undefined, 403);
    }
  } finally {
    cookie = adminSession;
    await request('/admin/site','PUT',{registration:policy.registration});
    if (member?.id) await request('/admin/users/'+member.id,'DELETE');
  }
  await request(cache,'PUT',{...options, ttlDays:0},400);
  await request(cache,'PUT',{...options, maxMB:10241},400);
  assert.equal((await request(cache,'PUT',{enabled:false,maxMB:48,ttlDays:2})).enabled,false);
  assert.equal((await request(cache,'DELETE')).bytes,0);
  await request(cache,'PUT',{enabled:true,maxMB:48,ttlDays:2});
  const test = {email:randomUUID()+'@example.invalid', password:randomUUID()};
  for(let i=0;i<10;i++) await request('/auth/login','POST',test,401,'');
  await request('/auth/login','POST',test,429,'');
  const list = await request(limits);
  assert(list.some((row:any)=>row.kind==='email' && row.count===10 && row.limit===10));
  assert(!JSON.stringify(list).includes(test.email));
  console.log('maintenance: 权限、配置、失败上限与脱敏通过');
}
