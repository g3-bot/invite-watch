// 本地测试：假的 SMTP、假的 Discord，不发任何真实请求
import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import assert from 'node:assert/strict';

const tmp = new URL('./.test-worker.mjs', import.meta.url);
writeFileSync(
  tmp,
  readFileSync(new URL('./src/worker.js', import.meta.url), 'utf8')
    .replace(/^import \{ WorkerMailer \} from 'worker-mailer';/, 'const WorkerMailer = globalThis.__mailer;')
    .replace('const CHECK_MIN_WAIT_MS = 5000;', 'const CHECK_MIN_WAIT_MS = 1;')
);

let mails, discord, relay, calls;
globalThis.__mailer = {
  connect: async (o) => {
    if (globalThis.__mailer.down) throw new Error('smtp down');
    return { send: async (m) => mails.push({ host: o.host, ...m }), close: async () => {} };
  },
};
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  calls.push(url);
  if (url.startsWith('https://discord.com/')) {
    const r = discord.length > 1 ? discord.shift() : discord[0];
    return typeof r === 'number' ? new Response('{"retry_after":0.001}', { status: r }) : Response.json(r);
  }
  if (url.startsWith('https://relay.example/')) {
    if (init.headers['x-relay-key'] !== 'rk') return new Response('forbidden', { status: 403 });
    return Response.json(relay);
  }
  throw new Error('unexpected fetch ' + url);
};

const guild = (...features) => ({ guild: { name: '测试社区', features } });
function makeEnv(extra = {}) {
  const store = new Map();
  const puts = [];
  return {
    store,
    puts,
    INVITE: 'https://discord.gg/abc-123',
    MAIL_USER: 'me@qq.com',
    MAIL_PASS: 'p',
    ...extra,
    STATE: {
      get: async (k, type) => (store.has(k) ? (type === 'json' ? JSON.parse(store.get(k)) : store.get(k)) : null),
      put: async (k, v) => { puts.push(k); store.set(k, v); },
    },
  };
}

const worker = (await import(tmp.href)).default;
const tick = async (env) => {
  let p;
  await worker.scheduled({}, env, { waitUntil: (x) => { p = x; } });
  return p;
};
const status = async (env) => (await worker.fetch(new Request('https://x/check'), env)).json();
const reset = () => { mails = []; calls = []; relay = null; globalThis.__mailer.down = false; };

try {
  // 关闭 → 不发；变成开放 → 发一封给自己；一直开着 → 不重复发；关了再开 → 再发一封
  reset();
  let env = makeEnv();
  discord = [guild('COMMUNITY', 'INVITES_DISABLED')];
  await tick(env);
  assert.equal(calls[0], 'https://discord.com/api/v9/invites/abc-123');
  assert.equal(mails.length, 0);
  assert.equal((await status(env)).open, false);
  discord = [guild('COMMUNITY')];
  await tick(env);
  await tick(env);
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to.email, 'me@qq.com');
  assert.ok(mails[0].subject.includes('测试社区') && mails[0].text.includes('https://discord.gg/abc-123'));
  discord = [guild('INVITES_DISABLED')];
  await tick(env);
  discord = [guild()];
  await tick(env);
  assert.equal(mails.length, 2);
  assert.equal(env.puts.length, 5); // 每轮只写一次 KV

  // 第一次运行时就是开着的：也通知；MAIL_TO 可以指定别的收件邮箱
  reset();
  env = makeEnv({ MAIL_TO: 'other@163.com', SMTP_HOST: 'smtp.163.com', INVITE: 'abc' });
  discord = [guild()];
  await tick(env);
  assert.equal(mails[0].to.email, 'other@163.com');
  assert.equal(mails[0].host, 'smtp.163.com');

  // 邮件没发出去：不算已通知，下一轮再发
  reset();
  env = makeEnv();
  discord = [guild()];
  globalThis.__mailer.down = true;
  await tick(env);
  assert.ok((await status(env)).lastMailError.includes('smtp down'));
  globalThis.__mailer.down = false;
  await tick(env);
  assert.equal(mails.length, 1);

  // 被限流：重试后拿到结果；一直被限流、链接失效、回答里没有服务器信息：都不当成开放，也不发信
  reset();
  env = makeEnv();
  discord = [429, 429, guild('INVITES_DISABLED')];
  await tick(env);
  assert.equal((await status(env)).open, false);
  for (const bad of [429, 404, { type: 1 }]) {
    discord = [bad];
    await tick(env);
  }
  assert.equal(mails.length, 0);
  let s = await status(env);
  assert.equal(s.open, false);
  assert.deepEqual([s.today.checks, s.today.noResult, s.today.maxNoResultStreak], [4, 3, 3]);

  // 配了中转：直接查被限流时由中转补上
  reset();
  env = makeEnv({ RELAY_URL: 'https://relay.example/api/check', RELAY_KEY: 'rk' });
  discord = [429];
  relay = { status: 200, features: ['COMMUNITY'], name: '测试社区' };
  await tick(env);
  assert.equal(mails.length, 1);
  assert.ok(calls.at(-1).includes('code=abc-123'));
  relay = { status: 429, features: null };
  await tick(env);
  assert.equal((await status(env)).today.noResult, 1);

  // 测试信 10 分钟内只能发一次
  reset();
  env = makeEnv();
  const test = () => worker.fetch(new Request('https://x/test-mail', { method: 'POST' }), env);
  assert.equal((await (await test()).json()).ok, true);
  assert.equal((await test()).status, 429);
  assert.equal(mails.length, 1);

  // 中转本身：口令不对拒绝；口令对了转发 Discord 的结果
  const relayHandler = (await import('./relay/api/check.js')).default;
  process.env.RELAY_KEY = 'rk';
  discord = [guild('INVITES_DISABLED')];
  assert.equal((await relayHandler(new Request('https://r/api/check?code=abc'))).status, 403);
  const out = await (await relayHandler(new Request('https://r/api/check?code=abc', { headers: { 'x-relay-key': 'rk' } }))).json();
  assert.deepEqual(out, { status: 200, features: ['INVITES_DISABLED'], name: '测试社区' });

  console.log('all tests passed');
} finally {
  rmSync(tmp);
}
