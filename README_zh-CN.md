<div align="right">

[English](README.md) | **中文**

</div>

# rustdesk-for-cloudflare-worker

**用 Cloudflare Workers 免费承载 RustDesk 服务端（hbbs/hbbr）——无需购买 VPS。**

RustDesk 客户端内置 "Use WebSocket" 模式，本项目在 Cloudflare Workers 上实现信令（`/ws/id`）与中继（`/ws/relay`）服务，你只需要一个 Cloudflare 免费账号和一个域名。

已适配 RustDesk 1.4.9 / 1.5.5（1.4.3+ 可用）。基于 [lichon/hbbs-worker](https://github.com/lichon/hbbs-worker) 改进。

## 限制

- 所有连接强制走中继（WebSocket 模式不做 P2P 打洞）
- 免费额度：日常轻中度使用足够；全天高帧率视频流约够 10 小时/天
- 延迟比原生 hbbr 略高：通常 +30~120ms（取决于运营商到 Cloudflare 边缘节点的路由）

## 部署

准备：一个 [Cloudflare 免费账号](https://dash.cloudflare.com/sign-up)（域名托管在其中）+ Node.js ≥ 22.19.0。

> ⚠️ 默认的 `workers.dev` 域名在**中国大陆被屏蔽**，请绑定自己的域名。

### 1. 一条命令直接部署（推荐，无需建 KV 或手动配 Secret）

```bash
git clone https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker.git && cd rustdesk-for-cloudflare-worker && npm install && npx wrangler deploy
```

*（首次使用 Wrangler 若未登录，会自动打开浏览器点一次 Allow 完成登录；Durable Objects 会在部署时自动创建。）*

### 2. 打开网页设置 Key 与域名

1. *（推荐，中国大陆必须）* 在 Cloudflare 控制台 → **Workers & Pages** → 点进该 Worker → **Settings（设置）→ Domains & Routes（域和路由）→ Add（添加）→ Custom domain（自定义域）**，绑定你自己的域名（例如 `rust.example.com`）。
2. 浏览器访问你的域名，自动弹出内置的 **首次初始化向导页面**：
   - 默认已随机生成 256 位高强度 **Key**（点击右侧「刷新」可重新随机生成，也可直接手动输入自定义 Key）；
   - 填写或确认你的 **绑定域名**（支持一键检测域名连通状态）；
   - 点击 **保存配置并锁定本页面**，配置将持久化到 Durable Object SQLite 中且初始化页面立即永久锁定（之后不可再访问或修改），页面直接给出两端 RustDesk 配置清单与一键导入配置串。

### 可选：直接复制英文提示词，让 AI 帮你部署

将下面这段提示词直接发给 Claude Code、Cursor、Codex、Antigravity 等 AI 工具即可自动完成部署：

```text
Please deploy https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker to my Cloudflare account using Cloudflare Workers.
1. Verify Node.js >= 22.19.0, clone the repository, and run `npm install`.
2. Check if Wrangler is authenticated (`npx wrangler whoami`); if not, guide me to run `npx wrangler login`.
3. Deploy the Worker directly with `npx wrangler deploy` (no KV namespace or manual secrets needed; Durable Objects are created automatically from `wrangler.json`).
4. Once deployed, give me the Worker URL and guide me to:
   - Bind my own Custom Domain under Cloudflare Dashboard -> Workers & Pages -> this Worker -> Settings -> Domains & Routes -> Add -> Custom domain (required in Mainland China since `workers.dev` is blocked).
   - Open my domain in a browser to complete the built-in First-Run Setup Wizard (generate or enter a Key, save and lock it), then configure both RustDesk clients with Use WebSocket enabled and Relay Server left blank.
```

### 可选：使用脚本管理本地 `config.json` 与 Secret

如果你习惯通过本地配置文件与 Cloudflare Secrets 管理密钥和域名：

```bash
npm run setup               # 首次运行只生成 config.json，然后退出
# 编辑 config.json，填入你的域名、密钥和可选的 locationHint
npm run setup               # 再次运行：生成 wrangler.local.json 并上传 Secret
npm run deploy              # 使用 setup 生成的配置部署；不会重复上传 Secret
```

自动生成的 `config.json`（已 gitignore，不会提交）：

```json
{
	"domain": "rust.example.com",
	"key": "一串20位以上的随机字符",
	"locationHint": "apac",
	"relayLocationHint": "auto"
}
```

- `locationHint` 默认是 `apac`，仅用于共享的 `HBBS` 信令 Durable Object（也可选 `apac-ne` 或 `apac-se`）。已经创建的 `HBBS` 不会因为修改 Hint 自动迁移。
- `relayLocationHint` 默认是 `auto`：每次远程会话创建的独立 `HBBR` 会自动就近落在连接端接入的 Cloudflare 边缘节点，避免跨区绕路（例如运营商 Anycast 路由到香港、东京、新加坡或美西时，不再强行绕回固定区域）。只有在你明确想手动固定中继区域时才改成如 `apac-ne`。

验证（替换域名，返回 `101` 即成功）：

```powershell
curl.exe -s -o NUL -w "%{http_code}\n" --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" https://rust.example.com/ws/id
```

## 客户端配置（两端设备都要做）

RustDesk → 设置 → 网络 → 解锁高级网络设置：

| 配置项 | 填写内容 |
|---|---|
| **Use WebSocket** | ✅ 勾选 |
| ID 服务器 | 你的域名（不带端口和协议头） |
| 中继服务器 | 留空，让被控端使用 Worker 为本次会话分配的中继地址 |
| API Server | `https://你的域名`（必须带 https） |
| Key | 初始化网页保存的 `Key`（或 `config.json` 里的 `key`） |

被控端显示 **"就绪"** 即注册成功。服务端日志：`npm run tail`。

## 多会话与性能

- 每次远程连接都会创建一个独立的 `HBBR` Durable Object，默认自动就近创建在连接端接入的边缘节点（`RELAY_LOCATION_HINT=auto`），既避免跨区骨干绕路，也保证多个会话互不串流、不共享帧缓冲。
- `HBBS` Durable Object 只负责上线、查询和建立中继，真正的远程数据帧在各自 `HBBR` 中以同步零 Promise 分配热路径直接转发；因此可以同时开多个远程会话。
- `MAX_SESSIONS` 限制的是在线设备 ID 数量，不是同时远程会话数量。单个 `HBBR` 会话固定接收两条 WebSocket（两端各一条）。
- 默认每条中继的发送缓冲上限为 4 MiB，在高 BDP 链路上兼顾交互延迟与高分辨率关键帧/文件传输突发吞吐，避免突发帧误断线。

如果同时上线的客户端很多，可以按压测结果调整（这些是普通配置项，也可以在 Cloudflare Dashboard 的 Variables 中设置）：

```bash
# 默认 4194304（4 MiB）；高并发时如需更紧内存可调回 2097152
npx wrangler secret put MAX_RELAY_BUFFERED_BYTES -c wrangler.local.json

# 只控制“尚未完成注册”的等待连接，不限制已经建立的远程会话
npx wrangler secret put MAX_PENDING_CONNECTIONS -c wrangler.local.json

# 可选：推荐直接在 config.json 中设置 "relayLocationHint"（避免 Secret 覆盖 vars；
# 若曾用 secret put 设过 RELAY_LOCATION_HINT，切回 "auto" 前需先删除该 Secret）
npx wrangler secret delete RELAY_LOCATION_HINT -c wrangler.local.json
```

## 安全

- 全程 wss（TLS）传输；Worker 只转发 WebSocket 帧
- 默认情况下，`key` 是中继接入密钥（可通过首次访问网页向导保存，或通过 Cloudflare `RELAY_KEY` Secret 配置）。网页向导保存后会自动永久锁定；如需日后更换密钥，直接在 Cloudflare 后台添加/更新 `RELAY_KEY` Secret 即可覆盖。已有部署可继续使用原密钥，无需配置签名私钥。
- 如需使用已有的 RustDesk Ed25519 密钥对为注册设备的身份签名，请将 Worker 和两端客户端的 `key` 设为 Base64 编码的公钥。仅通过 `npx wrangler secret put KEY_PRIV -c wrangler.local.json` 将对应的私钥保存为 Worker 密文。支持 Base64 编码的种子、Base64 编码的 64 字节密钥对或 PKCS#8。配置后，密钥不匹配时会中止握手。此模式下，持有公钥的人都能通过中继接入检查。
- 默认最多 100 个在线 ID（防滥用），可用 `npx wrangler secret put MAX_SESSIONS` 调整
- 建议被控端同时设置强密码或 2FA

## 常见问题

| 现象 | 解决 |
|---|---|
| 客户端一直不"就绪" | API Server 必须以 `https://` 开头；确认客户端日志显示 `wss://` |
| 已就绪但连接时一直黑屏 | 使用 RustDesk 1.5.5 时，请清空中继服务器设置，检查日志中是否出现 `relay offer confirmed` 和同一会话的两条 `relay socket assigned`。 |
| 能上线但一连就断 | 两端 Key 必须与 `config.json` 的 `key` 一致；看 `npm run tail` 有无 `relay authentication failed` |
| 中国大陆连不上 | 必须绑自己的域名（`workers.dev` 被屏蔽）；普通 Workers 不能保证中国大陆节点，默认 `relayLocationHint: "auto"` 会自动将中继放在实际接入的边缘节点 |
| 突然全部连不上 | 免费额度用尽，每天 UTC 0 点（北京 8 点）恢复 |

## 许可

[MIT](LICENSE)。协议兼容 [RustDesk](https://github.com/rustdesk/rustdesk) 客户端 WebSocket 模式。
