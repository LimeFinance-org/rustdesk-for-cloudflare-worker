import { env } from 'cloudflare:workers'
import { SELF, reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import worker, { Hbbr, Hbbs } from '../src/index'
import * as rendezvous from '../src/hbbs-rendezvous'
import { sha256Sync } from '../src/protocol-utils'
import type { WorkerEnv } from '../src/env'

function wsUpgradeRequest(url: string): Request {
	return new Request(url, {
		headers: {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
		},
	})
}

async function toBytes(data: unknown): Promise<Uint8Array> {
	if (typeof data === 'string') {
		return new TextEncoder().encode(data)
	}
	if (data instanceof Blob) {
		return new Uint8Array(await data.arrayBuffer())
	}
	return new Uint8Array(data as ArrayBuffer)
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
}

function connectSocket(socket: WebSocket) {
	socket.accept()
	const frames: Promise<Uint8Array>[] = []
	const waiters: ((frame: Promise<Uint8Array>) => void)[] = []
	socket.addEventListener('message', (event) => {
		const frame = toBytes(event.data)
		const waiter = waiters.shift()
		if (waiter) {
			waiter(frame)
		} else {
			frames.push(frame)
		}
	})
	const closed = new Promise<number>((resolve) => {
		socket.addEventListener('close', (event) => resolve(event.code))
	})
	return {
		socket,
		closed,
		next(): Promise<Uint8Array> {
			const frame = frames.shift()
			if (frame) {
				return frame
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('timed out waiting for frame')), 2_000)
				waiters.push((value) => {
					clearTimeout(timer)
					value.then(resolve, reject)
				})
			})
		},
	}
}

afterEach(async () => {
	await reset()
})

describe('first-run Web Setup Wizard & SQLite key storage', () => {
	it('exposes CORS headers on /healthz and blocks POST /_setup when RELAY_KEY secret is set', async () => {
		const health = await SELF.fetch('https://rust.example.test/healthz')
		expect(health.status).toBe(200)
		expect(health.headers.get('access-control-allow-origin')).toBe('*')
		expect(await health.json()).toEqual({ ok: true, service: 'rustdesk-relay' })

		const healthHead = await SELF.fetch('https://rust.example.test/healthz', { method: 'HEAD' })
		expect(healthHead.status).toBe(200)
		expect(healthHead.headers.get('access-control-allow-origin')).toBe('*')

		// RELAY_KEY is configured in vitest.config.ts, so GET / redirects and POST /_setup is locked.
		const root = await SELF.fetch('https://rust.example.test/', { redirect: 'manual' })
		expect(root.status).toBe(302)

		const blocked = await SELF.fetch('https://rust.example.test/_setup', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://rust.example.test',
			},
			body: JSON.stringify({ key: 'a-very-strong-custom-relay-key-12345', domain: 'rust.mydomain.org' }),
		})
		expect(blocked.status).toBe(403)
	})

	it('serves the setup page when unconfigured, validates input, saves once, and permanently locks', async () => {
		let storedConfigured = false
		let savedKey = ''
		let savedDomain = ''

		const fakeHbbsStub = {
			async isConfigured() {
				return storedConfigured
			},
			async initializeSetup(rawKey: string, rawDomain: string) {
				if (storedConfigured) {
					return { ok: false as const, error: 'already_configured' as const, message: 'Already configured' }
				}
				if (rawKey.length < 20) {
					return { ok: false as const, error: 'invalid_key' as const, message: 'Too short' }
				}
				storedConfigured = true
				savedKey = rawKey
				savedDomain = rawDomain
				return { ok: true as const, domain: rawDomain }
			},
		}

		const unconfiguredEnv = {
			...env,
			RELAY_KEY: undefined,
			HBBS: {
				idFromName: () => ({ toString: () => 'hbbs' }),
				get: () => fakeHbbsStub,
			},
		} as unknown as WorkerEnv

		// 1. Visiting / renders the Setup Wizard HTML with security headers and workers.dev notice.
		const pageRes = await worker.fetch(new Request('https://demo.myacct.workers.dev/'), unconfiguredEnv)
		expect(pageRes.status).toBe(200)
		expect(pageRes.headers.get('content-type')).toContain('text/html')
		expect(pageRes.headers.get('cache-control')).toBe('no-store')
		expect(pageRes.headers.get('x-frame-options')).toBe('DENY')
		expect(pageRes.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
		const html = await pageRes.text()
		expect(html).toContain('refreshKeyBtn')
		expect(html).toContain('domainInput')
		expect(html).toContain('demo.myacct.workers.dev')
		expect(html).toContain(".replace(/=+$/, '').split('').reverse().join('')")

		// 2. Cross-origin CSRF attempt is rejected.
		const csrfRes = await worker.fetch(new Request('https://demo.myacct.workers.dev/_setup', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://evil.attacker.test',
			},
			body: JSON.stringify({ key: 'valid-key-longer-than-twenty-chars', domain: 'rust.mydomain.org' }),
		}), unconfiguredEnv)
		expect(csrfRes.status).toBe(403)

		// 3. Oversized body and invalid JSON are rejected.
		const hugeRes = await worker.fetch(new Request('https://demo.myacct.workers.dev/_setup', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ key: 'x'.repeat(5000) }),
		}), unconfiguredEnv)
		expect(hugeRes.status).toBe(413)

		const badJson = await worker.fetch(new Request('https://demo.myacct.workers.dev/_setup', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: '{not-json',
		}), unconfiguredEnv)
		expect(badJson.status).toBe(400)

		// 4. Valid first-time setup succeeds and stores key + domain.
		const okRes = await worker.fetch(new Request('https://demo.myacct.workers.dev/_setup', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://demo.myacct.workers.dev',
			},
			body: JSON.stringify({ key: 'my-super-secret-relay-key-2026', domain: 'rust.mydomain.org' }),
		}), unconfiguredEnv)
		expect(okRes.status).toBe(200)
		expect(await okRes.json()).toEqual({ ok: true, domain: 'rust.mydomain.org' })
		expect(savedKey).toBe('my-super-secret-relay-key-2026')
		expect(savedDomain).toBe('rust.mydomain.org')

		// 5. Subsequent GET / redirects to GitHub and POST /_setup is permanently locked (403).
		const afterRoot = await worker.fetch(new Request('https://demo.myacct.workers.dev/'), unconfiguredEnv)
		expect(afterRoot.status).toBe(302)
		expect(afterRoot.headers.get('location')).toBe('https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker')

		const replaySetup = await worker.fetch(new Request('https://demo.myacct.workers.dev/_setup', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Origin: 'https://demo.myacct.workers.dev',
			},
			body: JSON.stringify({ key: 'attacker-trying-to-overwrite-key', domain: 'evil.test' }),
		}), unconfiguredEnv)
		expect(replaySetup.status).toBe(403)
	})

	it('persists setup key and custom domain in Hbbs SQLite, survives restart, and authenticates both Hbbs and Hbbr', async () => {
		const hbbsStub = env.HBBS.get(env.HBBS.idFromName('hbbs-websetup-test'))
		const customKey = 'web-setup-generated-key-0123456789'
		const expectedHash = sha256Sync(customKey)

		// Exercise real Hbbs SQLite storage with env.RELAY_KEY & HBBS_RELAY_URL unset.
		await runInDurableObject(hbbsStub, async (_instance, ctx) => {
			const bareEnv = { ...env, RELAY_KEY: undefined, HBBS_RELAY_URL: undefined } as unknown as WorkerEnv
			const hbbs1 = new Hbbs(ctx, bareEnv)
			expect(hbbs1.isConfigured()).toBe(false)
			expect(hbbs1.getRelayKeyHash()).toBeNull()

			// Invalid inputs are rejected before writing storage.
			expect(await hbbs1.initializeSetup('short', '')).toMatchObject({ ok: false, error: 'invalid_key' })
			expect(await hbbs1.initializeSetup(customKey, '1.2.3.4')).toMatchObject({ ok: false, error: 'invalid_domain' })
			expect(await hbbs1.initializeSetup(customKey, 'rust.example.com')).toMatchObject({ ok: false, error: 'invalid_domain' })

			// First valid save succeeds and locks immediately.
			expect(await hbbs1.initializeSetup(customKey, 'Rust.MyDomain.org')).toEqual({
				ok: true,
				domain: 'rust.mydomain.org',
			})
			expect(hbbs1.isConfigured()).toBe(true)
			expect(hbbs1.getRelayKeyHash()).toEqual(expectedHash)

			// Second save is rejected (permanently locked).
			expect(await hbbs1.initializeSetup('another-valid-key-0123456789', '')).toMatchObject({
				ok: false,
				error: 'already_configured',
			})

			// Re-constructing Hbbs from cold SQLite storage restores key + custom domain.
			const hbbs2 = new Hbbs(ctx, bareEnv)
			await ctx.blockConcurrencyWhile(async () => undefined)
			expect(hbbs2.isConfigured()).toBe(true)
			expect(hbbs2.getRelayKeyHash()).toEqual(expectedHash)

			// Register a peer and verify PunchHoleRequest authenticates with customKey and offers wss://rust.mydomain.org!
			const regRes = await hbbs2.fetch(wsUpgradeRequest('https://demo.workers.dev/ws/id'))
			expect(regRes.status).toBe(101)
			const target = connectSocket(regRes.webSocket as WebSocket)
			const targetServer = ctx.getWebSockets()[0]
			await hbbs2.webSocketMessage(
				targetServer,
				toArrayBuffer(rendezvous.RendezvousMessage.toBinary({
					union: {
						oneofKind: 'registerPk',
						registerPk: rendezvous.RegisterPk.create({
							id: 'peer-1',
							uuid: new TextEncoder().encode('peer-1-uuid'),
							pk: new Uint8Array(32).fill(5),
						}),
					},
				})),
			)
			const regReply = rendezvous.RendezvousMessage.fromBinary(await target.next()).union
			expect(regReply.oneofKind).toBe('registerPkResponse')

			const ctrlRes = await hbbs2.fetch(wsUpgradeRequest('https://demo.workers.dev/ws/id'))
			expect(ctrlRes.status).toBe(101)
			const controller = connectSocket(ctrlRes.webSocket as WebSocket)
			const ctrlServer = ctx.getWebSockets().find((ws) => ws !== targetServer)!

			// Wrong key is rejected.
			await hbbs2.webSocketMessage(
				ctrlServer,
				toArrayBuffer(rendezvous.RendezvousMessage.toBinary({
					union: {
						oneofKind: 'punchHoleRequest',
						punchHoleRequest: rendezvous.PunchHoleRequest.create({
							id: 'peer-1',
							licenceKey: 'wrong-key-value-1234567890',
						}),
					},
				})),
			)
			expect(rendezvous.RendezvousMessage.fromBinary(await controller.next()).union).toMatchObject({
				oneofKind: 'punchHoleResponse',
				punchHoleResponse: { failure: rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH },
			})

			// Web-setup key succeeds and allocates relay URL on the saved custom domain.
			await hbbs2.webSocketMessage(
				ctrlServer,
				toArrayBuffer(rendezvous.RendezvousMessage.toBinary({
					union: {
						oneofKind: 'punchHoleRequest',
						punchHoleRequest: rendezvous.PunchHoleRequest.create({
							id: 'peer-1',
							licenceKey: customKey,
						}),
					},
				})),
			)
			const punchMsg = rendezvous.RendezvousMessage.fromBinary(await target.next()).union
			expect(punchMsg.oneofKind).toBe('punchHole')
			if (punchMsg.oneofKind === 'punchHole') {
				expect(punchMsg.punchHole.relayServer).toMatch(/^wss:\/\/rust\.mydomain\.org\/ws\/relay\/[a-f0-9]{64}$/)
			}
		})

		// Exercise real Hbbr DO authenticating via Hbbs.getRelayKeyHash() with env.RELAY_KEY unset (including across wakeup).
		const hbbrStub = env.HBBR.get(env.HBBR.newUniqueId())
		await runInDurableObject(hbbrStub, async (_instance, ctx) => {
			let rpcCalls = 0
			const bareHbbrEnv = {
				...env,
				RELAY_KEY: undefined,
				HBBS: {
					idFromName: () => ({ toString: () => 'hbbs' }),
					get: () => ({
						async getRelayKeyHash() {
							rpcCalls += 1
							return expectedHash
						},
					}),
				},
			} as unknown as WorkerEnv

			const hbbr1 = new Hbbr(ctx, bareHbbrEnv)
			const r1 = await hbbr1.fetch(wsUpgradeRequest('https://rust.mydomain.org/ws/relay/sess'))
			expect(r1.status).toBe(101)
			expect(rpcCalls).toBe(1)
			const peerA = connectSocket(r1.webSocket as WebSocket)
			const serverA = ctx.getWebSockets()[0]

			// Simulate hibernation wakeup BEFORE Peer A sends RequestRelay: keyHash must restore from attachment!
			const hbbr2 = new Hbbr(ctx, bareHbbrEnv)
			const r2 = await hbbr2.fetch(wsUpgradeRequest('https://rust.mydomain.org/ws/relay/sess'))
			expect(r2.status).toBe(101)
			// Key hash was restored from attachment, so second fetch needs 0 RPCs to HBBS.
			expect(rpcCalls).toBe(1)
			const peerB = connectSocket(r2.webSocket as WebSocket)
			const serverB = ctx.getWebSockets().find((ws) => ws !== serverA)!

			const reqFrame = (key: string) =>
				toArrayBuffer(rendezvous.RendezvousMessage.toBinary({
					union: {
						oneofKind: 'requestRelay',
						requestRelay: rendezvous.RequestRelay.create({ uuid: 'sess-websetup', licenceKey: key }),
					},
				}))

			hbbr2.webSocketMessage(serverA, reqFrame(customKey))
			hbbr2.webSocketMessage(serverB, reqFrame(customKey))
			hbbr2.webSocketMessage(serverA, new Uint8Array([11, 22, 33]).buffer)
			expect([...await peerB.next()]).toEqual([11, 22, 33])
		})
	})
})
