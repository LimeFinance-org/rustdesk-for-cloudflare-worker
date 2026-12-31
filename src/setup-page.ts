const REPO_URL = 'https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker'

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;')
}

/**
 * Self-contained first-run Setup Wizard rendered only when neither env.RELAY_KEY
 * nor Durable Object setup storage has been initialized yet.
 * Zero external assets or CDNs so it loads reliably inside Mainland China.
 */
export function renderSetupPage(currentHost: string): string {
	const safeHost = escapeHtml(currentHost.toLowerCase())
	const isWorkersDev = currentHost.toLowerCase().endsWith('.workers.dev')

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RustDesk Relay · 初始化配置</title>
<style>
:root {
	--bg: #0b0d12;
	--card: #131722;
	--card-2: #191f2e;
	--border: rgba(255, 255, 255, 0.1);
	--border-focus: #38bdf8;
	--text: #f1f5f9;
	--muted: #94a3b8;
	--accent: #0ea5e9;
	--accent-hover: #0284c7;
	--ok: #22c55e;
	--ok-bg: rgba(34, 197, 94, 0.12);
	--warn: #f59e0b;
	--warn-bg: rgba(245, 158, 11, 0.12);
	--err: #ef4444;
	--err-bg: rgba(239, 68, 68, 0.12);
	--mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
	--sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
}
@media (prefers-color-scheme: light) {
	:root {
		--bg: #f8fafc;
		--card: #ffffff;
		--card-2: #f1f5f9;
		--border: rgba(15, 23, 42, 0.12);
		--border-focus: #0284c7;
		--text: #0f172a;
		--muted: #475569;
		--accent: #0284c7;
		--accent-hover: #0369a1;
		--ok-bg: rgba(34, 197, 94, 0.1);
		--warn-bg: rgba(245, 158, 11, 0.12);
		--err-bg: rgba(239, 68, 68, 0.1);
	}
}
* { box-sizing: border-box; }
body {
	margin: 0;
	min-height: 100vh;
	font-family: var(--sans);
	background: var(--bg);
	color: var(--text);
	display: flex;
	align-items: center;
	justify-content: center;
	padding: 24px 16px;
	line-height: 1.55;
}
.shell {
	width: 100%;
	max-width: 560px;
}
.topbar {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin-bottom: 16px;
	gap: 12px;
}
.brand {
	display: flex;
	align-items: center;
	gap: 10px;
	font-weight: 600;
	font-size: 15px;
}
.dot {
	width: 10px;
	height: 10px;
	border-radius: 999px;
	background: var(--accent);
	box-shadow: 0 0 0 4px rgba(14, 165, 233, 0.18);
}
.lang-btn {
	background: var(--card);
	color: var(--muted);
	border: 1px solid var(--border);
	border-radius: 8px;
	padding: 5px 10px;
	font-size: 12px;
	cursor: pointer;
}
.lang-btn:hover { color: var(--text); border-color: var(--border-focus); }
.card {
	background: var(--card);
	border: 1px solid var(--border);
	border-radius: 16px;
	padding: 28px;
	box-shadow: 0 18px 40px rgba(0, 0, 0, 0.16);
}
h1 {
	margin: 0 0 6px;
	font-size: 22px;
	font-weight: 700;
	letter-spacing: -0.01em;
}
.subtitle {
	margin: 0 0 22px;
	font-size: 14px;
	color: var(--muted);
}
.field {
	margin-bottom: 20px;
}
.label-row {
	display: flex;
	align-items: center;
	justify-content: space-between;
	margin-bottom: 7px;
	gap: 8px;
}
label {
	font-size: 13px;
	font-weight: 600;
}
.badge {
	font-size: 11px;
	padding: 2px 8px;
	border-radius: 999px;
	font-weight: 600;
}
.badge-ok { background: var(--ok-bg); color: var(--ok); }
.badge-warn { background: var(--warn-bg); color: var(--warn); }
.input-group {
	display: flex;
	align-items: stretch;
	gap: 8px;
}
input[type="text"] {
	flex: 1;
	min-width: 0;
	background: var(--card-2);
	color: var(--text);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 11px 13px;
	font-size: 14px;
	font-family: var(--mono);
	outline: none;
	transition: border-color 0.15s ease;
}
input[type="text"]:focus {
	border-color: var(--border-focus);
}
.icon-btn {
	display: inline-flex;
	align-items: center;
	justify-content: center;
	gap: 5px;
	background: var(--card-2);
	color: var(--text);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 0 12px;
	font-size: 13px;
	font-weight: 500;
	cursor: pointer;
	white-space: nowrap;
	transition: border-color 0.15s ease, background 0.15s ease;
}
.icon-btn:hover {
	border-color: var(--border-focus);
}
.icon-btn svg {
	width: 16px;
	height: 16px;
	flex-shrink: 0;
}
.spin { animation: spin 0.35s ease; }
@keyframes spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
.hint {
	margin-top: 7px;
	font-size: 12px;
	color: var(--muted);
}
.alert {
	border-radius: 10px;
	padding: 11px 13px;
	font-size: 13px;
	margin-bottom: 18px;
	border: 1px solid transparent;
}
.alert-warn { background: var(--warn-bg); border-color: rgba(245, 158, 11, 0.25); color: var(--text); }
.alert-err { background: var(--err-bg); border-color: rgba(239, 68, 68, 0.3); color: var(--err); }
.alert-ok { background: var(--ok-bg); border-color: rgba(34, 197, 94, 0.28); color: var(--text); }
.hidden { display: none !important; }
details {
	margin-top: 10px;
	background: var(--card-2);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 10px 13px;
	font-size: 12.5px;
	color: var(--muted);
}
summary {
	cursor: pointer;
	font-weight: 600;
	color: var(--text);
}
details ol {
	margin: 8px 0 2px;
	padding-left: 18px;
}
details li { margin-bottom: 4px; }
.primary-btn {
	width: 100%;
	background: var(--accent);
	color: #ffffff;
	border: none;
	border-radius: 11px;
	padding: 13px 16px;
	font-size: 15px;
	font-weight: 600;
	cursor: pointer;
	transition: background 0.15s ease, opacity 0.15s ease;
}
.primary-btn:hover { background: var(--accent-hover); }
.primary-btn:disabled { opacity: 0.6; cursor: not-allowed; }
.secondary-btn {
	width: 100%;
	background: var(--card-2);
	color: var(--text);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 11px 14px;
	font-size: 13.5px;
	font-weight: 600;
	cursor: pointer;
	margin-top: 10px;
}
.secondary-btn:hover { border-color: var(--border-focus); }
.kv-list {
	display: grid;
	gap: 10px;
	margin: 16px 0;
}
.kv-item {
	background: var(--card-2);
	border: 1px solid var(--border);
	border-radius: 10px;
	padding: 10px 12px;
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
}
.kv-meta { min-width: 0; }
.kv-label { font-size: 11.5px; color: var(--muted); }
.kv-value {
	font-size: 13.5px;
	font-family: var(--mono);
	font-weight: 600;
	word-break: break-all;
}
.copy-mini {
	background: var(--card);
	color: var(--text);
	border: 1px solid var(--border);
	border-radius: 7px;
	padding: 5px 10px;
	font-size: 12px;
	cursor: pointer;
	flex-shrink: 0;
}
.copy-mini:hover { border-color: var(--border-focus); }
.footer {
	margin-top: 16px;
	text-align: center;
	font-size: 12px;
	color: var(--muted);
}
.footer a { color: var(--muted); text-decoration: underline; }
.status-line {
	margin-top: 7px;
	font-size: 12px;
	min-height: 18px;
}
.status-ok { color: var(--ok); }
.status-warn { color: var(--warn); }
.status-err { color: var(--err); }
</style>
</head>
<body>
<div class="shell">
	<div class="topbar">
		<div class="brand">
			<span class="dot"></span>
			<span>RustDesk Relay · Cloudflare Workers</span>
		</div>
		<button type="button" class="lang-btn" id="langToggle">EN</button>
	</div>

	<div class="card" id="setupView">
		<h1 data-i18n="title">初始化你的中继服务</h1>
		<p class="subtitle" data-i18n="subtitle">首次访问设置连接密钥（Key）和域名，保存后本页面将自动永久锁定，无需手动配置 KV 或命令行。</p>

		<div id="workersDevAlert" class="alert alert-warn${isWorkersDev ? '' : ' hidden'}" data-i18n="workersDevWarn">
			检测到你正在通过默认的 workers.dev 域名访问（中国大陆无法直连）。建议在下方填写你自己的域名，并按指引在 Cloudflare 后台添加自定义域。
		</div>
		<div id="errorBox" class="alert alert-err hidden"></div>

		<form id="setupForm" novalidate>
			<div class="field">
				<div class="label-row">
					<label for="keyInput" data-i18n="keyLabel">连接密钥（Key）</label>
					<span class="badge badge-ok" id="keyBadge" data-i18n="keyRandom">已随机生成</span>
				</div>
				<div class="input-group">
					<input id="keyInput" name="key" type="text" autocomplete="off" spellcheck="false" required>
					<button type="button" class="icon-btn" id="refreshKeyBtn" title="重新生成随机密钥">
						<svg id="refreshIcon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>
						<span data-i18n="refreshBtn">刷新</span>
					</button>
					<button type="button" class="icon-btn" id="copyKeyBtn" data-i18n="copyBtn">复制</button>
				</div>
				<div class="hint" data-i18n="keyHint">默认已生成 256 位高强度随机密钥；你也可以点击右侧「刷新」换一串，或直接清空手动输入（至少 20 个字符，不能含换行或首尾空格）。</div>
			</div>

			<div class="field">
				<div class="label-row">
					<label for="domainInput" data-i18n="domainLabel">绑定域名（自定义域名）</label>
					<span class="badge ${isWorkersDev ? 'badge-warn' : 'badge-ok'}" id="domainBadge" data-i18n="${isWorkersDev ? 'domainWorkersDev' : 'domainCustom'}">${isWorkersDev ? '当前 workers.dev' : '当前自定义域名'}</span>
				</div>
				<div class="input-group">
					<input id="domainInput" name="domain" type="text" autocomplete="off" spellcheck="false" value="${safeHost}" placeholder="rust.example.com">
					<button type="button" class="icon-btn" id="checkDomainBtn" data-i18n="checkBtn">检测连通</button>
				</div>
				<div id="domainStatus" class="status-line"></div>
				<div class="hint" data-i18n="domainHint">只需填写纯域名（不带 https:// 和端口）。留空则自动使用客户端连接的域名。</div>

				<details${isWorkersDev ? ' open' : ''}>
					<summary data-i18n="guideSummary">如何在 Cloudflare 后台绑定你自己的域名？（3 步完成）</summary>
					<ol>
						<li data-i18n="guide1">打开 Cloudflare 控制台 → <strong>Workers &amp; Pages</strong> → 点进当前 Worker。</li>
						<li data-i18n="guide2">进入 <strong>Settings（设置）→ Domains &amp; Routes（域和路由）</strong> → 点击 <strong>Add（添加）→ Custom domain（自定义域）</strong>。</li>
						<li data-i18n="guide3">输入上面填写的域名（须已托管在该 Cloudflare 账号下），点击添加即可自动配置 DNS 与 HTTPS 证书，约 30 秒生效。</li>
					</ol>
				</details>
			</div>

			<button type="submit" class="primary-btn" id="submitBtn" data-i18n="submitBtn">保存配置并锁定本页面</button>
		</form>
	</div>

	<div class="card hidden" id="doneView">
		<h1 data-i18n="doneTitle">配置已保存并生效</h1>
		<p class="subtitle" data-i18n="doneSubtitle">初始化入口已自动永久锁定。请立即复制下面的配置填到两端 RustDesk 客户端（关闭或刷新本页后 Key 将不再显示）。</p>

		<div class="alert alert-ok" data-i18n="donePath">
			RustDesk → 设置 → 网络 → 解锁网络设置 → ID/中继服务器（两端均需勾选 <strong>Use WebSocket</strong>）
		</div>

		<div class="kv-list" id="resultList"></div>

		<button type="button" class="primary-btn" id="copyImportBtn" data-i18n="copyImportBtn">一键复制 RustDesk 导入配置串</button>
		<button type="button" class="secondary-btn" id="copyAllBtn" data-i18n="copyAllBtn">复制纯文本配置清单</button>

		<div class="hint" style="margin-top:14px" data-i18n="resetHint">
			如果日后需要更换 Key，只需在 Cloudflare 后台 → 本 Worker → Settings → Variables and Secrets 添加名为 <code>RELAY_KEY</code> 的 Secret 即可直接覆盖。
		</div>
	</div>

	<div class="footer">
		<a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">LimeFinance-org/rustdesk-for-cloudflare-worker</a>
	</div>
</div>

<script>
(() => {
	const currentHost = ${JSON.stringify(currentHost.toLowerCase()).replace(/</g, '\\u003c')};
	const i18n = {
		zh: {
			toggle: 'EN',
			title: '初始化你的中继服务',
			subtitle: '首次访问设置连接密钥（Key）和域名，保存后本页面将自动永久锁定，无需手动配置 KV 或命令行。',
			workersDevWarn: '检测到你正在通过默认的 workers.dev 域名访问（中国大陆无法直连）。建议在下方填写你自己的域名，并按指引在 Cloudflare 后台添加自定义域。',
			keyLabel: '连接密钥（Key）',
			keyRandom: '已随机生成',
			keyCustom: '手动输入',
			refreshBtn: '刷新',
			copyBtn: '复制',
			copied: '已复制',
			keyHint: '默认已生成 256 位高强度随机密钥；你也可以点击右侧「刷新」换一串，或直接清空手动输入（至少 20 个字符，不能含换行或首尾空格）。',
			domainLabel: '绑定域名（自定义域名）',
			domainWorkersDev: '当前 workers.dev',
			domainCustom: '当前自定义域名',
			checkBtn: '检测连通',
			checking: '检测中...',
			domainHint: '只需填写纯域名（不带 https:// 和端口）。留空则自动使用客户端连接的域名。',
			guideSummary: '如何在 Cloudflare 后台绑定你自己的域名？（3 步完成）',
			guide1: '打开 Cloudflare 控制台 → Workers & Pages → 点进当前 Worker。',
			guide2: '进入 Settings（设置）→ Domains & Routes（域和路由）→ 点击 Add（添加）→ Custom domain（自定义域）。',
			guide3: '输入上面填写的域名（须已托管在该 Cloudflare 账号下），点击添加即可自动配置 DNS 与 HTTPS 证书，约 30 秒生效。',
			submitBtn: '保存配置并锁定本页面',
			submitting: '保存中...',
			doneTitle: '配置已保存并生效',
			doneSubtitle: '初始化入口已自动永久锁定。请立即复制下面的配置填到两端 RustDesk 客户端（关闭或刷新本页后 Key 将不再显示）。',
			donePath: 'RustDesk → 设置 → 网络 → 解锁网络设置 → ID/中继服务器（两端均需勾选 Use WebSocket）',
			copyImportBtn: '一键复制 RustDesk 导入配置串',
			copyAllBtn: '复制纯文本配置清单',
			resetHint: '如果日后需要更换 Key，只需在 Cloudflare 后台 → 本 Worker → Settings → Variables and Secrets 添加名为 RELAY_KEY 的 Secret 即可直接覆盖。',
			errKeyLen: '密钥至少需要 20 个字符，且不能包含换行或首尾空格。',
			errDomain: '域名格式不正确，请只填写纯域名（例如 rust.example.com），不要带 https:// 或端口。',
			errLocked: '该服务已经完成初始化并锁定。如需更改密钥，请在 Cloudflare 后台设置 RELAY_KEY Secret。',
			errNetwork: '保存失败，请检查网络后重试。',
			checkOk: '✅ 检测通过：该域名已成功指向你的 RustDesk Worker！',
			checkFail: '⏳ 暂未连通该域名：请先在 Cloudflare 后台将该域名添加为 Custom domain，等待约 30 秒后再测（不影响现在先保存配置）。',
			checkEmpty: '请先输入要检测的域名。',
			fId: 'ID 服务器（ID Server）',
			fRelay: '中继服务器（Relay Server）',
			fRelayVal: '留空（什么都不填）',
			fApi: 'API 服务器（API Server）',
			fKey: 'Key',
			fWs: 'Use WebSocket / 使用 WebSocket',
			fWsVal: '✅ 勾选开启',
		},
		en: {
			toggle: '中文',
			title: 'Initialize Your RustDesk Relay',
			subtitle: 'Set your relay Key and domain on first visit. Once saved, this setup page locks permanently — no KV or CLI required.',
			workersDevWarn: 'You are visiting via *.workers.dev (blocked in Mainland China). Enter your own domain below and attach it as a Custom Domain in Cloudflare.',
			keyLabel: 'Relay Key',
			keyRandom: 'Auto-generated',
			keyCustom: 'Custom',
			refreshBtn: 'Refresh',
			copyBtn: 'Copy',
			copied: 'Copied',
			keyHint: 'A 256-bit random key is pre-filled. Click Refresh to generate another, or type your own key (at least 20 characters, single line, no leading/trailing spaces).',
			domainLabel: 'Custom Domain',
			domainWorkersDev: 'workers.dev',
			domainCustom: 'Custom domain',
			checkBtn: 'Test',
			checking: 'Testing...',
			domainHint: 'Hostname only (no https:// or port). Leave blank to use the incoming request host automatically.',
			guideSummary: 'How to bind your own domain in Cloudflare (3 steps)',
			guide1: 'Open Cloudflare Dashboard → Workers & Pages → select this Worker.',
			guide2: 'Go to Settings → Domains & Routes → click Add → Custom domain.',
			guide3: 'Enter the domain above (must be hosted on your Cloudflare account) to auto-provision DNS and TLS (~30s).',
			submitBtn: 'Save & Lock Setup',
			submitting: 'Saving...',
			doneTitle: 'Setup Saved & Locked',
			doneSubtitle: 'This setup page is now permanently locked. Copy your settings into both RustDesk clients now — refreshing this page will hide the Key.',
			donePath: 'RustDesk → Settings → Network → Unlock network settings → ID/Relay Server (enable Use WebSocket on both devices)',
			copyImportBtn: 'Copy RustDesk Import Config String',
			copyAllBtn: 'Copy Plain-Text Summary',
			resetHint: 'To rotate the Key later, set a RELAY_KEY secret in Cloudflare Dashboard → Settings → Variables and Secrets.',
			errKeyLen: 'Key must be at least 20 characters, single-line, with no leading or trailing spaces.',
			errDomain: 'Invalid domain. Enter a bare hostname like rust.example.com (no https:// or port).',
			errLocked: 'Already initialized and locked. Set RELAY_KEY in Cloudflare Secrets to override.',
			errNetwork: 'Failed to save configuration. Please try again.',
			checkOk: '✅ Connected: this domain is routed to your RustDesk Worker!',
			checkFail: '⏳ Not reachable yet: add it as a Custom Domain in Cloudflare Dashboard and retry in ~30s (you can still save now).',
			checkEmpty: 'Enter a domain to test first.',
			fId: 'ID Server',
			fRelay: 'Relay Server',
			fRelayVal: '(Leave blank)',
			fApi: 'API Server',
			fKey: 'Key',
			fWs: 'Use WebSocket',
			fWsVal: '✅ Enabled',
		},
	};

	let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
	let isAutoKey = true;
	let savedResult = null;

	const $ = (id) => document.getElementById(id);
	const keyInput = $('keyInput');
	const domainInput = $('domainInput');
	const keyBadge = $('keyBadge');
	const errorBox = $('errorBox');
	const domainStatus = $('domainStatus');

	function generateKey() {
		const bytes = new Uint8Array(32);
		crypto.getRandomValues(bytes);
		let bin = '';
		for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
		return btoa(bin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
	}

	function cleanDomainInput(raw) {
		return raw.trim().replace(/^https?:\\/\\//i, '').replace(/\\/.*$/, '').replace(/:\\d+$/, '').toLowerCase();
	}

	function isValidDomainClient(value) {
		if (!value) return true;
		if (value.length > 253 || /[\\s/:]/.test(value)) return false;
		if (value.startsWith('.') || value.endsWith('.') || value.includes('..') || /^\\d+(?:\\.\\d+){3}$/.test(value)) return false;
		if (value === 'example.com' || value.endsWith('.example.com')) return false;
		try {
			const u = new URL('https://' + value);
			return u.hostname === value && value.includes('.');
		} catch { return false; }
	}

	async function copyText(text, btn) {
		try {
			await navigator.clipboard.writeText(text);
		} catch {
			const ta = document.createElement('textarea');
			ta.value = text;
			document.body.appendChild(ta);
			ta.select();
			document.execCommand('copy');
			ta.remove();
		}
		if (btn) {
			const orig = btn.textContent;
			btn.textContent = i18n[lang].copied;
			setTimeout(() => { btn.textContent = orig; }, 1400);
		}
	}

	function applyLang() {
		const dict = i18n[lang];
		document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
		$('langToggle').textContent = dict.toggle;
		document.querySelectorAll('[data-i18n]').forEach((el) => {
			const k = el.getAttribute('data-i18n');
			if (k && dict[k] !== undefined) el.textContent = dict[k];
		});
		keyBadge.textContent = isAutoKey ? dict.keyRandom : dict.keyCustom;
		if (savedResult) renderDone(savedResult.domain, savedResult.key);
	}

	function showError(msg) {
		errorBox.textContent = msg;
		errorBox.classList.remove('hidden');
	}

	function hideError() {
		errorBox.classList.add('hidden');
		errorBox.textContent = '';
	}

	function renderDone(domain, key) {
		const dict = i18n[lang];
		const apiUrl = 'https://' + domain;
		const rows = [
			{ label: dict.fId, value: domain, copy: domain },
			{ label: dict.fRelay, value: dict.fRelayVal, copy: '' },
			{ label: dict.fApi, value: apiUrl, copy: apiUrl },
			{ label: dict.fKey, value: key, copy: key },
			{ label: dict.fWs, value: dict.fWsVal, copy: '' },
		];
		const list = $('resultList');
		list.innerHTML = '';
		rows.forEach((row) => {
			const item = document.createElement('div');
			item.className = 'kv-item';
			const meta = document.createElement('div');
			meta.className = 'kv-meta';
			const l = document.createElement('div');
			l.className = 'kv-label';
			l.textContent = row.label;
			const v = document.createElement('div');
			v.className = 'kv-value';
			v.textContent = row.value;
			meta.appendChild(l);
			meta.appendChild(v);
			item.appendChild(meta);
			if (row.copy) {
				const b = document.createElement('button');
				b.type = 'button';
				b.className = 'copy-mini';
				b.textContent = dict.copyBtn;
				b.addEventListener('click', () => copyText(row.copy, b));
				item.appendChild(b);
			}
			list.appendChild(item);
		});
	}

	keyInput.value = generateKey();
	applyLang();

	$('langToggle').addEventListener('click', () => {
		lang = lang === 'zh' ? 'en' : 'zh';
		applyLang();
	});

	$('refreshKeyBtn').addEventListener('click', () => {
		keyInput.value = generateKey();
		isAutoKey = true;
		keyBadge.textContent = i18n[lang].keyRandom;
		const icon = $('refreshIcon');
		icon.classList.remove('spin');
		void icon.offsetWidth;
		icon.classList.add('spin');
		hideError();
	});

	keyInput.addEventListener('input', () => {
		isAutoKey = false;
		keyBadge.textContent = i18n[lang].keyCustom;
		hideError();
	});

	$('copyKeyBtn').addEventListener('click', () => copyText(keyInput.value, $('copyKeyBtn')));

	$('checkDomainBtn').addEventListener('click', async () => {
		const dict = i18n[lang];
		const cleaned = cleanDomainInput(domainInput.value);
		domainInput.value = cleaned;
		if (!cleaned) {
			domainStatus.className = 'status-line status-warn';
			domainStatus.textContent = dict.checkEmpty;
			return;
		}
		if (!isValidDomainClient(cleaned)) {
			domainStatus.className = 'status-line status-err';
			domainStatus.textContent = dict.errDomain;
			return;
		}
		domainStatus.className = 'status-line';
		domainStatus.textContent = dict.checking;
		try {
			const res = await fetch('https://' + cleaned + '/healthz', { mode: 'cors', cache: 'no-store' });
			const data = res.ok ? await res.json() : null;
			if (data && data.ok === true && data.service === 'rustdesk-relay') {
				domainStatus.className = 'status-line status-ok';
				domainStatus.textContent = dict.checkOk;
			} else {
				domainStatus.className = 'status-line status-warn';
				domainStatus.textContent = dict.checkFail;
			}
		} catch {
			domainStatus.className = 'status-line status-warn';
			domainStatus.textContent = dict.checkFail;
		}
	});

	$('setupForm').addEventListener('submit', async (e) => {
		e.preventDefault();
		hideError();
		const dict = i18n[lang];
		const key = keyInput.value;
		const domain = cleanDomainInput(domainInput.value);
		domainInput.value = domain;

		if (key.trim() !== key || /[\\r\\n]/.test(key) || key.length < 20 || key.length > 256) {
			showError(dict.errKeyLen);
			keyInput.focus();
			return;
		}
		if (!isValidDomainClient(domain)) {
			showError(dict.errDomain);
			domainInput.focus();
			return;
		}

		const btn = $('submitBtn');
		btn.disabled = true;
		btn.textContent = dict.submitting;

		try {
			const res = await fetch('/_setup', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ key, domain }),
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok) {
				if (res.status === 403 || data.error === 'already_configured') {
					showError(dict.errLocked);
				} else {
					showError(data.message || dict.errNetwork);
				}
				btn.disabled = false;
				btn.textContent = dict.submitBtn;
				return;
			}

			const finalDomain = data.domain || domain || currentHost;
			savedResult = { domain: finalDomain, key };
			renderDone(finalDomain, key);
			$('setupView').classList.add('hidden');
			$('doneView').classList.remove('hidden');
		} catch {
			showError(dict.errNetwork);
			btn.disabled = false;
			btn.textContent = dict.submitBtn;
		}
	});

	$('copyImportBtn').addEventListener('click', () => {
		if (!savedResult) return;
		const payload = JSON.stringify({
			host: savedResult.domain,
			relay: '',
			api: 'https://' + savedResult.domain,
			key: savedResult.key,
		});
		const bytes = new TextEncoder().encode(payload);
		let bin = '';
		for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
		const encoded = btoa(bin).replace(/=+$/, '').split('').reverse().join('');
		copyText(encoded, $('copyImportBtn'));
	});

	$('copyAllBtn').addEventListener('click', () => {
		if (!savedResult) return;
		const dict = i18n[lang];
		const text = [
			dict.fId + ': ' + savedResult.domain,
			dict.fRelay + ': ' + dict.fRelayVal,
			dict.fApi + ': https://' + savedResult.domain,
			dict.fKey + ': ' + savedResult.key,
			dict.fWs + ': ' + dict.fWsVal,
		].join('\\n');
		copyText(text, $('copyAllBtn'));
	});
})();
</script>
</body>
</html>`
}
