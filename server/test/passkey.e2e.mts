// 通行密钥端到端测试：用一个软件实现的"验证器"（真实的 P-256 密钥和签名）走完整流程。
// 需要开发服务器在运行：ORBOX_URL=http://localhost:8787 ORBOX_TEST_EMAIL=... ORBOX_TEST_PASSWORD=... tsx test/passkey.e2e.mts
// 浏览器侧的来源按 PUBLIC_URL 计算，所以 ORBOX_ORIGIN 要和服务器的 PUBLIC_URL 一致。
import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const BASE = (process.env.ORBOX_URL || 'http://localhost:8787') + '/api';
const ORIGIN = process.env.ORBOX_ORIGIN || 'http://localhost:5173';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('仅限本地隔离测试站点');
const EMAIL = process.env.ORBOX_TEST_EMAIL!;
const PASSWORD = process.env.ORBOX_TEST_PASSWORD!;
const RP_ID = new URL(ORIGIN).hostname;

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest();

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
}

/** 软件验证器：一个凭据，一把 P-256 私钥，签名计数器递增 */
class Authenticator {
  credId = randomBytes(32);
  keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  count = 0;
  userHandle: string | null = null;

  private authData(flags: number, attested: boolean) {
    const head = Buffer.concat([sha(RP_ID), Buffer.from([flags]), Buffer.alloc(4)]);
    head.writeUInt32BE(++this.count, 33);
    if (!attested) return head;
    const jwk = this.keys.publicKey.export({ format: 'jwk' }) as { x: string; y: string };
    const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(this.credId.length);
    return Buffer.concat([head, Buffer.alloc(16), len, this.credId, Buffer.from(cose)]);
  }

  private clientData(type: string, challenge: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false }));
  }

  register(options: any) {
    this.userHandle = options.user.id;
    const cd = this.clientData('webauthn.create', options.challenge);
    // 标志：UP(0x01) | UV(0x04) | BE(0x08) | BS(0x10) | AT(0x40)
    const att = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(0x5d, true)]]) as any);
    return {
      id: b64u(this.credId),
      rawId: b64u(this.credId),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(cd), attestationObject: b64u(att), transports: ['internal', 'hybrid'] },
    };
  }

  login(options: any, uv = true) {
    const cd = this.clientData('webauthn.get', options.challenge);
    const ad = this.authData(uv ? 0x1d : 0x19, false);
    const sig = createSign('SHA256').update(Buffer.concat([ad, sha(cd)])).sign(this.keys.privateKey);
    return {
      id: b64u(this.credId),
      rawId: b64u(this.credId),
      type: 'public-key',
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig), userHandle: this.userHandle },
    };
  }
}

let bad = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) bad++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  ${(detail as { error?: string })?.error ?? '结果与预期不符'}`}`);
};

const me = new Client();
let r = await me.post('/auth/login', { email: EMAIL, password: PASSWORD });
if (!r.data.isAdmin || r.data.twoFactor || (await me.get('/admin/site')).data.require2fa !== 'off') throw new Error('请使用未开启两步验证和强制策略的专用测试管理员');
check('密码登录', r.status === 200, r.data);

console.log('== 添加通行密钥');
const auth = new Authenticator();
r = await me.post('/me/passkeys/options', { password: 'wrong' });
check('需要正确的密码', r.status === 400);
r = await me.post('/me/passkeys/options', { password: PASSWORD });
check('拿到注册参数', r.status === 200 && r.data.options?.rp?.id === RP_ID && r.data.options.authenticatorSelection?.residentKey === 'required', r.data);
const secondSession = new Client();
await secondSession.post('/auth/login', { email: EMAIL, password: PASSWORD });
const enrollment = auth.register(r.data.options);
const wrongSession = await secondSession.post('/me/passkeys', { response: enrollment });
check('注册只允许发起绑定的会话', wrongSession.status === 400);
if (wrongSession.status === 200) {
  const key = (await me.get('/me/passkeys')).data[0];
  await me.post(`/me/passkeys/${key.id}/delete`, { password: PASSWORD });
  throw new Error('注册会话未绑定');
}
r = await me.post('/me/passkeys', { response: enrollment, name: '测试密钥' });
check('注册成功并给出恢复码', r.status === 200 && r.data.recoveryCodes?.length === 10, r.data);
const recovery = r.data.recoveryCodes[0];
const handle = auth.userHandle;
r = await me.post('/me/passkeys', { response: auth.register({ challenge: 'x', user: { id: handle } }) });
check('挑战用过就失效', r.status === 400);
r = await me.get('/me/passkeys');
check('列表里有它', r.data.length === 1 && r.data[0].name === '测试密钥' && r.data[0].synced === true, r.data);
const pkId = r.data[0]?.id;
r = await me.get('/me');
check('账号显示已开启两步验证', r.data.twoFactor === true, r.data);

console.log('== 免密码登录');
let c = new Client();
r = await c.post('/auth/passkey/options');
check('拿到登录参数（不限定凭据）', r.status === 200 && !r.data.options.allowCredentials?.length, r.data);
const key = r.data.key;
r = await c.post('/auth/passkey', { key, response: auth.login(r.data.options) });
check('通行密钥登录成功', r.status === 200 && r.data.email === EMAIL, r.data);
r = await c.get('/me');
check('登录后有会话', r.status === 200);
r = await c.post('/auth/passkey', { key, response: auth.login({ challenge: 'x' }) });
check('同一个挑战不能用两次', r.status === 400);
c = new Client();
r = await c.post('/auth/passkey/options');
r = await c.post('/auth/passkey', { key: r.data.key, response: auth.login(r.data.options, false) });
check('免密码登录必须验证本人（指纹 / 面容）', r.status === 401, r.data);
c = new Client();
r = await c.post('/auth/passkey/options');
const stranger = new Authenticator();
stranger.userHandle = 'x';
r = await c.post('/auth/passkey', { key: r.data.key, response: stranger.login(r.data.options) });
check('没绑定的通行密钥登录失败', r.status === 401, r.data);
c = new Client();
r = await c.post('/auth/passkey/options');
const forged = auth.login(r.data.options);
forged.response.signature = b64u(randomBytes(70));
r = await c.post('/auth/passkey', { key: r.data.key, response: forged });
check('签名不对登录失败', r.status === 401, r.data);

console.log('== 密码 + 通行密钥两步登录');
c = new Client();
r = await c.post('/auth/login', { email: EMAIL, password: PASSWORD });
check('密码登录要求第二步，可选通行密钥', !!r.data.challenge && r.data.challenge.methods.includes('passkey') && r.data.challenge.methods.includes('recovery'), r.data);
const ticket = r.data.challenge?.ticket;
r = await c.post('/auth/2fa/passkey/options', { ticket });
check('第二步的参数只允许这个账号的通行密钥', r.data.options?.allowCredentials?.length === 1, r.data);
r = await c.post('/auth/2fa/passkey', { ticket, response: auth.login(r.data.options) });
check('第二步通过并登录', r.status === 200 && r.data.email === EMAIL, r.data);

console.log('== 恢复码只允许消费一次');
const backup = new Client();
const second = await backup.post('/auth/login', { email: EMAIL, password: PASSWORD });
const recover = () => backup.post('/auth/2fa', { ticket: second.data.challenge.ticket, method: 'recovery', code: recovery });
const replies = await Promise.all([recover(), recover()]);
check('并发使用同一恢复码只有一次成功', replies.filter((reply) => reply.status === 200).length === 1);
console.log('== 删除通行密钥');
const mismatch = new Client();
r = await mismatch.post('/auth/passkey/options');
auth.userHandle = b64u(randomBytes(32));
r = await mismatch.post('/auth/passkey', { key: r.data.key, response: auth.login(r.data.options) });
auth.userHandle = handle;
check('免密码登录校验用户句柄', r.status === 401);
r = await me.post(`/me/passkeys/${pkId}/delete`, { password: 'wrong' });
check('删除需要密码', r.status === 400);
// 同时在两个设备上移除通行密钥，也必须保留最后一种验证方式。
const alternate = new Authenticator();
r = await me.post('/me/passkeys/options', { password: PASSWORD });
r = await me.post('/me/passkeys', { response: alternate.register(r.data.options), name: '备用密钥' });
check('添加第二把通行密钥', r.status === 200 && !r.data.recoveryCodes);
const before = (await me.get('/me/passkeys')).data;
const site = (await me.get('/admin/site')).data;
if (site.require2fa !== 'off') throw new Error('请使用未开启强制策略的专用测试管理员');
try {
  r = await me.call('PUT', '/admin/site', { require2fa: 'admins' });
  check('为管理员开启强制策略', r.status === 200);
  const removed = await Promise.all(before.map((k: { id: number }) => me.post(`/me/passkeys/${k.id}/delete`, { password: PASSWORD })));
  check('并发移除只允许删除一把', removed.filter((item) => item.status === 200).length === 1 && removed.some((item) => item.status === 400));
} finally {
  await me.call('PUT', '/admin/site', { require2fa: 'off' });
}
for (const k of (await me.get('/me/passkeys')).data) {
  r = await me.post(`/me/passkeys/${k.id}/delete`, { password: PASSWORD });
  check('删除成功', r.status === 200, r.data);
}
r = await me.get('/me/security');
check('最后一种方式删掉后恢复码清空、两步验证关闭', r.data.passkeys === 0 && r.data.recoveryLeft === 0, r.data);
c = new Client();
r = await c.post('/auth/login', { email: EMAIL, password: PASSWORD });
check('之后密码直接登录', r.status === 200 && !r.data.challenge, r.data);


console.log(bad ? `\npasskey: ${bad} 项不符` : '\npasskey: 全部通过');
process.exit(bad ? 1 : 0);
