/**
 * Reads config.json (domain + key + location hint), generates
 * wrangler.local.json from the wrangler.json template and uploads the relay
 * secrets as Cloudflare secrets. The key never lands in any tracked file.
 *
 * Usage: npm run setup
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const configPath = path.join(root, 'config.json')

function fail(msg) {
	console.error(`❌ ${msg}`)
	process.exit(1)
}

const LOCATION_HINTS = new Set([
	'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
])

function isValidDomain(value) {
	if (typeof value !== 'string' || value.length === 0 || value.length > 253) {
		return false
	}
	if (value.trim() !== value || /[\s/:]/.test(value)) {
		return false
	}
	const lower = value.toLowerCase()
	if (lower.startsWith('.') || lower.endsWith('.') || lower.includes('..') || /^\d+(?:\.\d+){3}$/.test(lower)) {
		return false
	}
	try {
		const parsed = new URL(`https://${lower}`)
		const placeholder = lower === 'example.com' || lower.endsWith('.example.com')
		return parsed.hostname === lower && lower.includes('.') && !placeholder
	} catch {
		return false
	}
}

// 1. Load user config -------------------------------------------------------
if (!existsSync(configPath)) {
	// First run: generate a self-explanatory config.json for the user to edit.
	const template = {
		_说明_domain:
			'把 domain 改成你自己的域名（须已托管在你的 Cloudflare 账号），例如 rust.example.com | Change "domain" to your own domain hosted in your Cloudflare account',
		_说明_key:
			'把 key 改成一串 20 位以上的随机字符，之后填进每个 RustDesk 客户端的 Key 字段 | Change "key" to a random string (20+ chars); it also goes into the Key field of every RustDesk client',
		_说明_locationHint:
			'默认 apac，仅用于 HBBS 信令 Durable Object 区域提示；可选 apac-ne / apac-se。每个远程会话的 HBBR 默认自动就近创建在连接节点（可通过 relayLocationHint 手动固定） | Default apac for the HBBS signaling DO; per-session HBBR relays auto-place near connecting peers unless relayLocationHint is pinned',
		domain: 'rust.example.com',
		key: randomBytes(32).toString('base64url'),
		locationHint: 'apac',
		relayLocationHint: 'auto',
	}
	writeFileSync(configPath, JSON.stringify(template, null, '\t') + '\n')
	fail('config.json has been created. Please edit its "domain" and "key", then run again.')
}

let config
try {
	config = JSON.parse(readFileSync(configPath, 'utf8'))
} catch (e) {
	fail(`config.json is not valid JSON: ${e.message}`)
}

const { domain, key, locationHint = 'apac', relayLocationHint = 'auto' } = config
if (!isValidDomain(domain)) {
	fail('Please set "domain" in config.json to your own domain (hosted in your Cloudflare account).')
}
const normalizedDomain = domain.toLowerCase()
if (typeof key !== 'string' || key.trim() !== key || /[\r\n]/.test(key) || key.length < 20) {
	fail('Please set "key" in config.json to a single-line random string (at least 20 chars).')
}
const normalizedLocationHint = typeof locationHint === 'string' ? locationHint.trim().toLowerCase() : ''
if (!LOCATION_HINTS.has(normalizedLocationHint)) {
	fail('Please set "locationHint" to a valid Durable Object hint such as "apac", "apac-ne" or "apac-se".')
}
const normalizedRelayLocationHint = typeof relayLocationHint === 'string' ? relayLocationHint.trim().toLowerCase() : ''
if (normalizedRelayLocationHint !== 'auto' && !LOCATION_HINTS.has(normalizedRelayLocationHint)) {
	fail('Please set "relayLocationHint" to "auto" or a valid Durable Object hint such as "apac-ne" or "apac-se".')
}

// 2. Generate wrangler.local.json ------------------------------------------
const templatePath = path.join(root, 'wrangler.json')
const wrangler = JSON.parse(readFileSync(templatePath, 'utf8'))
wrangler.routes = [{ pattern: normalizedDomain, custom_domain: true }]
const nextVars = { ...(wrangler.vars || {}), DO_LOCATION_HINT: normalizedLocationHint }
if (normalizedRelayLocationHint === 'auto') {
	delete nextVars.RELAY_LOCATION_HINT
} else {
	nextVars.RELAY_LOCATION_HINT = normalizedRelayLocationHint
}
wrangler.vars = nextVars
const localPath = path.join(root, 'wrangler.local.json')
writeFileSync(localPath, JSON.stringify(wrangler, null, '\t') + '\n')
console.log(`✅ Generated wrangler.local.json (domain: ${normalizedDomain}, locationHint: ${normalizedLocationHint}, relayLocationHint: ${normalizedRelayLocationHint})`)

// 3. Upload secrets ---------------------------------------------------------
const localWranglerBin = path.join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
function putSecret(name, value) {
	const args = ['secret', 'put', name, '-c', 'wrangler.local.json']
	const res = existsSync(localWranglerBin)
		? spawnSync(process.execPath, [localWranglerBin, ...args], {
			cwd: root,
			input: value + '\n',
			stdio: ['pipe', 'inherit', 'inherit'],
		})
		: spawnSync('npx', ['wrangler', ...args], {
			cwd: root,
			shell: true,
			input: value + '\n',
			stdio: ['pipe', 'inherit', 'inherit'],
		})
	if (res.status !== 0) fail(`Failed to upload secret ${name}. Did you run "npx wrangler login"?`)
	console.log(`✅ Secret ${name} uploaded`)
}

putSecret('RELAY_KEY', key)
putSecret('HBBS_RELAY_URL', `wss://${normalizedDomain}`)

console.log('\n🎉 Setup complete. Now run: npm run deploy')
