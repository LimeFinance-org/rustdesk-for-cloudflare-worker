import { Hbbs as Hbbs_, Hbbr as Hbbr_ } from './hbbs'
import type { WorkerEnv } from './env'
import { readLocationHint, readOptionalLocationHint } from './protocol-utils'
import { isWebSocketUpgrade, upgradeRequiredResponse } from './websocket'

export class Hbbs extends Hbbs_ { }
export class Hbbr extends Hbbr_ { }

const REPO_URL = 'https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker'
const RELAY_PATH_PREFIX = '/ws/relay/'

function redirectToRepo(): Response {
	return Response.redirect(REPO_URL, 302)
}

export default {
	async fetch(request: Request, env: WorkerEnv): Promise<Response> {
		try {
			const { pathname } = new URL(request.url)

			if (pathname === '/ws/id') {
				if (request.method !== 'GET') {
					return redirectToRepo()
				}
				if (!isWebSocketUpgrade(request)) {
					return upgradeRequiredResponse()
				}

				const hbbsId = env.HBBS.idFromName('hbbs')
				const hbbsObj = env.HBBS.get(hbbsId, {
					locationHint: readLocationHint(env.DO_LOCATION_HINT),
				})
				return await hbbsObj.fetch(request)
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
						headers: { 'Content-Type': 'application/json; charset=utf-8' },
					})
				}
				return Response.json({ ok: true, service: 'rustdesk-relay' })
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
