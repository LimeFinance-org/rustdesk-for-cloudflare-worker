import { Hbbs as Hbbs_, Hbbr as Hbbr_ } from './hbbs'
import type { WorkerEnv } from './env'
import { readLocationHint, readOptionalLocationHint } from './protocol-utils'
import { renderSetupPage } from './setup-page'
import { isWebSocketUpgrade, upgradeRequiredResponse } from './websocket'

export class Hbbs extends Hbbs_ { }
export class Hbbr extends Hbbr_ { }

const REPO_URL = 'https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker'
const RELAY_PATH_PREFIX = '/ws/relay/'
const MAX_SETUP_BODY_BYTES = 4096

const SETUP_PAGE_HEADERS: HeadersInit = {
	'Content-Type': 'text/html; charset=utf-8',
	'Cache-Control': 'no-store',
	'X-Robots-Tag': 'noindex, nofollow',
	'X-Frame-Options': 'DENY',
	'X-Content-Type-Options': 'nosniff',
	'Referrer-Policy': 'no-referrer',
	'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src https: 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
}

const HEALTHZ_HEADERS: HeadersInit = {
	'Content-Type': 'application/json; charset=utf-8',
	'Access-Control-Allow-Origin': '*',
	'Cache-Control': 'no-store',
}

function redirectToRepo(): Response {
	return Response.redirect(REPO_URL, 302)
}

function getHbbsStub(env: WorkerEnv) {
	const hbbsId = env.HBBS.idFromName('hbbs')
	return env.HBBS.get(hbbsId, {
		locationHint: readLocationHint(env.DO_LOCATION_HINT),
	})
}

async function handleSetupSubmit(request: Request, url: URL, env: WorkerEnv): Promise<Response> {
	const origin = request.headers.get('Origin')
	if (origin && origin !== url.origin) {
		return Response.json(
			{ error: 'forbidden', message: 'Cross-origin setup requests are not allowed' },
			{ status: 403, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	if (env.RELAY_KEY?.trim()) {
		return Response.json(
			{ error: 'already_configured', message: 'Already configured via RELAY_KEY secret' },
			{ status: 403, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	const rawBody = await request.text()
	if (new TextEncoder().encode(rawBody).byteLength > MAX_SETUP_BODY_BYTES) {
		return Response.json(
			{ error: 'payload_too_large', message: 'Request body is too large' },
			{ status: 413, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	let parsed: unknown
	try {
		parsed = JSON.parse(rawBody)
	} catch {
		return Response.json(
			{ error: 'invalid_json', message: 'Invalid JSON body' },
			{ status: 400, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		return Response.json(
			{ error: 'invalid_json', message: 'Expected a JSON object' },
			{ status: 400, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	const record = parsed as Record<string, unknown>
	const rawKey = typeof record.key === 'string' ? record.key : ''
	const rawDomain = typeof record.domain === 'string' ? record.domain : ''

	const result = await getHbbsStub(env).initializeSetup(rawKey, rawDomain)
	if (!result.ok) {
		const status = result.error === 'already_configured' ? 403 : 400
		return Response.json(
			{ error: result.error, message: result.message },
			{ status, headers: { 'Cache-Control': 'no-store' } },
		)
	}

	return Response.json(
		{ ok: true, domain: result.domain || url.hostname.toLowerCase() },
		{ status: 200, headers: { 'Cache-Control': 'no-store' } },
	)
}

export default {
	async fetch(request: Request, env: WorkerEnv): Promise<Response> {
		try {
			const url = new URL(request.url)
			const { pathname } = url

			if (pathname === '/ws/id') {
				if (request.method !== 'GET') {
					return redirectToRepo()
				}
				if (!isWebSocketUpgrade(request)) {
					return upgradeRequiredResponse()
				}

				return await getHbbsStub(env).fetch(request)
			}

			if (pathname === '/ws/relay' || pathname === RELAY_PATH_PREFIX) {
				if (request.method !== 'GET') {
					return redirectToRepo()
				}
				if (!isWebSocketUpgrade(request)) {
					return upgradeRequiredResponse()
				}
				return new Response('missing relay session; clear Relay Server override on client', {
					status: 400,
				})
			}

			if (pathname.startsWith(RELAY_PATH_PREFIX)) {
				if (request.method !== 'GET') {
					return redirectToRepo()
				}
				const session = pathname.slice(RELAY_PATH_PREFIX.length)
				if (!session || session.includes('/')) {
					return redirectToRepo()
				}
				if (!isWebSocketUpgrade(request)) {
					return upgradeRequiredResponse()
				}
				if (session.length > 256) {
					return new Response('invalid request', { status: 400 })
				}

				let hbbrId: DurableObjectId
				try {
					hbbrId = env.HBBR.idFromString(session)
				} catch {
					return new Response('invalid session', { status: 400 })
				}

				// By default, omit locationHint on per-session HBBR creation so
				// Cloudflare places the relay right at the connecting peer's
				// nearest DO-capable edge PoP, avoiding cross-region detours.
				const relayHint = readOptionalLocationHint(env.RELAY_LOCATION_HINT)
				const hbbrObj = relayHint
					? env.HBBR.get(hbbrId, { locationHint: relayHint })
					: env.HBBR.get(hbbrId)
				return await hbbrObj.fetch(request)
			}

			if (pathname === '/healthz' && (request.method === 'GET' || request.method === 'HEAD')) {
				if (request.method === 'HEAD') {
					return new Response(null, {
						status: 200,
						headers: HEALTHZ_HEADERS,
					})
				}
				return Response.json({ ok: true, service: 'rustdesk-relay' }, { headers: HEALTHZ_HEADERS })
			}

			if (pathname === '/_setup' && request.method === 'POST') {
				return await handleSetupSubmit(request, url, env)
			}

			if (pathname === '/' && request.method === 'GET') {
				if (!env.RELAY_KEY?.trim()) {
					const configured = await getHbbsStub(env).isConfigured()
					if (!configured) {
						return new Response(renderSetupPage(url.hostname), {
							status: 200,
							headers: SETUP_PAGE_HEADERS,
						})
					}
				}
				return redirectToRepo()
			}

			if (pathname === '/api' || pathname.startsWith('/api/')) {
				// The WebSocket-only worker intentionally does not implement RustDesk Pro APIs.
				return Response.json({ error: 'API endpoint not implemented' }, { status: 404 })
			}

			// Humans hitting the domain or any unmatched path get redirected to the project page.
			return redirectToRepo()
		} catch (error) {
			console.error(JSON.stringify({
				message: 'unhandled worker error',
				error: error instanceof Error ? error.message : String(error),
			}))
			return Response.json({ error: 'Internal server error' }, { status: 500 })
		}
	},
} satisfies ExportedHandler<WorkerEnv>
