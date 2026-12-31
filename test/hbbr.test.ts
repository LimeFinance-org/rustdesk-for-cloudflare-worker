import { env } from 'cloudflare:workers'
import { evictDurableObject, reset, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { afterEach, describe, expect, it } from 'vitest'
import * as rendezvous from '../src/hbbs-rendezvous'

const RELAY_KEY = 'test-relay-key'

interface RelayClient {
	socket: WebSocket
	next(): Promise<Uint8Array>
	closed: Promise<number>
}

function upgradeRequest(): Request {
	return new Request('https://relay.example.test/ws/relay/session', {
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

async function connectRelay(stub: DurableObjectStub): Promise<RelayClient> {
	const response = await stub.fetch(upgradeRequest())
	expect(response.status).toBe(101)
	const socket = response.webSocket as WebSocket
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
		next() {
			const frame = frames.shift()
			if (frame) {
				return frame
			}
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error('timed out waiting for relay frame')), 2_000)
				waiters.push((value) => {
					clearTimeout(timer)
					value.then(resolve, reject)
				})
			})
		},
	}
}

function requestRelayFrame(uuid: string, licenceKey = RELAY_KEY): Uint8Array {
	return rendezvous.RendezvousMessage.toBinary({
		union: {
			oneofKind: 'requestRelay',
			requestRelay: rendezvous.RequestRelay.create({
				uuid,
				licenceKey,
			}),
		},
	})
}

afterEach(async () => {
	await reset()
})

describe('hbbr relay sessions', () => {
	it('forwards pipelined payload frames sent immediately after RequestRelay without dropping them', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const initiator = await connectRelay(stub)
		const payload1 = new Uint8Array([1, 2, 3, 4, 5])
		const payload2 = new Uint8Array([9, 8, 7, 6])
		const payload3 = new Uint8Array([42])

		// Simulate RustDesk sending RequestRelay + SignedId back-to-back with no ACK wait.
		initiator.socket.send(requestRelayFrame('sess-pipe'))
		initiator.socket.send(payload1)
		initiator.socket.send(payload2)
		initiator.socket.send(payload3)

		const acceptor = await connectRelay(stub)
		const reply1 = new Uint8Array([10, 20, 30])
		const reply2 = new Uint8Array([40, 50])
		acceptor.socket.send(requestRelayFrame('sess-pipe'))
		acceptor.socket.send(reply1)
		acceptor.socket.send(reply2)

		expect([...await acceptor.next()]).toEqual([...payload1])
		expect([...await acceptor.next()]).toEqual([...payload2])
		expect([...await acceptor.next()]).toEqual([...payload3])
		expect([...await initiator.next()]).toEqual([...reply1])
		expect([...await initiator.next()]).toEqual([...reply2])
	})

	it('forwards steady-state bidirectional frames including empty heartbeats and large payloads', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-stream'))
		b.socket.send(requestRelayFrame('sess-stream'))

		const empty = new Uint8Array(0)
		const large = new Uint8Array(64 * 1024)
		for (let i = 0; i < large.length; i++) {
			large[i] = i & 0xff
		}

		a.socket.send(empty)
		a.socket.send(large)
		b.socket.send(new Uint8Array([0xaa, 0xbb]))

		expect((await b.next()).byteLength).toBe(0)
		expect(await b.next()).toEqual(large)
		expect([...await a.next()]).toEqual([0xaa, 0xbb])
	})

	it('rejects a mismatched session uuid even across hibernation while keeping the initiator alive', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const initiator = await connectRelay(stub)
		initiator.socket.send(requestRelayFrame('expected-uuid'))

		// Wait for handshake assignment before evicting.
		await runInDurableObject(stub, () => undefined)
		await evictDurableObject(stub)

		const intruder = await connectRelay(stub)
		intruder.socket.send(requestRelayFrame('wrong-uuid'))
		expect(await intruder.closed).toBe(4002)

		const acceptor = await connectRelay(stub)
		acceptor.socket.send(requestRelayFrame('expected-uuid'))
		initiator.socket.send(new Uint8Array([7, 7, 7]))
		expect([...await acceptor.next()]).toEqual([7, 7, 7])
	})

	it('continues forwarding seamlessly after mid-session hibernation eviction', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-hib'))
		b.socket.send(requestRelayFrame('sess-hib'))

		a.socket.send(new Uint8Array([1]))
		expect([...await b.next()]).toEqual([1])

		await evictDurableObject(stub)

		b.socket.send(new Uint8Array([2, 3]))
		expect([...await a.next()]).toEqual([2, 3])
		a.socket.send(new Uint8Array([4, 5, 6]))
		expect([...await b.next()]).toEqual([4, 5, 6])
	})

	it('rejects unauthorized and malformed handshakes without poisoning the session', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())

		const badKey = await connectRelay(stub)
		badKey.socket.send(requestRelayFrame('sess-auth', 'wrong-key'))
		expect(await badKey.closed).toBe(4001)

		const textClient = await connectRelay(stub)
		textClient.socket.send('not-binary')
		expect(await textClient.closed).toBe(1003)

		const wrongType = await connectRelay(stub)
		wrongType.socket.send(rendezvous.RendezvousMessage.toBinary({
			union: {
				oneofKind: 'onlineRequest',
				onlineRequest: rendezvous.OnlineRequest.create({ id: 'x', peers: [] }),
			},
		}))
		expect(await wrongType.closed).toBe(1003)

		const oversized = await connectRelay(stub)
		oversized.socket.send(new Uint8Array(64 * 1024 + 1))
		expect(await oversized.closed).toBe(1009)

		// Legitimate peers can still pair cleanly.
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-auth'))
		b.socket.send(requestRelayFrame('sess-auth'))
		a.socket.send(new Uint8Array([99]))
		expect([...await b.next()]).toEqual([99])
	})

	it('enforces the pending message queue limit before the second peer connects', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const initiator = await connectRelay(stub)
		initiator.socket.send(requestRelayFrame('sess-queue'))
		for (let i = 0; i < 65; i++) {
			initiator.socket.send(new Uint8Array([i]))
		}
		expect(await initiator.closed).toBe(1009)
	})

	it('propagates peer close and refuses late connections to a closed relay with 410', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-close'))
		b.socket.send(requestRelayFrame('sess-close'))
		a.socket.send(new Uint8Array([1]))
		expect([...await b.next()]).toEqual([1])

		a.socket.close(1000, 'done')
		expect(await b.closed).toBe(1000)

		const late = await stub.fetch(upgradeRequest())
		expect(late.status).toBe(410)
	})

	it('times out an unpaired handshake via alarm and clears the alarm once paired', async () => {
		const unpaired = env.HBBR.get(env.HBBR.newUniqueId())
		const solo = await connectRelay(unpaired)
		solo.socket.send(requestRelayFrame('sess-timeout'))
		await runInDurableObject(unpaired, () => undefined)
		expect(await runDurableObjectAlarm(unpaired)).toBe(true)
		expect(await solo.closed).toBe(4008)
		expect((await unpaired.fetch(upgradeRequest())).status).toBe(410)

		const paired = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(paired)
		const b = await connectRelay(paired)
		a.socket.send(requestRelayFrame('sess-paired'))
		b.socket.send(requestRelayFrame('sess-paired'))
		a.socket.send(new Uint8Array([5]))
		expect([...await b.next()]).toEqual([5])
		expect(await runDurableObjectAlarm(paired)).toBe(false)
	})

	it('closes with 1013 when target bufferedAmount exceeds maxBufferedBytes', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-bp'))
		b.socket.send(requestRelayFrame('sess-bp'))
		a.socket.send(new Uint8Array([1]))
		expect([...await b.next()]).toEqual([1])

		await runInDurableObject(stub, (instance) => {
			const acceptor = (instance as unknown as { acceptor?: WebSocket }).acceptor
			if (!acceptor) {
				throw new Error('expected acceptor socket')
			}
			Object.defineProperty(acceptor, 'bufferedAmount', {
				get: () => 8 * 1024 * 1024,
				configurable: true,
			})
		})

		a.socket.send(new Uint8Array([2]))
		expect(await a.closed).toBe(1013)
		expect(await b.closed).toBe(1013)
	})

	it('propagates peer close cleanly even when the relay wakes from hibernation on close', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-hib-close'))
		b.socket.send(requestRelayFrame('sess-hib-close'))
		a.socket.send(new Uint8Array([42]))
		expect([...await b.next()]).toEqual([42])

		await evictDurableObject(stub)

		a.socket.close(1000, 'bye')
		expect(await b.closed).toBe(1000)
	})

	it('preserves non-1000 close codes when a paired relay wakes from hibernation on close', async () => {
		for (const code of [4000, 1001]) {
			const stub = env.HBBR.get(env.HBBR.newUniqueId())
			const a = await connectRelay(stub)
			const b = await connectRelay(stub)
			a.socket.send(requestRelayFrame(`sess-hib-code-${code}`))
			b.socket.send(requestRelayFrame(`sess-hib-code-${code}`))
			a.socket.send(new Uint8Array([42]))
			expect([...await b.next()]).toEqual([42])

			await evictDurableObject(stub)

			a.socket.close(code, 'custom close')
			expect(await b.closed).toBe(code)

			// Also verify the reverse direction (acceptor closes after hibernation).
			const revStub = env.HBBR.get(env.HBBR.newUniqueId())
			const revA = await connectRelay(revStub)
			const revB = await connectRelay(revStub)
			revA.socket.send(requestRelayFrame(`sess-hib-rev-${code}`))
			revB.socket.send(requestRelayFrame(`sess-hib-rev-${code}`))
			revA.socket.send(new Uint8Array([42]))
			expect([...await revB.next()]).toEqual([42])

			await evictDurableObject(revStub)

			revB.socket.close(code, 'acceptor custom close')
			expect(await revA.closed).toBe(code)
		}
	})

	it('does not run a redundant deleteAlarm when closing an already-paired relay after hibernation', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-no-dup-del'))
		b.socket.send(requestRelayFrame('sess-no-dup-del'))
		a.socket.send(new Uint8Array([1]))
		expect([...await b.next()]).toEqual([1])

		await evictDurableObject(stub)

		let deleteAlarmCalls = 0
		await runInDurableObject(stub, (instance, ctx) => {
			const hbbr = instance as unknown as {
				wasPaired: boolean
				handshakeAlarmScheduled: boolean
			}
			expect(hbbr.wasPaired).toBe(true)
			expect(hbbr.handshakeAlarmScheduled).toBe(false)
			const origDeleteAlarm = ctx.storage.deleteAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'deleteAlarm', {
				value: (...args: Parameters<typeof origDeleteAlarm>) => {
					deleteAlarmCalls += 1
					return origDeleteAlarm(...args)
				},
				configurable: true,
			})
		})

		a.socket.close(4000, 'bye')
		expect(await b.closed).toBe(4000)
		expect(deleteAlarmCalls).toBe(0)
	})

	it('tears down an orphaned paired relay on wakeup for late fetch or frame send', async () => {
		// Case 1: paired relay wakes on late fetch with only one surviving peer.
		const fetchStub = env.HBBR.get(env.HBBR.newUniqueId())
		const survivor1 = await connectRelay(fetchStub)
		await runInDurableObject(fetchStub, (_instance, ctx) => {
			const [ws] = ctx.getWebSockets()
			ws.serializeAttachment({
				role: 'acceptor',
				connectedAt: Date.now(),
				uuid: 'sess-orphan-fetch',
				paired: true,
			})
		})
		await evictDurableObject(fetchStub)
		expect((await fetchStub.fetch(upgradeRequest())).status).toBe(410)
		expect(await survivor1.closed).toBe(1000)

		// Case 2: paired relay wakes on incoming frame with its partner missing.
		const msgStub = env.HBBR.get(env.HBBR.newUniqueId())
		const survivor2 = await connectRelay(msgStub)
		await runInDurableObject(msgStub, (_instance, ctx) => {
			const [ws] = ctx.getWebSockets()
			ws.serializeAttachment({
				role: 'initiator',
				connectedAt: Date.now(),
				uuid: 'sess-orphan-msg',
				paired: true,
			})
		})
		await evictDurableObject(msgStub)
		survivor2.socket.send(new Uint8Array([1, 2, 3]))
		expect(await survivor2.closed).toBe(1000)
	})

	it('clears the handshake alarm when a solo pending socket closes after hibernation', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const pending = await connectRelay(stub)
		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).not.toBeNull()

		await evictDurableObject(stub)

		pending.socket.close(1000, 'never mind')
		await new Promise((r) => setTimeout(r, 100))
		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).toBeNull()
	})

	it('clears the handshake alarm when a solo authenticated initiator closes after hibernation', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const initiator = await connectRelay(stub)
		initiator.socket.send(requestRelayFrame('sess-solo-init'))
		await runInDurableObject(stub, () => undefined)
		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).not.toBeNull()

		await evictDurableObject(stub)

		initiator.socket.close(4000, 'cancelled')
		await new Promise((r) => setTimeout(r, 100))
		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).toBeNull()
	})

	it('returns 426 for non-WebSocket HTTP requests', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const res = await stub.fetch(new Request('https://relay.example.test/ws/relay/session'))
		expect(res.status).toBe(426)
	})

	it('rejects empty, whitespace, and oversized RequestRelay uuids without poisoning state', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())

		const emptyUuid = await connectRelay(stub)
		emptyUuid.socket.send(requestRelayFrame(''))
		expect(await emptyUuid.closed).toBe(4002)

		const blankUuid = await connectRelay(stub)
		blankUuid.socket.send(requestRelayFrame('   '))
		expect(await blankUuid.closed).toBe(4002)

		const hugeUuid = await connectRelay(stub)
		hugeUuid.socket.send(requestRelayFrame('a'.repeat(20_000)))
		expect(await hugeUuid.closed).toBe(4002)

		const stateAfterRejects = await runInDurableObject(stub, (instance) => ({
			hasInitiator: Boolean((instance as unknown as { initiator?: WebSocket }).initiator),
			sessionUuid: (instance as unknown as { sessionUuid: string }).sessionUuid,
			closed: (instance as unknown as { closed: boolean }).closed,
		}))
		expect(stateAfterRejects).toEqual({ hasInitiator: false, sessionUuid: '', closed: false })

		// Legitimate peers can still pair cleanly on the same DO.
		const a = await connectRelay(stub)
		const b = await connectRelay(stub)
		a.socket.send(requestRelayFrame('valid-uuid-123'))
		b.socket.send(requestRelayFrame('valid-uuid-123'))
		a.socket.send(new Uint8Array([7, 8, 9]))
		expect([...await b.next()]).toEqual([7, 8, 9])
	})

	it('closes a dead one-shot relay instead of recycling an authenticated peer slot', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-dead-slot'))
		a.socket.send(new Uint8Array([9, 9, 9]))

		await runInDurableObject(stub, (instance) => {
			const init = (instance as unknown as { initiator?: WebSocket }).initiator
			if (!init) {
				throw new Error('expected initiator socket')
			}
			Object.defineProperty(init, 'readyState', { value: 3, configurable: true })
		})

		const lateRes = await stub.fetch(upgradeRequest())
		expect(lateRes.status).toBe(410)
	})

	it('preserves the original handshake alarm deadline across hibernation instead of extending it', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(stub)
		a.socket.send(requestRelayFrame('sess-no-extend'))

		const alarmBefore = await runInDurableObject(stub, (_instance, ctx) => ctx.storage.getAlarm())
		expect(alarmBefore).not.toBeNull()

		await evictDurableObject(stub)
		await new Promise((r) => setTimeout(r, 120))

		const b = await connectRelay(stub)
		const alarmAfter = await runInDurableObject(stub, (_instance, ctx) => ctx.storage.getAlarm())
		expect(alarmAfter).toBe(alarmBefore)
		b.socket.close(1000, 'done')
	})

	it('preserves a newer handshake alarm when an earlier in-flight setAlarm fails', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		let setAlarmCalls = 0

		await runInDurableObject(stub, (_instance, ctx) => {
			const origSetAlarm = ctx.storage.setAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'setAlarm', {
				value: (...args: Parameters<typeof origSetAlarm>) => {
					setAlarmCalls += 1
					if (setAlarmCalls === 1) {
						return new Promise<void>((_resolve, reject) => {
							setTimeout(() => reject(new Error('transient alarm write error')), 60)
						})
					}
					return origSetAlarm(...args)
				},
				configurable: true,
			})
		})

		const first = await connectRelay(stub)
		await new Promise((r) => setTimeout(r, 10))
		expect(setAlarmCalls).toBe(1)

		first.socket.close(1000, 'abort')
		await new Promise((r) => setTimeout(r, 15))
		const second = await connectRelay(stub)

		// Wait for the first in-flight setAlarm to reject and the chained follow-up ops to finish.
		await new Promise((r) => setTimeout(r, 90))

		const alarm = await runInDurableObject(stub, (_instance, ctx) => ctx.storage.getAlarm())
		expect(alarm).not.toBeNull()
		second.socket.close(1000, 'done')
	})

	it('handles webSocketError after hibernation for paired and unpaired sockets without leaking or duplicating deleteAlarm', async () => {
		const pairedStub = env.HBBR.get(env.HBBR.newUniqueId())
		const a = await connectRelay(pairedStub)
		const b = await connectRelay(pairedStub)
		a.socket.send(requestRelayFrame('sess-hib-err-paired'))
		b.socket.send(requestRelayFrame('sess-hib-err-paired'))
		a.socket.send(new Uint8Array([1]))
		expect([...await b.next()]).toEqual([1])

		await evictDurableObject(pairedStub)

		let deleteAlarmCalls = 0
		await runInDurableObject(pairedStub, async (instance, ctx) => {
			const origDeleteAlarm = ctx.storage.deleteAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'deleteAlarm', {
				value: (...args: Parameters<typeof origDeleteAlarm>) => {
					deleteAlarmCalls += 1
					return origDeleteAlarm(...args)
				},
				configurable: true,
			})
			const hbbr = instance as unknown as {
				initiator?: WebSocket
				webSocketError(ws: WebSocket, err: unknown): Promise<void>
			}
			expect(hbbr.initiator).toBeDefined()
			await hbbr.webSocketError(hbbr.initiator!, new Error('peer reset'))
		})
		expect(await b.closed).toBe(1011)
		expect(deleteAlarmCalls).toBe(0)

		const pendingStub = env.HBBR.get(env.HBBR.newUniqueId())
		const soloPending = await connectRelay(pendingStub)
		expect(await runInDurableObject(pendingStub, (_i, ctx) => ctx.storage.getAlarm())).not.toBeNull()
		await evictDurableObject(pendingStub)
		await runInDurableObject(pendingStub, async (instance, ctx) => {
			const [ws] = ctx.getWebSockets()
			const hbbr = instance as unknown as {
				webSocketError(ws: WebSocket, err: unknown): Promise<void>
			}
			await hbbr.webSocketError(ws, new Error('pending reset'))
		})
		expect(await soloPending.closed).toBe(1011)
		expect(await runInDurableObject(pendingStub, (_i, ctx) => ctx.storage.getAlarm())).toBeNull()

		const initStub = env.HBBR.get(env.HBBR.newUniqueId())
		const soloInit = await connectRelay(initStub)
		soloInit.socket.send(requestRelayFrame('sess-hib-err-init'))
		await runInDurableObject(initStub, () => undefined)
		expect(await runInDurableObject(initStub, (_i, ctx) => ctx.storage.getAlarm())).not.toBeNull()
		await evictDurableObject(initStub)
		await runInDurableObject(initStub, async (instance, ctx) => {
			const [ws] = ctx.getWebSockets()
			const hbbr = instance as unknown as {
				webSocketError(ws: WebSocket, err: unknown): Promise<void>
			}
			await hbbr.webSocketError(ws, new Error('initiator reset'))
		})
		expect(await soloInit.closed).toBe(1011)
		expect(await runInDurableObject(initStub, (_i, ctx) => ctx.storage.getAlarm())).toBeNull()
	})

	it('preserves non-1000 close codes and clears unpaired alarms even when ctx.getWebSockets returns a readyState=2 socket in constructor', async () => {
		const { Hbbr } = await import('../src/hbbs')

		// Sub-case A: paired relay where initiator has readyState=2 in ctx.getWebSockets() during constructor.
		const pairedStub = env.HBBR.get(env.HBBR.newUniqueId())
		await runInDurableObject(pairedStub, async (_instance, ctx) => {
			const closedCodes: number[] = []
			let deleteAlarmCalls = 0
			const makeMockSocket = (readyState: number, attachment: unknown) => ({
				readyState,
				deserializeAttachment: () => attachment,
				serializeAttachment: () => undefined,
				close: (code: number) => { closedCodes.push(code) },
			}) as unknown as WebSocket

			const closingInit = makeMockSocket(2, {
				role: 'initiator',
				connectedAt: Date.now() - 1_000,
				uuid: 'sess-rs2-paired',
				paired: true,
			})
			const liveAcceptor = makeMockSocket(1, {
				role: 'acceptor',
				connectedAt: Date.now() - 500,
				uuid: 'sess-rs2-paired',
				paired: true,
			})
			Object.defineProperty(ctx, 'getWebSockets', {
				value: () => [closingInit, liveAcceptor],
				configurable: true,
			})
			const origDeleteAlarm = ctx.storage.deleteAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'deleteAlarm', {
				value: (...args: Parameters<typeof origDeleteAlarm>) => {
					deleteAlarmCalls += 1
					return origDeleteAlarm(...args)
				},
				configurable: true,
			})

			const pairedInstance = new Hbbr(ctx, env)
			expect(closedCodes).toEqual([])
			await pairedInstance.webSocketClose(closingInit, 4000, 'peer custom', true)
			expect(closedCodes).toEqual([4000])
			expect(deleteAlarmCalls).toBe(0)
		})

		// Sub-case B: solo unpaired initiator with readyState=2 woken by late fetch() BEFORE webSocketClose.
		const unpairedStub = env.HBBR.get(env.HBBR.newUniqueId())
		await runInDurableObject(unpairedStub, async (_instance, ctx) => {
			await ctx.storage.setAlarm(Date.now() + 30_000)
			const soloClosingInit = {
				readyState: 2,
				deserializeAttachment: () => ({
					role: 'initiator',
					connectedAt: Date.now() - 1_000,
					uuid: 'sess-rs2-unpaired',
				}),
				serializeAttachment: () => undefined,
				close: () => undefined,
			} as unknown as WebSocket
			Object.defineProperty(ctx, 'getWebSockets', {
				value: () => [soloClosingInit],
				configurable: true,
			})

			const unpairedInstance = new Hbbr(ctx, env)
			const lateRes = await unpairedInstance.fetch(upgradeRequest())
			expect(lateRes.status).toBe(410)
			await (unpairedInstance as unknown as { alarmChain: Promise<void> }).alarmChain
			expect(await ctx.storage.getAlarm()).toBeNull()
		})
	})

	it('closes a waiting pending socket with the initiator close code and clears the alarm after hibernation', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		const initiator = await connectRelay(stub)
		initiator.socket.send(requestRelayFrame('sess-init-plus-pending'))
		await runInDurableObject(stub, () => undefined)
		const pending = await connectRelay(stub)

		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).not.toBeNull()
		await evictDurableObject(stub)

		initiator.socket.close(4000, 'caller gave up')
		expect(await pending.closed).toBe(4000)
		await new Promise((r) => setTimeout(r, 50))
		expect(await runInDurableObject(stub, (_i, ctx) => ctx.storage.getAlarm())).toBeNull()
	})

	it('skips both setAlarm and deleteAlarm when pairing completes before the queued setAlarm op runs', async () => {
		const stub = env.HBBR.get(env.HBBR.newUniqueId())
		await runInDurableObject(stub, async (instance, ctx) => {
			let setAlarmCalls = 0
			let deleteAlarmCalls = 0
			const origSetAlarm = ctx.storage.setAlarm.bind(ctx.storage)
			const origDeleteAlarm = ctx.storage.deleteAlarm.bind(ctx.storage)
			Object.defineProperty(ctx.storage, 'setAlarm', {
				value: (...args: Parameters<typeof origSetAlarm>) => {
					setAlarmCalls += 1
					return origSetAlarm(...args)
				},
				configurable: true,
			})
			Object.defineProperty(ctx.storage, 'deleteAlarm', {
				value: (...args: Parameters<typeof origDeleteAlarm>) => {
					deleteAlarmCalls += 1
					return origDeleteAlarm(...args)
				},
				configurable: true,
			})

			const hbbr = instance as unknown as {
				scheduleHandshakeAlarm(): Promise<void>
				clearHandshakeAlarm(): Promise<void>
				alarmChain: Promise<void>
			}
			// Synchronously schedule and then immediately cancel (as in rapid pairing).
			void hbbr.scheduleHandshakeAlarm()
			await hbbr.clearHandshakeAlarm()
			await hbbr.alarmChain

			expect(setAlarmCalls).toBe(0)
			expect(deleteAlarmCalls).toBe(0)
		})
	})
})
