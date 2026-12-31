import { env } from 'cloudflare:workers'
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import * as rendezvous from '../src/hbbs-rendezvous'
import { IdPk } from '../src/hbbs-message'
import { bytesToBase64 } from '../src/protocol-utils'

const RELAY_KEY = 'test-relay-key'

interface Client {
	socket: WebSocket
	/** Resolves with the next frame (an empty Uint8Array for heartbeats). */
	next(): Promise<Uint8Array>
	closed: Promise<number>
}

function upgradeRequest(): Request {
	return new Request('https://relay.example.test/ws/id', {
		headers: {
			Connection: 'Upgrade',
			Upgrade: 'websocket',
			'Sec-WebSocket-Version': '13',
			'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
		},
	})
}

function hbbsStub(): DurableObjectStub {
	return env.HBBS.get(env.HBBS.idFromName('hbbs-test'))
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

async function connect(stub: DurableObjectStub): Promise<Client> {
	const response = await stub.fetch(upgradeRequest())
	expect(response.status).toBe(101)
	const socket = response.webSocket as WebSocket
	socket.accept()

	// Queue raw frames in arrival order; the test runtime delivers binary
	// frames as Blobs, so they are converted when read.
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
		next() {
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

function send(client: Client, union: rendezvous.RendezvousMessage['union']): void {
	client.socket.send(rendezvous.RendezvousMessage.toBinary({ union }))
}

async function receive(client: Client): Promise<rendezvous.RendezvousMessage['union']> {
	return rendezvous.RendezvousMessage.fromBinary(await client.next()).union
}

async function register(stub: DurableObjectStub, id: string): Promise<Client> {
	const client = await connect(stub)
	send(client, {
		oneofKind: 'registerPk',
		registerPk: rendezvous.RegisterPk.create({
			id,
			uuid: new TextEncoder().encode(`${id}-uuid`),
			pk: new Uint8Array(32).fill(7),
		}),
	})
	const reply = await receive(client)
	expect(reply.oneofKind).toBe('registerPkResponse')
	if (reply.oneofKind === 'registerPkResponse') {
		expect(reply.registerPkResponse.result).toBe(rendezvous.RegisterPkResponse_Result.OK)
		expect(reply.registerPkResponse.keepAlive).toBeGreaterThan(0)
	}
	return client
}

afterEach(async () => {
	await reset()
})

describe('hbbs rendezvous', () => {
	it('answers online queries sent on a separate, unregistered connection', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')

		const query = await connect(stub)
		send(query, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({
				id: 'viewer-b',
				peers: ['device-a', 'device-missing'],
			}),
		})
		const reply = await receive(query)
		expect(reply.oneofKind).toBe('onlineResponse')
		if (reply.oneofKind === 'onlineResponse') {
			expect([...reply.onlineResponse.states]).toEqual([0x80])
		}
	})

	async function offer(target: Client, controller: Client) {
		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-a', licenceKey: RELAY_KEY }),
		})
		const msg = await receive(target)
		if (msg.oneofKind !== 'punchHole') {
			throw Error('expected a punch offer')
		}
		const { forceRelay, relayServer, socketAddr } = msg.punchHole
		expect(forceRelay).toBe(true)
		expect(relayServer).toMatch(/^wss:\/\/relay[.]example[.]test\/ws\/relay\/[a-f0-9]{64}$/)
		expect(socketAddr.length).toBe(18)
		return rendezvous.RelayResponse.create({
			uuid: crypto.randomUUID(),
			version: '1.5.5',
			relayServer,
			socketAddr,
			union: { oneofKind: 'id', id: 'device-a' },
		})
	}

	it('restores a pre-upgrade binary registration when the object wakes up', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		await runInDurableObject(stub, (_instance, state) => {
			const [socket] = state.getWebSockets()
			socket.serializeAttachment({
				id: 'device-a', uuid: 'device-a-uuid', ip: '', pk: new Uint8Array(32).fill(7),
			})
		})
		await evictDurableObject(stub)
		send(target, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'device-a' }),
		})
		expect(await receive(target)).toMatchObject({ registerPeerResponse: { requestPk: false } })
		const restored = await runInDurableObject(stub, (_instance, state) =>
			state.getWebSockets()[0].deserializeAttachment().pk)
		expect(restored).toBe(btoa(String.fromCharCode(...new Uint8Array(32).fill(7))))
		const controller = await connect(stub)
		const reply = await offer(target, controller)
		reply.version = '1.4.3'
		await evictDurableObject(stub)
		send(await connect(stub), { oneofKind: 'relayResponse', relayResponse: reply })
		expect(await receive(controller)).toMatchObject({
			relayResponse: { uuid: reply.uuid, version: '1.4.3', relayServer: reply.relayServer },
		})
	})

	it('requests registration again for a malformed key', async () => {
		const target = await connect(hbbsStub())
		send(target, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({ id: 'device-a', pk: new Uint8Array(31) }),
		})
		expect((await receive(target)).oneofKind).toBe('registerPkResponse')
		send(target, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'device-a' }),
		})
		expect(await receive(target)).toMatchObject({ registerPeerResponse: { requestPk: true } })
	})

	it('matches out-of-order replies on fresh sockets with the default relay credential', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const a = await connect(stub)
		const b = await connect(stub)
		const first = await offer(target, a)
		const second = await offer(target, b)
		expect(first.relayServer).not.toBe(second.relayServer)
		for (const [controller, reply] of [[b, second], [a, first]] as const) {
			send(await connect(stub), { oneofKind: 'relayResponse', relayResponse: reply })
			const msg = await receive(controller)
			expect(msg).toMatchObject({
				oneofKind: 'relayResponse',
				relayResponse: {
					uuid: reply.uuid,
					relayServer: reply.relayServer,
					version: reply.version,
					union: { oneofKind: undefined },
				},
			})
		}
	})

	it('ignores a superseded offer, wrong target, invalid UUID and replayed reply', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)
		const old = await offer(target, controller)
		const reply = await offer(target, controller)
		const responder = await connect(stub)
		const respond = (relayResponse: rendezvous.RelayResponse) =>
			send(responder, { oneofKind: 'relayResponse', relayResponse })
		respond(old)
		respond({ ...reply, union: { oneofKind: 'id', id: 'other' }, uuid: 'wrong-target' })
		respond({ ...reply, uuid: 'invalid uuid' })
		respond(reply)
		expect(await receive(controller)).toMatchObject({ relayResponse: { uuid: reply.uuid } })
		respond(reply)
		// A response on the same socket is a barrier for the replay above.
		send(responder, { oneofKind: 'onlineRequest', onlineRequest: rendezvous.OnlineRequest.create() })
		expect((await receive(responder)).oneofKind).toBe('onlineResponse')
		send(controller, { oneofKind: 'onlineRequest', onlineRequest: rendezvous.OnlineRequest.create() })
		expect((await receive(controller)).oneofKind).toBe('onlineResponse')
	})

	it('refuses a peer-supplied relay host', async () => {
		const stub = hbbsStub()
		const controller = await connect(stub)
		const reply = await offer(await register(stub, 'device-a'), controller)
		send(await connect(stub), {
			oneofKind: 'relayResponse',
			relayResponse: { ...reply, relayServer: 'wss://other.test/ws/relay' },
		})
		expect((await receive(controller)).oneofKind).toBe('punchHoleResponse')
	})

	it('rejects an invalid relay key before offering a session', async () => {
		const stub = hbbsStub()
		const controller = await connect(stub)
		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-a', licenceKey: 'wrong' }),
		})
		expect(await receive(controller)).toMatchObject({
			oneofKind: 'punchHoleResponse',
			punchHoleResponse: { failure: rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH },
		})
	})

	it('keeps the connection open for heartbeats and unsupported messages', async () => {
		const stub = hbbsStub()
		const client = await register(stub, 'device-a')

		client.socket.send(new ArrayBuffer(0))
		send(client, {
			oneofKind: 'testNatRequest',
			testNatRequest: rendezvous.TestNatRequest.create({ serial: 1 }),
		})
		send(client, {
			oneofKind: 'hc',
			hc: rendezvous.HealthCheck.create({ token: 'x' }),
		})
		send(client, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'device-a', serial: 1 }),
		})

		const reply = await receive(client)
		expect(reply.oneofKind).toBe('registerPeerResponse')
		if (reply.oneofKind === 'registerPeerResponse') {
			expect(reply.registerPeerResponse.requestPk).toBe(false)
		}
		expect(client.socket.readyState).toBe(WebSocket.OPEN)
	})

	it('asks unregistered peers for their public key', async () => {
		const client = await connect(hbbsStub())
		send(client, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'device-a', serial: 1 }),
		})
		const reply = await receive(client)
		expect(reply.oneofKind).toBe('registerPeerResponse')
		if (reply.oneofKind === 'registerPeerResponse') {
			expect(reply.registerPeerResponse.requestPk).toBe(true)
		}
	})

	it('sends heartbeats to registered clients from the alarm', async () => {
		const stub = hbbsStub()
		const client = await register(stub, 'device-a')

		// runDurableObjectAlarm fires immediately, so mark the heartbeat as due
		// the way it is when the scheduled alarm time is reached.
		await runInDurableObject(stub, (instance) => {
			(instance as unknown as { nextHeartbeatAt: number }).nextHeartbeatAt = 0
		})
		expect(await runDurableObjectAlarm(stub)).toBe(true)
		const frame = await client.next()
		expect(frame.byteLength).toBe(0)

		// The heartbeat alarm stays scheduled while sessions are online.
		expect(await runDurableObjectAlarm(stub)).toBe(true)
	})

	it('blocks empty-UUID session hijacking of an online device', async () => {
		const stub = hbbsStub()
		const owner = await register(stub, 'device-a')

		const attacker = await connect(stub)
		send(attacker, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'device-a',
				uuid: new Uint8Array(0),
				pk: new Uint8Array(32).fill(9),
			}),
		})
		expect(await receive(attacker)).toMatchObject({
			oneofKind: 'registerPkResponse',
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.UUID_MISMATCH },
		})
		expect(await attacker.closed).toBe(4004)
		expect(owner.socket.readyState).toBe(WebSocket.OPEN)
	})

	it('preserves raw binary non-UTF-8 UUIDs losslessly and migrates legacy replacement UUIDs', async () => {
		const stub = hbbsStub()
		const uuidA = new Uint8Array(32).fill(0xff)
		uuidA[31] = 0x01
		const uuidB = new Uint8Array(32).fill(0xff)
		uuidB[31] = 0x02

		const mobileA = await connect(stub)
		send(mobileA, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'mobile-a',
				uuid: uuidA,
				pk: new Uint8Array(32).fill(3),
			}),
		})
		expect(await receive(mobileA)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})

		// Different raw binary UUID that would collide under lossy UTF-8 decoding must be rejected.
		const mobileB = await connect(stub)
		send(mobileB, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'mobile-a',
				uuid: uuidB,
				pk: new Uint8Array(32).fill(4),
			}),
		})
		expect(await receive(mobileB)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.UUID_MISMATCH },
		})
		expect(await mobileB.closed).toBe(4004)

		// Same raw binary UUID reconnects cleanly and replaces the older socket.
		const reconnect = await connect(stub)
		send(reconnect, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'mobile-a',
				uuid: uuidA,
				pk: new Uint8Array(32).fill(3),
			}),
		})
		expect(await receive(reconnect)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})
		expect(await mobileA.closed).toBe(4009)

		// Simulate a legacy hibernated attachment containing U+FFFD replacement chars.
		await runInDurableObject(stub, (_instance, state) => {
			const [socket] = state.getWebSockets()
			const att = socket.deserializeAttachment()
			socket.serializeAttachment({ ...att, uuid: new TextDecoder().decode(uuidA) })
		})
		await evictDurableObject(stub)

		const upgraded = await connect(stub)
		send(upgraded, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'mobile-a',
				uuid: uuidA,
				pk: new Uint8Array(32).fill(3),
			}),
		})
		expect(await receive(upgraded)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})
		expect(await reconnect.closed).toBe(4009)
	})

	it('forwards target relay refusals with empty uuid and preserves feedback', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)
		const reply = await offer(target, controller)

		send(await connect(stub), {
			oneofKind: 'relayResponse',
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: reply.socketAddr,
				uuid: '',
				relayServer: '',
				refuseReason: 'Incoming connections disabled',
				version: '1.5.5',
				feedback: 7,
				union: { oneofKind: 'id', id: 'device-a' },
			}),
		})

		expect(await receive(controller)).toMatchObject({
			oneofKind: 'relayResponse',
			relayResponse: {
				refuseReason: 'Incoming connections disabled',
				feedback: 7,
				uuid: '',
				relayServer: '',
				version: '1.5.5',
			},
		})
	})

	it('removes dead sessions on webSocketError so the peer goes offline and can re-register', async () => {
		const stub = hbbsStub()
		const original = await register(stub, 'device-a')

		await runInDurableObject(stub, async (instance, state) => {
			const [ws] = state.getWebSockets()
			await (instance as unknown as { webSocketError(ws: WebSocket, err: unknown): Promise<void> })
				.webSocketError(ws, new Error('simulated reset'))
		})
		expect(await original.closed).toBe(1011)

		const query = await connect(stub)
		send(query, {
			oneofKind: 'onlineRequest',
			onlineRequest: rendezvous.OnlineRequest.create({ id: 'viewer', peers: ['device-a'] }),
		})
		const online = await receive(query)
		expect(online.oneofKind).toBe('onlineResponse')
		if (online.oneofKind === 'onlineResponse') {
			expect([...online.onlineResponse.states]).toEqual([0x00])
		}

		// A fresh installation with a new UUID can now claim the freed ID cleanly.
		const replacementClient = await connect(stub)
		send(replacementClient, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'device-a',
				uuid: new TextEncoder().encode('fresh-install-uuid'),
				pk: new Uint8Array(32).fill(5),
			}),
		})
		expect(await receive(replacementClient)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})
	})

	it('closes the older orphaned socket when deduplicating sessions on wakeup', async () => {
		const stub = hbbsStub()
		const s1 = await register(stub, 'temp-1')
		const s2 = await register(stub, 'temp-2')
		await runInDurableObject(stub, (_instance, state) => {
			const sockets = state.getWebSockets()
			const ws1 = sockets.find((ws) => ws.deserializeAttachment()?.id === 'temp-1')
			const ws2 = sockets.find((ws) => ws.deserializeAttachment()?.id === 'temp-2')
			expect(ws1).toBeDefined()
			expect(ws2).toBeDefined()
			const pk = bytesToBase64(new Uint8Array(32).fill(1))
			ws1!.serializeAttachment({
				kind: 'session', ip: '', id: 'dup-1', uuid: 'u1', pk, registeredAt: 100,
			})
			ws2!.serializeAttachment({
				kind: 'session', ip: '', id: 'dup-1', uuid: 'u1', pk, registeredAt: 200,
			})
		})
		await evictDurableObject(stub)
		send(s2, {
			oneofKind: 'registerPeer',
			registerPeer: rendezvous.RegisterPeer.create({ id: 'dup-1' }),
		})
		expect(await receive(s2)).toMatchObject({ registerPeerResponse: { requestPk: false } })
		expect(await s1.closed).toBe(4009)
	})

	it('generates a non-zero synthetic port and signs peer identities when KEY_PRIV is set (ignoring blank KEY_PRIV)', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)

		// Blank KEY_PRIV should behave identically to unset KEY_PRIV.
		await runInDurableObject(stub, (instance) => {
			Object.defineProperty(instance, 'env', {
				value: { ...(instance as unknown as { env: Record<string, unknown> }).env, KEY_PRIV: '   ' },
				configurable: true,
			})
		})
		const unsignedReply = await offer(target, controller)
		expect(((unsignedReply.socketAddr[16] << 8) | unsignedReply.socketAddr[17])).toBeGreaterThanOrEqual(1024)
		send(await connect(stub), { oneofKind: 'relayResponse', relayResponse: unsignedReply })
		expect(await receive(controller)).toMatchObject({
			oneofKind: 'relayResponse',
			relayResponse: { union: { oneofKind: undefined } },
		})

		// Valid Ed25519 KEY_PRIV signs target identity and survives hibernation until RelayResponse arrives.
		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer))
		const serverDer = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey) as ArrayBuffer))

		await runInDurableObject(stub, (instance) => {
			Object.defineProperty(instance, 'env', {
				value: {
					...(instance as unknown as { env: Record<string, unknown> }).env,
					RELAY_KEY: serverPk,
					KEY_PRIV: serverDer,
				},
				configurable: true,
			})
		})

		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-a', licenceKey: serverPk }),
		})
		const punch = await receive(target)
		expect(punch.oneofKind).toBe('punchHole')
		if (punch.oneofKind !== 'punchHole') {
			return
		}
		const signedReply = rendezvous.RelayResponse.create({
			uuid: crypto.randomUUID(),
			version: '1.5.5',
			relayServer: punch.punchHole.relayServer,
			socketAddr: punch.punchHole.socketAddr,
			union: { oneofKind: 'id', id: 'device-a' },
		})

		await evictDurableObject(stub)
		send(await connect(stub), { oneofKind: 'relayResponse', relayResponse: signedReply })
		const confirmed = await receive(controller)
		expect(confirmed.oneofKind).toBe('relayResponse')
		if (confirmed.oneofKind === 'relayResponse') {
			expect(confirmed.relayResponse.union.oneofKind).toBe('pk')
			if (confirmed.relayResponse.union.oneofKind === 'pk') {
				const raw = confirmed.relayResponse.union.pk
				const sig = raw.slice(0, 64)
				const body = raw.slice(64)
				expect(await crypto.subtle.verify('Ed25519', keys.publicKey, sig, body)).toBe(true)
				expect(IdPk.fromBinary(body)).toMatchObject({ id: 'device-a', pk: new Uint8Array(32).fill(7) })
			}
		}
	})

	it('rejects oversized RegisterPk.uuid without throwing on attachment limits or leaking zombie sockets', async () => {
		const stub = hbbsStub()
		const client = await connect(stub)
		send(client, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'device-huge',
				uuid: new Uint8Array(20_000).fill(0x41),
				pk: new Uint8Array(32).fill(7),
			}),
		})
		expect(await receive(client)).toMatchObject({
			oneofKind: 'registerPkResponse',
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.INVALID_ID_FORMAT },
		})
		expect(await client.closed).toBe(4004)

		const state = await runInDurableObject(stub, async (instance, ctx) => ({
			openSockets: ctx.getWebSockets().filter((s) => s.readyState < 2).length,
			pendingSize: (instance as unknown as { pendingSockets: Map<WebSocket, number> }).pendingSockets.size,
			sessionsSize: (instance as unknown as { sessions: Map<string, unknown> }).sessions.size,
			alarm: await ctx.storage.getAlarm(),
		}))
		expect(state).toEqual({ openSockets: 0, pendingSize: 0, sessionsSize: 0, alarm: null })
	})

	it('serializes concurrent reconcileAlarm calls so closing all sessions never resurrects an alarm', async () => {
		const stub = hbbsStub()
		await register(stub, 'device-a')
		await runInDurableObject(stub, async (_instance, ctx) => {
			await ctx.storage.setAlarm(Date.now() + 60_000)
		})
		await evictDurableObject(stub)

		const afterRace = await runInDurableObject(stub, async (instance, ctx) => {
			const hbbs = instance as unknown as {
				sessions: Map<string, { socket: WebSocket }>
				reconcileAlarm(): Promise<void>
				scheduledAlarmAt: number | null | undefined
			}
			const p1 = hbbs.reconcileAlarm()
			for (const ws of ctx.getWebSockets()) {
				ws.close(1000, 'bye')
			}
			hbbs.sessions.clear()
			const p2 = hbbs.reconcileAlarm()
			await Promise.all([p1, p2])
			return {
				alarm: await ctx.storage.getAlarm(),
				scheduledAlarmAt: hbbs.scheduledAlarmAt,
				openSockets: ctx.getWebSockets().filter((s) => s.readyState < 2).length,
			}
		})
		expect(afterRace).toEqual({ alarm: null, scheduledAlarmAt: null, openSockets: 0 })
	})

	it('returns OFFLINE immediately when a target socket fails during KEY_PRIV key refresh', async () => {
		const stub = hbbsStub()
		const target = await connect(stub)
		send(target, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'device-nokey',
				uuid: new TextEncoder().encode('nokey-uuid'),
				pk: new Uint8Array(0),
			}),
		})
		expect(await receive(target)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})

		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer))
		const serverDer = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey) as ArrayBuffer))

		await runInDurableObject(stub, (instance) => {
			const hbbs = instance as unknown as {
				env: Record<string, unknown>
				sessions: Map<string, { socket: WebSocket }>
			}
			Object.defineProperty(instance, 'env', {
				value: { ...hbbs.env, RELAY_KEY: serverPk, KEY_PRIV: serverDer },
				configurable: true,
			})
			const sess = hbbs.sessions.get('device-nokey')
			if (sess) {
				Object.defineProperty(sess.socket, 'send', {
					value: () => { throw new Error('broken pipe') },
					configurable: true,
				})
			}
		})

		const controller = await connect(stub)
		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-nokey', licenceKey: serverPk }),
		})
		expect(await receive(controller)).toMatchObject({
			oneofKind: 'punchHoleResponse',
			punchHoleResponse: { failure: rendezvous.PunchHoleResponse_Failure.OFFLINE },
		})
	})

	it('invalidates cached peer identity signatures when KEY_PRIV or RELAY_KEY rotates', async () => {
		const stub = hbbsStub()
		const target = await register(stub, 'device-a')
		const controller = await connect(stub)

		const keys1 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys1.publicKey) as ArrayBuffer))
		const der1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys1.privateKey) as ArrayBuffer))

		const keys2 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys2.publicKey) as ArrayBuffer))
		const der2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys2.privateKey) as ArrayBuffer))

		const setKeys = async (relayKey: string, keyPriv: string) => {
			await runInDurableObject(stub, (instance) => {
				Object.defineProperty(instance, 'env', {
					value: {
						...(instance as unknown as { env: Record<string, unknown> }).env,
						RELAY_KEY: relayKey,
						KEY_PRIV: keyPriv,
					},
					configurable: true,
				})
			})
		}

		const requestSignedOffer = async (licenceKey: string): Promise<Uint8Array> => {
			send(controller, {
				oneofKind: 'punchHoleRequest',
				punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-a', licenceKey }),
			})
			const punch = await receive(target)
			expect(punch.oneofKind).toBe('punchHole')
			if (punch.oneofKind !== 'punchHole') {
				throw new Error('expected punchHole')
			}
			send(await connect(stub), {
				oneofKind: 'relayResponse',
				relayResponse: rendezvous.RelayResponse.create({
					uuid: crypto.randomUUID(),
					version: '1.5.5',
					relayServer: punch.punchHole.relayServer,
					socketAddr: punch.punchHole.socketAddr,
					union: { oneofKind: 'id', id: 'device-a' },
				}),
			})
			const confirmed = await receive(controller)
			expect(confirmed.oneofKind).toBe('relayResponse')
			if (confirmed.oneofKind !== 'relayResponse' || confirmed.relayResponse.union.oneofKind !== 'pk') {
				throw new Error('expected signed relayResponse')
			}
			return confirmed.relayResponse.union.pk
		}

		await setKeys(pk1, der1)
		const signed1 = await requestSignedOffer(pk1)
		expect(await crypto.subtle.verify('Ed25519', keys1.publicKey, signed1.slice(0, 64), signed1.slice(64))).toBe(true)
		// Second offer with the same keypair hits the synchronous signature cache.
		const signed1Cached = await requestSignedOffer(pk1)
		expect(signed1Cached).toEqual(signed1)

		await setKeys(pk2, der2)
		const signed2 = await requestSignedOffer(pk2)
		expect(await crypto.subtle.verify('Ed25519', keys2.publicKey, signed2.slice(0, 64), signed2.slice(64))).toBe(true)
		expect(await crypto.subtle.verify('Ed25519', keys1.publicKey, signed2.slice(0, 64), signed2.slice(64))).toBe(false)

		await setKeys(pk2, der1)
		send(controller, {
			oneofKind: 'punchHoleRequest',
			punchHoleRequest: rendezvous.PunchHoleRequest.create({ id: 'device-a', licenceKey: pk2 }),
		})
		expect(await receive(controller)).toMatchObject({
			oneofKind: 'punchHoleResponse',
			punchHoleResponse: { failure: rendezvous.PunchHoleResponse_Failure.OFFLINE },
		})
	})

	it('does not drop a reconcileAlarm call triggered in the microtask window right as a loop completes', async () => {
		const stub = hbbsStub()
		const client = await register(stub, 'device-a')

		const result = await runInDurableObject(stub, async (instance, ctx) => {
			const hbbs = instance as unknown as {
				sessions: Map<string, { socket: WebSocket }>
				scheduledAlarmAt: number | null | undefined
				reconcileAlarm(): Promise<void>
			}
			hbbs.scheduledAlarmAt = undefined
			const origSetAlarm = ctx.storage.setAlarm.bind(ctx.storage)
			let triggered = false
			let secondPromise: Promise<void> | undefined
			Object.defineProperty(ctx.storage, 'setAlarm', {
				value: (...args: Parameters<typeof origSetAlarm>) => {
					const p = origSetAlarm(...args)
					if (!triggered) {
						triggered = true
						return p.then(() => {
							// Wait one extra microtask so runReconcileAlarmLoop() has just
							// exited its while loop and queued any outer .finally() callback.
							queueMicrotask(() => {
								queueMicrotask(() => {
									hbbs.sessions.clear()
									secondPromise = hbbs.reconcileAlarm()
								})
							})
						})
					}
					return p
				},
				configurable: true,
			})

			await hbbs.reconcileAlarm()
			await new Promise((r) => setTimeout(r, 20))
			await secondPromise
			return {
				alarm: await ctx.storage.getAlarm(),
				scheduledAlarmAt: hbbs.scheduledAlarmAt,
			}
		})

		expect(result).toEqual({ alarm: null, scheduledAlarmAt: null })
		client.socket.close(1000, 'done')
	})

	it('swallows transient alarm storage failures in WS handlers without crashing HBBS', async () => {
		const stub = hbbsStub()
		const client = await register(stub, 'device-a')

		await runInDurableObject(stub, async (instance, ctx) => {
			const hbbs = instance as unknown as {
				scheduledAlarmAt: number | null | undefined
				webSocketMessage(ws: WebSocket, msg: ArrayBuffer | string): void | Promise<void>
				webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void>
				webSocketError(ws: WebSocket, error: unknown): Promise<void>
			}
			const [ws] = ctx.getWebSockets()
			hbbs.scheduledAlarmAt = undefined
			Object.defineProperty(ctx.storage, 'setAlarm', {
				value: () => Promise.reject(new Error('transient setAlarm error')),
				configurable: true,
			})
			Object.defineProperty(ctx.storage, 'deleteAlarm', {
				value: () => Promise.reject(new Error('transient deleteAlarm error')),
				configurable: true,
			})

			const regFrame = rendezvous.RendezvousMessage.toBinary({
				union: {
					oneofKind: 'registerPk',
					registerPk: rendezvous.RegisterPk.create({
						id: 'device-a',
						uuid: new TextEncoder().encode('device-a-uuid'),
						pk: new Uint8Array(32).fill(7),
					}),
				},
			})
			const regBuf = regFrame.buffer.slice(regFrame.byteOffset, regFrame.byteOffset + regFrame.byteLength)
			await expect(Promise.resolve(hbbs.webSocketMessage(ws, regBuf))).resolves.toBeUndefined()
			await expect(hbbs.webSocketClose(ws, 1000, 'bye', true)).resolves.toBeUndefined()
			await expect(hbbs.webSocketError(ws, new Error('reset'))).resolves.toBeUndefined()
		})

		client.socket.close(1000, 'done')
	})

	it('avoids redundant getAlarm storage reads when registering right after connect on a warm DO', async () => {
		const stub = hbbsStub()
		const client = await connect(stub)

		let getAlarmCalls = 0
		await runInDurableObject(stub, (_instance, ctx) => {
			const origGetAlarm = ctx.storage.getAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'getAlarm', {
				value: (...args: Parameters<typeof origGetAlarm>) => {
					getAlarmCalls += 1
					return origGetAlarm(...args)
				},
				configurable: true,
			})
		})

		send(client, {
			oneofKind: 'registerPk',
			registerPk: rendezvous.RegisterPk.create({
				id: 'device-fast',
				uuid: new TextEncoder().encode('device-fast-uuid'),
				pk: new Uint8Array(32).fill(7),
			}),
		})
		expect(await receive(client)).toMatchObject({
			registerPkResponse: { result: rendezvous.RegisterPkResponse_Result.OK },
		})
		await runInDurableObject(stub, () => undefined)
		expect(getAlarmCalls).toBe(0)
	})
})
