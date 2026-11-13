# invite-watch

盯着一个 Discord 社区的邀请链接，**社区一开放加入，就给你自己发一封邮件**。

- 跑在 Cloudflare Workers 免费版上，用你自己的邮箱发信给自己，**个人使用零成本**。
- 每 3 分钟检测一次。
- 不需要 Discord 账号，也不会用到任何账号：只是查询邀请链接的公开信息。
- 不只能盯某一个社区：**只要社区有一条公开、固定不变的邀请链接，并且是用 Discord 的「暂停邀请」功能来控制开关的**，都可以监控。

## 它是怎么判断「开放」的

Discord 服务器暂停邀请时，邀请链接的公开信息里会带一个 `INVITES_DISABLED` 标记；重新开放后标记消失。本工具每 3 分钟看一次这个标记，从「有」变成「没有」时发邮件。

所以这些情况**监控不了**：

- 社区每次开放都换一条新的邀请链接（旧链接直接失效）。
- 社区靠别的办法限制加入（比如进去以后要审核、答题）。

## 你需要准备

1. 一个 [Cloudflare](https://dash.cloudflare.com/sign-up) 账号（免费）。
2. 电脑上装好 [Node.js](https://nodejs.org/)（装 LTS 版本即可）。
3. 一个能用 SMTP 发信的邮箱，比如 QQ 邮箱或 163 邮箱，以及它的**授权码**（不是登录密码）。
   - QQ 邮箱：网页版邮箱 → 设置 → 账号 → 开启 SMTP 服务 → 生成授权码。
   - 163 邮箱：网页版邮箱 → 设置 → POP3/SMTP/IMAP → 开启 SMTP 服务 → 生成授权码。
   - 菜单位置各家会调整，以邮箱页面为准。

## 部署步骤

下面的命令都在本项目的文件夹里执行。

### 1. 下载并安装依赖

```sh
git clone https://github.com/steiqi/invite-watch.git
cd invite-watch
npm install
```

### 2. 登录 Cloudflare

```sh
npx wrangler@latest login
```

会打开浏览器让你授权。

### 3. 创建一个 KV（用来记住上次的状态）

```sh
npx wrangler@latest kv namespace create STATE
```

输出里有一串 32 位的 `id`，复制下来。

### 4. 改配置文件 `wrangler.jsonc`

- `kv_namespaces` 里的 `id`：换成上一步复制的 id。
- `INVITE`：换成你要监控的邀请链接（或邀请码），比如 `https://discord.gg/xxxx`。
- `SMTP_HOST`：QQ 邮箱保持 `smtp.qq.com`；163 邮箱改成 `smtp.163.com`。

### 5. 填邮箱账号和授权码

```sh
npx wrangler@latest secret put MAIL_USER
npx wrangler@latest secret put MAIL_PASS
```

- `MAIL_USER`：你的发信邮箱地址，比如 `123456@qq.com`。
- `MAIL_PASS`：邮箱的授权码。

每条命令执行后会让你输入内容，输入时屏幕上不显示，粘贴后回车即可。第一次执行时如果问你要不要创建 Worker，选是。

默认发给发信邮箱自己。想发到另一个邮箱，再执行：

```sh
npx wrangler@latest secret put MAIL_TO
```

### 6. 部署

```sh
npx wrangler@latest deploy
```

成功后会显示你的地址，形如 `https://invite-watch.<你的子域名>.workers.dev`。

### 7. 验证

**发一封测试信**（把地址换成你自己的）：

```sh
curl -X POST https://invite-watch.<你的子域名>.workers.dev/test-mail
```

返回 `{"ok":true}` 并且邮箱收到测试信，就说明邮箱配置正确。10 分钟内只能测一次。没收到先看垃圾邮件。

**看检测状态**：浏览器打开 `https://invite-watch.<你的子域名>.workers.dev/check`。

- 刚部署完，定时检测要等一会儿才开始跑（实测等了大约 12 分钟），在那之前页面里只有 `invite` 一项。
- 开始跑之后能看到 `lastCheck`（上次检测时间）、`open`（当前是否开放）、`name`（社区名字）。确认 `name` 是你要监控的社区。

如果部署时社区本来就是开放的，第一轮检测就会发一封通知。

## 要知道的限制

- **有些轮次拿不到结果。** Cloudflare 的出口 IP 是很多人共用的，Discord 经常对它限流。程序会自动重试，但实测仍有大约两成的轮次查不到结果，那一轮就等于没查，开放可能晚 3 到 6 分钟才发现。`/check` 里的 `today.noResult` 是今天没拿到结果的轮数，`today.maxNoResultStreak` 是最长连续几轮。想减少这种情况，见下面的「可选：中转」。
- **发现有延迟。** 每 3 分钟查一次，所以最多晚 3 分钟发现；邮件送达和邮箱 App 的提醒还要再花一点时间。
- **只在「关闭 → 开放」时发一封。** 一直开着不会重复发；关了再开会再发。邮件没发出去的话，下一轮会重试。
- **免费额度。** 每 3 分钟一轮，一天写 480 次 KV，Cloudflare 免费版每天上限 1000 次，够用。不要把检测间隔改到 2 分钟以下，否则会超。
- **只监控一条链接。** 想监控多个社区，就部署多份（改 `wrangler.jsonc` 里的 `name` 和 `INVITE`，各建一个 KV）。

## 可选：中转（减少查不到结果的轮次）

`relay/` 里是一个很小的中转，部署在 [Vercel](https://vercel.com/)（免费）上。Worker 直接查被限流时，会让它换个网络出口再查一次。它同样不带任何账号。

1. 把 `relay` 文件夹作为一个项目部署到 Vercel。
2. 在 Vercel 项目的环境变量里加 `RELAY_KEY`，值自己随便起一串。
3. 回到本项目，执行：

   ```sh
   npx wrangler@latest secret put RELAY_URL
   npx wrangler@latest secret put RELAY_KEY
   ```

   `RELAY_URL` 填 `https://<你的 Vercel 项目地址>/api/check`，`RELAY_KEY` 填上一步那一串。

说明：Worker 里「被限流就走中转」这部分逻辑，在作者自己的部署里长期使用过，效果很好。但 `relay/` 里的这份中转代码是为开源重写的，只做过本地测试，没有在 Vercel 上实际部署验证过。

## 常见问题

**测试信返回 `ok: false`？** 看 `error` 里的内容。出现 `535` 或 `authentication` 字样，一般是授权码不对，或者填成了登录密码；也可能是邮箱还没开启 SMTP 服务。

**`/check` 里 `lastMailError` 有内容？** 说明检测到了开放但邮件没发出去，内容就是报错原因；下一轮会自动重试。

**怎么停掉？** `npx wrangler@latest delete`。

**怎么改监控的链接？** 改 `wrangler.jsonc` 里的 `INVITE`，重新执行 `npx wrangler@latest deploy`。

## 本地测试

```sh
npm test
```

用的是模拟的 Discord 和模拟的邮箱，不会发出真实请求。

## 许可

MIT，见 [LICENSE](LICENSE)。
