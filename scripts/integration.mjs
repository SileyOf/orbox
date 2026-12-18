// 只使用临时数据库、临时管理员和回环端口。不加载项目 .env，也不继承生产集成密钥。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('../server/', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'orbox-integration-'));
const local = '127.0.0.1';
const origin = 'http://localhost:5173';
const random = (bytes = 24) => randomBytes(bytes).toString('hex');
const containers = [];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 150_000 }).trim();
const admin = { email: 'admin@orbox.test', password: random() };
const env = {
  PATH: process.env.PATH, HOME: dir, TMPDIR: dir, DATA_DIR: dir, ORBOX_LOCAL_ONLY: 'true',
  PUBLIC_URL: origin, APP_SECRET: random(32), SETUP_CODE: random(4).toUpperCase(),
  DB_HOST: local, DB_NAME: 'orbox_test', DB_USER: 'orbox_test', DB_PASSWORD: random(),
  ORBOX_TEST_EMAIL: admin.email, ORBOX_TEST_PASSWORD: admin.password, ORBOX_ORIGIN: origin,
};
let server;

function service(image, ports, settings = {}) {
  const args = ['run', '--detach', '--rm', ...ports.flatMap(port => ['-p', `${local}::${port}`])];
  for (const [key, value] of Object.entries(settings)) args.push('-e', `${key}=${value}`);
  const id = docker(...args, image);
  containers.push(id);
  return ports.map(port => docker('port', id, `${port}/tcp`).split(':').pop());
}

async function waitForBanner(port, prefix) {
  for (let i = 0; i < 60; i++) {
    const ok = await new Promise(resolve => {
      const socket = createConnection(Number(port), local);
      socket.setTimeout(1000, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.once('data', data => { resolve(data.toString().startsWith(prefix)); socket.destroy(); });
      socket.once('close', () => resolve(false));
    });
    if (ok) return;
    await delay(300);
  }
  throw new Error(`邮件测试服务未就绪：${port}`);
}

async function start() {
  const socket = createServer().listen(0, local);
  await once(socket, 'listening');
  env.PORT = String(socket.address().port);
  env.ORBOX_URL = `http://${local}:${env.PORT}`;
  await new Promise(resolve => socket.close(resolve));
  server = spawn(process.execPath, ['dist/index.js'], { cwd, env, stdio: ['ignore', 'ignore', 'inherit'] });
  await ready(false);
}
async function ready(installed) {
  for (let i = 0; i < 200; i++) {
    if (server.exitCode !== null || server.signalCode) throw new Error('本地测试服务提前退出');
    const res = await fetch(env.ORBOX_URL + '/api/auth/status', { signal: AbortSignal.timeout(1800) }).catch(() => null);
    if (res?.ok && (!installed || !(await res.json()).setup)) return;
    await delay(300);
  }
  throw new Error('本地测试服务启动超时');
}
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  const done = once(server, 'exit');
  server.kill('SIGTERM');
  const timer = setTimeout(() => server.kill('SIGKILL'), 8000);
  await done;
  clearTimeout(timer);
}
function check(name, ...args) {
  console.log(`\n[集成] ${name} ${args.join(' ')}`);
  execFileSync(process.execPath, ['--import', 'tsx', `test/${name}.mts`, ...args], { cwd, env, stdio: 'inherit', timeout: 100_000 });
}

try {
  [env.DB_PORT] = service('mysql:8.4', [3306], {
    MYSQL_ROOT_PASSWORD: random(), MYSQL_USER: env.DB_USER, MYSQL_PASSWORD: env.DB_PASSWORD, MYSQL_DATABASE: env.DB_NAME,
  });
  const mysql = containers[0];
  const [smtp, api] = service('axllent/mailpit:v1.35.1', [1025, 8025]);
  env.ORBOX_TEST_MAILPIT_URL = `http://${local}:${api}`;
  env.ORBOX_TEST_SMTP_HOST = local;
  env.ORBOX_TEST_MAILPIT_SMTP_PORT = smtp;
  env.ORBOX_TEST_MAIL_PASSWORD = random(12);
  [env.ORBOX_TEST_SMTP_PORT, env.ORBOX_TEST_IMAP_PORT] = service('greenmail/standalone:2.1.3', [3025, 3143], {
    GREENMAIL_OPTS: `-Dgreenmail.setup.test.smtp -Dgreenmail.setup.test.imap -Dgreenmail.hostname=0.0.0.0 -Dgreenmail.users=mail:${env.ORBOX_TEST_MAIL_PASSWORD}@orbox.test`,
  });
  for (let i = 0; i < 90; i++) {
    if (docker('exec', mysql, 'sh', '-c', 'MYSQL_PWD="$MYSQL_PASSWORD" mysql -h 127.0.0.1 -u "$MYSQL_USER" "$MYSQL_DATABASE" -NB -e "SELECT 1" 2>/dev/null || true') === '1') break;
    if (i === 89) throw new Error('MySQL 未就绪');
    await delay(700);
  }
  check('upgrade');
  await Promise.all([waitForBanner(smtp, '220'), waitForBanner(env.ORBOX_TEST_SMTP_PORT, '220'), waitForBanner(env.ORBOX_TEST_IMAP_PORT, '* OK')]);
  await start();
  const installed = await fetch(env.ORBOX_URL + '/api/setup/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin },
    body: JSON.stringify({ code: env.SETUP_CODE, admin, site: { name: 'Orbox Test', timezone: 'Asia/Shanghai', registration: 'closed', publicUrl: origin } }),
  });
  assert.equal(installed.status, 200, '首次安装失败');
  await ready(true);
  for (const name of ['login-limits', 'recovery-race', 'passkey-store', 'passkey.e2e', 'enforce2fa.e2e', 'core-api', 'mail-api', 'maintenance-api']) check(name);
  await stop();
  await start();
  await ready(true);
  check('maintenance-api', '--resume');
  console.log('\n集成测试通过');
} finally {
  await stop();
  for (const id of containers.reverse()) {
    try { docker('rm', '-f', '-v', id); } catch { console.warn('请检查测试容器', id.slice(0, 12)); }
  }
  await rm(dir, { recursive: true, force: true });
}
