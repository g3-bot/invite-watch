// 可选的中转，部署在 Vercel 上：Worker 直接查 Discord 被限流时，从这里换个网络出口再查一次。
// 同样不带任何账号，只是转发一次公开查询。需要在 Vercel 项目里设置环境变量 RELAY_KEY（自己随便起一串）。
export const config = { runtime: 'edge' };

export default async function handler(request) {
  if (!process.env.RELAY_KEY || request.headers.get('x-relay-key') !== process.env.RELAY_KEY) {
    return new Response('forbidden', { status: 403 });
  }
  const code = new URL(request.url).searchParams.get('code') || '';
  if (!/^[A-Za-z0-9-]+$/.test(code)) return new Response('bad code', { status: 400 });
  const resp = await fetch(`https://discord.com/api/v9/invites/${code}`, { headers: { 'User-Agent': 'invite-watch-relay/1.0' } });
  let guild = null;
  if (resp.ok) {
    try {
      guild = (await resp.json()).guild;
    } catch {}
  }
  return Response.json({ status: resp.status, features: guild ? guild.features : null, name: guild ? guild.name : null });
}
