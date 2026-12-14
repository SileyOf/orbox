import { createHmac } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON, WebAuthnCredential } from '@simplewebauthn/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolConnection, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import { createSession, publicUser, requireUser, sessionId, setSessionCookie, toUser } from '../auth.js';
import { config } from '../config.js';
import { randomToken } from '../crypto.js';
import { exec, getPool, one, query } from '../db.js';
import { siteConfig } from '../site.js';
import { ensureRecoveryCodes, fail, removeFactor, requirePassword, throttle, ticketOf, tickets } from './security.js';

// 通行密钥（Passkey / WebAuthn）：用手机、电脑的指纹、面容或硬件钥匙登录。
//  - 免密码登录：直接用通行密钥登录，它本身就同时验证了"有这台设备"和"是本人"，不再需要第二步。
//  - 两步验证：输完密码后，也可以用通行密钥代替动态码。
// 通行密钥绑定在网站的域名上（PUBLIC_URL），换了域名需要重新添加。

interface PasskeyRow {
  id: number;
  user_id: number;
  credential_id: string;
  public_key: Buffer;
  counter: number;
  transports: string[] | null;
  name: string;
  backed_up: number;
  created_at: Date;
  last_used_at: Date | null;
}

const rp = () => {
  const url = new URL(config.publicUrl);
  return { id: url.hostname, origin: url.origin, name: siteConfig().name };
};

/** 发出去的挑战，5 分钟内有效，用过即删 */
const challenges = new Map<string, { challenge: string; userId: number | null; expires: number }>();
function remember(key: string, challenge: string, userId: number | null) {
  if (challenges.size >= 5000) {
    for (const [k, v] of challenges) if (v.expires <= Date.now()) challenges.delete(k);
    if (challenges.size >= 5000) throw fail('请求过多，请稍后重试', 429);
  }
  challenges.set(key, { challenge, userId, expires: Date.now() + 5 * 60_000 });
}
function take(key: string) {
  const c = challenges.get(key);
  challenges.delete(key);
  if (!c || c.expires < Date.now()) throw fail('操作超时，请重试');
  return c;
}

/** 给通行密钥用的用户句柄：每个用户固定、不暴露数据库里的 id */
const userHandle = (userId: number) => new Uint8Array(createHmac('sha256', `${config.appSecret}:passkey-user`).update(String(userId)).digest().subarray(0, 32));

const credentialOf = (row: PasskeyRow): WebAuthnCredential => ({
  id: row.credential_id,
  publicKey: new Uint8Array(row.public_key),
  counter: Number(row.counter),
  transports: row.transports || undefined,
});

/** 按浏览器信息给新的通行密钥起个默认名字 */
function deviceName(ua: string): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, br].filter(Boolean).join(' · ') || '通行密钥';
}

const responseSchema = z.object({
  id: z.string().min(1).max(1364).regex(/^[A-Za-z0-9_-]+$/),
  rawId: z.string().max(1364), type: z.literal('public-key'), response: z.record(z.string(), z.unknown()),
}).passthrough().refine((r) => r.id === r.rawId, '凭据标识不一致');

/** 密码学验证不占用事务；验证后还要在提交会话时复核凭据是否仍有效。 */
async function verifyLogin(response: AuthenticationResponseJSON, expectedChallenge: string, userId: number | null, requireUV: boolean) {
  const row = await one<PasskeyRow>('SELECT * FROM passkeys WHERE credential_id = ?', [response.id]);
  if (!row || (userId !== null && Number(row.user_id) !== userId)) throw fail('这个通行密钥没有绑定到账号，可能已被删除', 401);
  const handle = response.response.userHandle;
  if ((userId === null || handle != null) && handle !== Buffer.from(userHandle(Number(row.user_id))).toString('base64url'))
    throw fail('通行密钥与账号不匹配', 401);
  const { id, origin } = rp();
  let verified;
  try {
    verified = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: id,
      credential: credentialOf(row),
      requireUserVerification: requireUV,
    });
  } catch (e) {
    throw fail(`通行密钥验证失败：${(e as Error).message}`, 401);
  }
  if (!verified.verified) throw fail('通行密钥验证失败', 401);
  return { row, counter: verified.authenticationInfo.newCounter, backedUp: verified.authenticationInfo.credentialBackedUp };
}

/** 与重置、删除验证方式保持同一加锁顺序：用户 → 会话 / 通行密钥。 */
async function withLockedUser<T>(id: number, work: (db: PoolConnection, user: RowDataPacket) => Promise<T>): Promise<T> {
  const db = await getPool().getConnection();
  try {
    await db.beginTransaction();
    const [[user]] = await db.query<RowDataPacket[]>('SELECT * FROM users WHERE id = ? AND disabled = 0 FOR UPDATE', [id]);
    if (!user) throw fail('账号不可用', 401);
    const result = await work(db, user);
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally {
    db.release();
  }
}

type VerifiedLogin = Awaited<ReturnType<typeof verifyLogin>>;

export async function commitPasskeyLogin({ row, counter, backedUp }: VerifiedLogin, agent: string) {
  const id = Number(row.user_id);
  return withLockedUser(id, async (db, user) => {
    const updated = await exec(
      `UPDATE passkeys SET counter = ?, backed_up = ?, last_used_at = UTC_TIMESTAMP()
       WHERE id = ? AND user_id = ? AND credential_id = ? AND counter = ?`,
      [counter, +backedUp, row.id, id, row.credential_id, row.counter], db,
    );
    if (!updated.affectedRows) throw fail('通行密钥已变更，请重试', 401);
    await exec('UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE id = ?', [id], db);
    const session = await createSession(id, agent, db);
    // 刚刚复核过至少存在一把密钥，toUser 仅需判断是否已启用。
    return { user: toUser({ ...user, passkeys: 1 }), session };
  });
}

async function finishLogin(req: FastifyRequest, reply: FastifyReply, verified: VerifiedLogin) {
  const { user, session } = await commitPasskeyLogin(verified, req.headers['user-agent'] || '');
  setSessionCookie(reply, session);
  return publicUser(user);
}

export async function storePasskey(userId: number, sid: string, key: WebAuthnCredential, backedUp: boolean, name: string) {
  return withLockedUser(userId, async (db, user) => {
    const [[active]] = await db.query<RowDataPacket[]>(
      'SELECT id FROM sessions WHERE id = ? AND user_id = ? AND expires_at > UTC_TIMESTAMP() FOR UPDATE', [sid, userId],
    );
    if (!active) throw fail('登录已过期，请重新登录', 401);
    const [[count]] = await db.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', [userId]);
    if (Number(count.n) >= 20) throw fail('通行密钥最多 20 个，请先删掉不用的');
    try {
      await exec('INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, name, backed_up) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        userId, key.id, Buffer.from(key.publicKey), key.counter, JSON.stringify(key.transports || []), name, +backedUp,
      ], db);
    } catch (error) {
      if ((error as { code?: string }).code === 'ER_DUP_ENTRY') throw fail('这个通行密钥已经添加过了');
      throw error;
    }
    return ensureRecoveryCodes({ id: userId, recovery_codes: user.recovery_codes }, db);
  });
}

export async function passkeyRoutes(app: FastifyInstance) {
  // ================= 免密码登录 =================

  app.post('/api/auth/passkey/options', async (req) => {
    throttle(`pk-login:${req.ip}`, 40);
    // 不指定凭据：由浏览器列出这台设备上属于本站的通行密钥，让用户选
    const options = await generateAuthenticationOptions({ rpID: rp().id, userVerification: 'required' });
    const key = randomToken(16);
    remember(`login:${key}`, options.challenge, null);
    return { key, options };
  });

  app.post('/api/auth/passkey', async (req, reply) => {
    const body = z.object({ key: z.string().max(64), response: responseSchema }).parse(req.body);
    throttle(`pk-login:${req.ip}`, 40);
    const { challenge } = take(`login:${body.key}`);
    const verified = await verifyLogin(body.response as unknown as AuthenticationResponseJSON, challenge, null, true);
    return finishLogin(req, reply, verified);
  });

  // ================= 两步验证的第二步 =================

  app.post('/api/auth/2fa/passkey/options', async (req) => {
    const { ticket } = z.object({ ticket: z.string() }).parse(req.body);
    const t = ticketOf(ticket);
    const keys = await query<PasskeyRow>('SELECT credential_id, transports FROM passkeys WHERE user_id = ?', [t.userId]);
    if (!keys.length) throw fail('这个账号没有通行密钥');
    const options = await generateAuthenticationOptions({
      rpID: rp().id,
      userVerification: 'preferred',
      allowCredentials: keys.map((k) => ({ id: k.credential_id, transports: k.transports || undefined })),
    });
    remember(`2fa:${ticket}`, options.challenge, t.userId);
    return { options };
  });

  app.post('/api/auth/2fa/passkey', async (req, reply) => {
    const body = z.object({ ticket: z.string(), response: responseSchema }).parse(req.body);
    const t = ticketOf(body.ticket);
    if (++t.attempts > 6) {
      tickets.delete(body.ticket);
      throw fail('尝试次数太多，请重新登录', 429);
    }
    const { challenge } = take(`2fa:${body.ticket}`);
    const verified = await verifyLogin(body.response as unknown as AuthenticationResponseJSON, challenge, t.userId, false);
    if (!tickets.delete(body.ticket)) throw fail('登录请求已失效，请重新登录', 401);
    return finishLogin(req, reply, verified);
  });

  // ================= 管理自己的通行密钥 =================

  app.get('/api/me/passkeys', { preHandler: requireUser }, async (req) =>
    (await query<PasskeyRow>('SELECT id, name, backed_up, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY id', [req.user.id])).map((r) => ({
      id: r.id,
      name: r.name,
      synced: !!r.backed_up,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    })),
  );

  /** 添加通行密钥第一步：确认密码，给出注册参数 */
  app.post('/api/me/passkeys/options', { preHandler: requireUser }, async (req) => {
    const { password } = z.object({ password: z.string() }).parse(req.body);
    await requirePassword(req, password);
    const existing = await query<PasskeyRow>('SELECT credential_id, transports FROM passkeys WHERE user_id = ?', [req.user.id]);
    if (existing.length >= 20) throw fail('通行密钥最多 20 个，请先删掉不用的');
    const { id, name } = rp();
    const options = await generateRegistrationOptions({
      rpName: name,
      rpID: id,
      userName: req.user.email,
      userDisplayName: req.user.name || req.user.email,
      userID: userHandle(req.user.id),
      attestationType: 'none',
      // 已经添加过的不再重复添加
      excludeCredentials: existing.map((k) => ({ id: k.credential_id, transports: k.transports || undefined })),
      // 存在设备里（可发现凭据），这样登录时不用先输邮箱
      authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' },
    });
    remember(`reg:${req.user.id}:${sessionId(req)}`, options.challenge, req.user.id);
    return { options };
  });

  app.post('/api/me/passkeys', { preHandler: requireUser }, async (req) => {
    const body = z.object({ response: responseSchema, name: z.string().trim().max(60).optional() }).parse(req.body);
    const { challenge } = take(`reg:${req.user.id}:${sessionId(req)}`);
    const { id, origin } = rp();
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: body.response as unknown as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: id,
        requireUserVerification: false,
      });
    } catch (e) {
      throw fail(`通行密钥添加失败：${(e as Error).message}`);
    }
    if (!result.verified) throw fail('通行密钥添加失败');
    const { credential, credentialBackedUp } = result.registrationInfo;
    if (credential.id !== body.response.id) throw fail('凭据标识不一致');
    const recoveryCodes = await storePasskey(req.user.id, sessionId(req), credential, credentialBackedUp,
      body.name || deviceName(req.headers['user-agent'] || ''));
    return { ok: true, recoveryCodes };
  });

  app.patch<{ Params: { id: string } }>('/api/me/passkeys/:id', { preHandler: requireUser }, async (req) => {
    const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    await exec('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?', [name, req.params.id, req.user.id]);
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/me/passkeys/:id/delete', { preHandler: requireUser }, async (req) => {
    const { password } = z.object({ password: z.string() }).parse(req.body);
    const u = await requirePassword(req, password);
    await removeFactor(u, { passkey: req.params.id });
    return { ok: true };
  });
}
