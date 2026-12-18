import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { access, constants, mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { config, DATA_DIR } from '../config.js';
import { exec, one } from '../db.js';

export const cacheOptions = z.object({
  enabled: z.boolean(), maxMB: z.number().int().min(1).max(10240), ttlDays: z.number().int().min(1).max(90),
}).strict();
type Options = z.infer<typeof cacheOptions>;
const defaults: Options = { enabled: true, maxMB: 512, ttlDays: 7 };
const MiB = 1024 * 1024;
const maxBundle = 64 * MiB;
const maxFiles = 10_000;
const filePattern = /^[0-9a-f]{64}\.bin$/;
const tmpPattern = /^[0-9a-f]{64}\.bin\.[0-9a-f]{16}\.tmp$/;

type Part = { filename?: string; contentType: string; size: number; cid?: string; content: Buffer };
type Loader = () => Promise<Part[]>;
type Entry = { bytes: number; touched: number };

// 同一邮件的所有附件只解析一次。文件中不保存信件正文、用户地址或 IMAP 登录信息。
function pack(parts: Part[], key: Buffer, name: string, limit: number): Buffer | null {
  if (!parts.length || parts.reduce((size, p) => size + p.content.length, 0) > limit) return null;
  const header = Buffer.from(JSON.stringify(parts.map(({ filename, contentType, cid, content }) =>
    ({ filename, contentType, cid, size: content.length }))));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name));
  const blocks = [cipher.update(length), cipher.update(header), ...parts.map(p => cipher.update(p.content)), cipher.final()];
  const packed = Buffer.concat([iv, cipher.getAuthTag(), ...blocks]);
  return packed.length <= limit ? packed : null;
}

function unpack(data: Buffer, key: Buffer, name: string): Part[] {
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(name));
  cipher.setAuthTag(data.subarray(12, 28));
  const plain = Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]);
  let offset = 4 + plain.readUInt32BE(0);
  const meta: Omit<Part, 'content'>[] = JSON.parse(plain.subarray(4, offset).toString('utf8'));
  return meta.map(part => {
    const content = plain.subarray(offset, offset + part.size);
    offset += part.size;
    return { ...part, content };
  });
}

/** 单实例、单数据目录。磁盘操作串行，IMAP 下载在锁外，同一封邮件合并在途请求。 */
export class AttachmentCache {
  private readonly key: Buffer;
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Part[]>>();
  private bytes = 0;
  private hits = 0;
  private misses = 0;
  private loaded = false;
  private clearPending = false;
  private queue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private lastWarning = 0;

  constructor(private readonly dir: string, secret: string, private options: Options) {
    if (!secret) throw new Error('缺少附件缓存密钥');
    this.key = createHmac('sha256', secret).update('orbox:attachment-cache:v1').digest();
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.queue.then(fn);
    this.queue = result.catch(() => {});
    return result;
  }

  private warn() {
    // 下次操作重新扫描，避免磁盘暂时离线后继续使用过期索引。
    this.loaded = false;
    if (Date.now() - this.lastWarning > 60_000) {
      this.lastWarning = Date.now();
      console.warn('[cache] 附件缓存暂不可用，请检查数据目录权限和剩余空间');
    }
  }

  private async init() {
    if (this.loaded) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const list: [string, Entry][] = [];
    for (const file of await readdir(this.dir, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      const path = join(this.dir, file.name);
      if (tmpPattern.test(file.name)) await unlink(path);
      if (!filePattern.test(file.name)) continue;
      const info = await stat(path);
      list.push([file.name, { bytes: info.size, touched: info.mtimeMs }]);
    }
    this.entries.clear();
    this.bytes = 0;
    for (const [name, entry] of list.sort((a, b) => a[1].touched - b[1].touched)) {
      this.entries.set(name, entry);
      this.bytes += entry.bytes;
    }
    this.loaded = true;
    await this.trim();
  }

  private async drop(name: string) {
    const entry = this.entries.get(name);
    if (!entry) return;
    try { await unlink(join(this.dir, name)); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    this.entries.delete(name);
    this.bytes -= entry.bytes;
  }

  private async trim(extra = 0) {
    const cutoff = Date.now() - this.options.ttlDays * 86400_000;
    for (const [name, entry] of this.entries) {
      if (!this.clearPending && this.options.enabled && entry.touched > cutoff && this.bytes + extra <= this.options.maxMB * MiB
        && this.entries.size + (extra ? 1 : 0) <= maxFiles) break;
      await this.drop(name);
    }
    this.clearPending = false;
  }

  private async read(name: string) {
    await this.init();
    await this.trim();
    const entry = this.entries.get(name);
    if (!entry || !this.options.enabled) return null;
    const path = join(this.dir, name);
    try {
      if (entry.bytes > maxBundle) throw new Error('缓存文件过大');
      const parts = unpack(await readFile(path), this.key, name);
      const now = new Date();
      await utimes(path, now, now);
      this.entries.delete(name);
      this.entries.set(name, { ...entry, touched: now.getTime() });
      return parts;
    } catch {
      await this.drop(name);
      return null;
    }
  }

  private async save(name: string, parts: Part[], generation: number) {
    if (!this.options.enabled || generation !== this.generation) return;
    await this.init();
    if (this.entries.has(name)) return;
    const data = pack(parts, this.key, name, Math.min(maxBundle, this.options.maxMB * MiB));
    if (!data) return;
    await this.trim(data.length);
    const path = join(this.dir, name);
    const tmp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, data, { flag: 'wx', mode: 0o600 });
      await rename(tmp, path);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
    this.entries.set(name, { bytes: data.length, touched: Date.now() });
    this.bytes += data.length;
  }

  get(identity: readonly (string | number | null)[], load: Loader): Promise<Part[]> {
    if (!this.options.enabled) return load();
    const name = createHmac('sha256', this.key).update(JSON.stringify(identity)).digest('hex') + '.bin';
    const current = this.pending.get(name);
    if (current) return current;
    const generation = this.generation;
    const job = this.serial(() => this.read(name)).catch(() => { this.warn(); return null; }).then(async hit => {
      if (hit) { this.hits++; return hit; }
      this.misses++;
      const parts = await load();
      await this.serial(() => this.save(name, parts, generation)).catch(() => this.warn());
      return parts;
    }).finally(() => { if (this.pending.get(name) === job) this.pending.delete(name); });
    this.pending.set(name, job);
    return job;
  }

  // 数据库保存与磁盘清理分开报告。清理失败时保留意图，恢复后再试。
  private async maintain() {
    let diskWarning: string | null = null;
    try {
      await this.init();
      // 已有内存索引且没有过期项时，trim 不访问磁盘，仍需检查目录是否可用。
      if (!(await stat(this.dir)).isDirectory()) throw new Error('缓存目录不可用');
      await access(this.dir, constants.R_OK | constants.W_OK | constants.X_OK);
      await this.trim();
    } catch {
      this.warn();
      diskWarning = '缓存目录暂不可用，统计可能不准确，清理可能未完成。请检查目录权限和剩余空间后刷新。';
    }
    return { ...this.options, bytes: this.bytes, files: this.entries.size, hits: this.hits, misses: this.misses, diskWarning };
  }

  stats() {
    return this.serial(() => this.maintain());
  }

  configure(options: Options, persist?: () => Promise<unknown>) {
    return this.serial(async () => {
      await persist?.();
      this.options = options;
      if (!options.enabled) this.clearPending = true;
      this.generation++;
      this.pending.clear();
      return this.maintain();
    });
  }

  clear() {
    return this.serial(async () => {
      this.generation++;
      this.pending.clear();
      this.clearPending = true;
      return this.maintain();
    });
  }
}

let cache: AttachmentCache;
export function attachments() { return cache; }
export async function initAttachmentCache() {
  const saved = await one('SELECT v FROM site_settings WHERE k = ?', ['attachmentCache']);
  cache = new AttachmentCache(join(DATA_DIR, 'attachment-cache'), config.appSecret, cacheOptions.safeParse(saved?.v).data ?? defaults);
  const prune = () => cache.stats().catch(() => console.warn('[cache] 附件缓存清理失败'));
  void prune();
  setInterval(prune, 3600_000).unref();
}
export function saveCacheOptions(options: Options) {
  return cache.configure(options, () => exec('INSERT INTO site_settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)',
    ['attachmentCache', JSON.stringify(options)]));
}
