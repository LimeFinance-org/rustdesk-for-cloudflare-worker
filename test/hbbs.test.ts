import { env } from 'cloudflare:workers'
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import * as rendezvous from '../src/hbbs-rendezvous'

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
})
