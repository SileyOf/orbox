import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import type { RowDataPacket } from 'mysql2/promise';
import type { FastifyRequest } from 'fastify';
import { config } from './config.js';
import { exec, getPool, query } from './db.js';

const limits = { email: 10, ip: 30, register: 10 };
type Kind = keyof typeof limits;
type Window = { id: string; windowId: string; count: number; seq: number };

// Fastify 按受信代理列表从右向左解析，停在第一个不受信任的地址。
export function sourceIP(req: FastifyRequest) {
  const peer = req.socket.remoteAddress || 'unknown';
  const address = isIP(req.ip) ? req.ip : peer;
  if (isIP(address) !== 6) return address;
  const host = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]+):([0-9a-f]+)$/.exec(host);
  return mapped ? mapped.slice(1).flatMap(s => [parseInt(s, 16) >> 8, parseInt(s, 16) & 255]).join('.') : host;
}

export function limitId(kind: Kind, value: string) {
  const canonical = kind === 'email' ? value.trim().toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '') : value;
  return createHmac('sha256', config.appSecret).update(`orbox:limit:${kind}:${canonical}`).digest('hex');
}

function mask(kind: Kind, value: string) {
  if (kind === 'email') {
    const [user, domain] = value.split('@');
    const first = (part = '') => Array.from(part)[0]?.match(/[\p{L}\d]/u)?.[0] || '';
    return `${first(user)}***@${first(domain)}***`;
  }
  return isIP(value) === 4 ? value.replace(/\.\d+$/, '.*') : value.split(':').slice(0, 2).join(':') + ':…';
}

// 同时预留 IP 和邮箱名额，超过阈值则整个事务回滚。慢哈希不占用数据库连接。
async function reserve(items: [Kind, string][]): Promise<Window[] | null> {
  const db = await getPool().getConnection();
  try {
    await db.beginTransaction();
    const result: Window[] = [];
    for (const [kind, value] of items) {
      const id = limitId(kind, value);
      const token = randomBytes(16).toString('hex');
      await db.query(
        `INSERT INTO login_limits (id, window_id, kind, label, attempts, last_seq, updated_at, expires_at)
         VALUES (?, ?, ?, ?, 1, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3) + INTERVAL 15 MINUTE)
         ON DUPLICATE KEY UPDATE
           window_id = IF(expires_at <= UTC_TIMESTAMP(3) OR attempts = 0, ?, window_id),
           expires_at = IF(expires_at <= UTC_TIMESTAMP(3) OR attempts = 0, UTC_TIMESTAMP(3) + INTERVAL 15 MINUTE, expires_at),
           last_seq = IF(window_id = ?, 1, last_seq + 1),
           attempts = IF(window_id = ?, 1, attempts + 1), updated_at = UTC_TIMESTAMP(3)`,
        [id, token, kind, mask(kind, value), token, token, token],
      );
      const [[row]] = await db.query<RowDataPacket[]>('SELECT attempts, window_id, last_seq FROM login_limits WHERE id = ?', [id]);
      if (row.attempts > limits[kind]) {
        await db.rollback();
        return null;
      }
      result.push({ id, windowId: row.window_id, count: row.attempts, seq: row.last_seq });
    }
    await db.commit();
    return result;
  } catch (error) {
    await db.rollback();
    throw error;
  } finally { db.release(); }
}

export const reserveRegistration = (ip: string) => reserve([['register', ip]]);
export const reserveLogin = (email: string, ip: string) => reserve([['ip', ip], ['email', email]]);

export async function loginSucceeded([ip, account]: Window[]) {
  // 成功只退回本次 IP 名额，避免抹去同 IP 上其他账号的失败。窗口标识防止误改后来重建的记录。
  await exec('UPDATE login_limits SET attempts = attempts - 1 WHERE id = ? AND window_id = ? AND attempts > 0', [ip.id, ip.windowId]);
  // 邮箱只保留这次成功之后的预留。若更晚的成功已先完成，不能把它清除的次数加回来。
  await exec(`UPDATE login_limits SET attempts = LEAST(attempts, last_seq - ?)
              WHERE id = ? AND window_id = ? AND attempts > 0`, [account.seq, account.id, account.windowId]);
}

export async function listLimits() {
  const rows = await query<{ id: string; kind: Kind; label: string; count: number; updatedAt: Date; expiresAt: Date }>(
    `SELECT window_id AS id, kind, label, attempts AS count, updated_at AS updatedAt, expires_at AS expiresAt
     FROM login_limits WHERE expires_at > UTC_TIMESTAMP(3) AND attempts > 0
     ORDER BY (attempts >= IF(kind='ip', 30, 10)) DESC, updated_at DESC LIMIT 200`,
  );
  return rows.map(row => ({ ...row, limit: limits[row.kind] }));
}

export async function releaseLimit(id: string) {
  return (await exec('DELETE FROM login_limits WHERE window_id = ?', [id])).affectedRows > 0;
}

export async function cleanupLimits() {
  await exec('DELETE FROM login_limits WHERE expires_at <= UTC_TIMESTAMP(3) ORDER BY expires_at LIMIT 5000');
}
