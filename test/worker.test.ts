import { env } from 'cloudflare:workers'
import { SELF, reset } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import * as rendezvous from '../src/hbbs-rendezvous'

function wsHeaders(): HeadersInit {
	return {
		Connection: 'Upgrade',
		Upgrade: 'websocket',
		'Sec-WebSocket-Version': '13',
		'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
	}
}

afterEach(async () => {
	await reset()
})

describe('worker entrypoint routes', () => {
	it('redirects root and unknown paths to the GitHub repository', async () => {
		for (const url of ['https://rust.example.test/', 'https://rust.example.test/nope']) {
			const res = await SELF.fetch(url, { redirect: 'manual' })
			expect(res.status).toBe(302)
			expect(res.headers.get('location')).toBe('https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker')
		}
	})

	it('serves healthz and returns 404 JSON for unsupported RustDesk Pro APIs', async () => {
		const health = await SELF.fetch('https://rust.example.test/healthz')
		expect(health.status).toBe(200)
		expect(await health.json()).toEqual({ ok: true, service: 'rustdesk-relay' })

		const healthHead = await SELF.fetch('https://rust.example.test/healthz', { method: 'HEAD' })
		expect(healthHead.status).toBe(200)
		expect(await healthHead.text()).toBe('')

		const api = await SELF.fetch('https://rust.example.test/api/login', { method: 'POST' })
		expect(api.status).toBe(404)
		expect(await api.json()).toEqual({ error: 'API endpoint not implemented' })
	})

	it('requires WebSocket upgrades and returns 400 for missing or invalid relay sessions', async () => {
		expect((await SELF.fetch('https://rust.example.test/ws/id')).status).toBe(426)
		expect((await SELF.fetch('https://rust.example.test/ws/relay')).status).toBe(426)

		const missingSession = await SELF.fetch('https://rust.example.test/ws/relay', { headers: wsHeaders() })
		expect(missingSession.status).toBe(400)

		const trailingSlash = await SELF.fetch('https://rust.example.test/ws/relay/', { headers: wsHeaders() })
		expect(trailingSlash.status).toBe(400)

		const invalidSession = await SELF.fetch('https://rust.example.test/ws/relay/not-a-valid-do-id', {
			headers: wsHeaders(),
		})
		expect(invalidSession.status).toBe(400)

		const tooLong = await SELF.fetch(`https://rust.example.test/ws/relay/${'a'.repeat(257)}`, {
			headers: wsHeaders(),
		})
		expect(tooLong.status).toBe(400)
	})

	it('upgrades /ws/id and /ws/relay/:session end-to-end', async () => {
		const idRes = await SELF.fetch('https://rust.example.test/ws/id', { headers: wsHeaders() })
		expect(idRes.status).toBe(101)
		const idSocket = idRes.webSocket as WebSocket
		idSocket.accept()
		const rawReplyPromise = new Promise<unknown>((resolve) => {
			idSocket.addEventListener('message', (event) => resolve(event.data), { once: true })
		})
		idSocket.send(rendezvous.RendezvousMessage.toBinary({
			union: {
				oneofKind: 'onlineRequest',
				onlineRequest: rendezvous.OnlineRequest.create({ id: 'viewer', peers: ['missing'] }),
			},
		}))
		const rawReply = await rawReplyPromise
		const reply = rendezvous.RendezvousMessage.fromBinary(
			new Uint8Array(rawReply instanceof Blob ? await rawReply.arrayBuffer() : rawReply as ArrayBuffer),
		)
		expect(reply.union.oneofKind).toBe('onlineResponse')
		idSocket.close(1000, 'done')

		const sessionId = env.HBBR.newUniqueId().toString()
		const r1 = await SELF.fetch(`https://rust.example.test/ws/relay/${sessionId}`, { headers: wsHeaders() })
		const r2 = await SELF.fetch(`https://rust.example.test/ws/relay/${sessionId}`, { headers: wsHeaders() })
		const r3 = await SELF.fetch(`https://rust.example.test/ws/relay/${sessionId}`, { headers: wsHeaders() })
		expect(r1.status).toBe(101)
		expect(r2.status).toBe(101)
		expect(r3.status).toBe(503)
		;(r1.webSocket as WebSocket).accept()
		;(r2.webSocket as WebSocket).accept()
		;(r1.webSocket as WebSocket).close(1000, 'done')
		;(r2.webSocket as WebSocket).close(1000, 'done')
	})
})
