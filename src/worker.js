import { WorkerMailer } from 'worker-mailer';

// 被 Discord 限流（429）时一轮最多查几次；要等太久就不等了，留给下一轮
const CHECK_MAX_TRIES = 4;
const CHECK_MAX_WAIT_MS = 20000;
const CHECK_MIN_WAIT_MS = 5000;
const STATUS_KEY = 'status';

// INVITE 可以填邀请码，也可以直接填整条邀请链接
function inviteCode(env) {
  const m = String(env.INVITE || '').trim().match(/([A-Za-z0-9-]+)\/?$/);
  return m ? m[1] : '';
}

// 从 Discord 的回答里读出「开没开」：服务器暂停邀请时，features 里会有 INVITES_DISABLED
function readInvite(data) {
  const features = data && data.guild && data.guild.features;
  if (!Array.isArray(features)) return null; // 不是服务器邀请，或者回答不完整：不当成开放
  return { open: !features.includes('INVITES_DISABLED'), name: data.guild.name || '' };
}

async function waitMsOf(resp) {
  let ms = 2000;
  const header = parseFloat(resp.headers.get('retry-after'));
  if (header > 0) ms = Math.ceil(header * 1000);
  try {
    const body = await resp.json();
    if (body.retry_after > 0) ms = Math.ceil(body.retry_after * 1000);
  } catch {}
  return ms;
}

// 直接问 Discord（不带任何账号）。Cloudflare 的出口 IP 是很多人共用的，经常被限流，所以会重试几次
async function checkDirect(code) {
  let resp;
  for (let tries = 1; ; tries++) {
    resp = await fetch(`https://discord.com/api/v9/invites/${code}`, { headers: { 'User-Agent': 'invite-watch/1.0' } });
    if (resp.status !== 429 || tries >= CHECK_MAX_TRIES) break;
    const wait = await waitMsOf(resp);
    if (wait > CHECK_MAX_WAIT_MS) break;
    await new Promise((r) => setTimeout(r, Math.max(wait, CHECK_MIN_WAIT_MS) + Math.random() * 500));
  }
  if (!resp.ok) return { ok: false, status: resp.status };
  const info = readInvite(await resp.json());
  return info ? { ok: true, status: 200, ...info } : { ok: false, status: 200 };
}

// 可选的中转：直接查被限流时，让架在别处的中转（见 relay/）换个网络出口再查一次
async function checkRelay(env, code) {
  try {
    const url = new URL(env.RELAY_URL.trim());
    url.searchParams.set('code', code);
    const resp = await fetch(url, { headers: { 'x-relay-key': env.RELAY_KEY.trim() }, signal: AbortSignal.timeout(10000) });
    if (!resp.ok) return null;
    const data = await resp.json();
    const info = data.status === 200 ? readInvite({ guild: { features: data.features, name: data.name } }) : null;
    return info ? { ok: true, status: 200, via: 'relay', ...info } : null;
  } catch {
    return null;
  }
}

async function sendMail(env, subject, text) {
  const mailer = await WorkerMailer.connect({
    credentials: { username: env.MAIL_USER, password: env.MAIL_PASS },
    authType: 'plain',
    host: env.SMTP_HOST || 'smtp.qq.com',
    port: 465,
    secure: true,
  });
  try {
    await mailer.send({
      from: { email: env.MAIL_USER, name: 'invite-watch' },
      to: { email: env.MAIL_TO || env.MAIL_USER },
      subject,
      text,
    });
  } finally {
    mailer.close().catch(() => {});
  }
}

// 按北京时间每天一份的统计，/check 里能看到今天查得顺不顺
function countToday(status, result) {
  const day = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const s = status.today && status.today.date === day ? status.today : { date: day, checks: 0, limited: 0, noResult: 0, maxNoResultStreak: 0 };
  s.checks++;
  if (result.status === 429) s.limited++;
  status.noResultStreak = result.ok ? 0 : (status.noResultStreak || 0) + 1;
  if (!result.ok) s.noResult++;
  s.maxNoResultStreak = Math.max(s.maxNoResultStreak, status.noResultStreak);
  status.today = s;
}

async function runCheck(env) {
  const code = inviteCode(env);
  if (!code) return { ok: false, note: 'INVITE 没填' };
  const status = (await env.STATE.get(STATUS_KEY, 'json')) || {};
  let result = await checkDirect(code);
  if (!result.ok && env.RELAY_URL && env.RELAY_KEY) result = (await checkRelay(env, code)) || result;

  status.lastCheck = new Date().toISOString();
  status.lastCheckStatus = result.status;
  countToday(status, result);

  if (result.ok) {
    status.name = result.name;
    if (result.open && status.open !== true) {
      // 从关闭变成开放（或者第一次运行时就是开着的）：发一封。没发出去就不记「已通知」，下一轮再试
      try {
        await sendMail(
          env,
          `「${result.name}」已开放加入！`,
          `检测到「${result.name}」的邀请已开放，尽快加入：https://discord.gg/${code}\n\n（开放窗口可能很短，看到邮件就冲）`
        );
        status.open = true;
        status.openedAt = status.lastCheck;
        status.lastMailError = null;
      } catch (e) {
        status.lastMailError = String((e && e.message) || e).slice(0, 200);
      }
    } else if (!result.open) {
      status.open = false;
    }
  }
  // 每轮写一次 KV：每 3 分钟一轮是一天 480 次，免费版每天能写 1000 次
  await env.STATE.put(STATUS_KEY, JSON.stringify(status));
  return result;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runCheck(env).then((r) => console.log('check:', JSON.stringify(r))));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/check') {
      // 只读上一轮定时检测留下的结果，不额外去问 Discord
      const status = (await env.STATE.get(STATUS_KEY, 'json')) || {};
      return Response.json({ invite: inviteCode(env), ...status });
    }
    if (url.pathname === '/test-mail' && request.method === 'POST') {
      // 给自己发一封测试信，确认邮箱配置没问题；10 分钟内只能测一次，防止被人刷
      if (await env.STATE.get('test_mail_lock')) return Response.json({ ok: false, error: '10 分钟内已经测过了' }, { status: 429 });
      await env.STATE.put('test_mail_lock', '1', { expirationTtl: 600 });
      try {
        await sendMail(env, 'invite-watch 发信测试', '这是一封测试邮件。收到说明邮箱配置正确，开放时会像这样通知你。');
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({ ok: false, error: String((e && e.message) || e) });
      }
    }
    return new Response('invite-watch ok');
  },
};
