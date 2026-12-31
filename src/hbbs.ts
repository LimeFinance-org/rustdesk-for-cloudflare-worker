import { DurableObject } from 'cloudflare:workers'
import * as rendezvous from './hbbs-rendezvous'
import type { WorkerEnv } from './env'
import { PeerIdentitySigner } from './identity'
import {
	bytesToBase64,
	isValidPeerId,
	isValidRelayKey,
	MAX_ONLINE_QUERY_PEERS,
	messageByteLength,
	normalizeCustomDomain,
	normalizeRelayBaseUrl,
	packOnlineStates,
	readLocationHint,
	readOptionalLocationHint,
	readPositiveInteger,
	sha256Sync,
	timingSafeSecretEqualSync,
} from './protocol-utils'
import {
	closeSocket,
	isOpen,
	isWebSocketUpgrade,
	upgradeRequiredResponse,
} from './websocket'

type RelayMessage = string | ArrayBuffer

type RendezvousPayload =
	| { registerPkResponse: rendezvous.RegisterPkResponse }
	| { registerPeerResponse: rendezvous.RegisterPeerResponse }
	| { punchHoleResponse: rendezvous.PunchHoleResponse }
	| { punchHole: rendezvous.PunchHole }
	| { relayResponse: rendezvous.RelayResponse }
	| { onlineResponse: rendezvous.OnlineResponse }

type RelayRole = 'pending' | 'initiator' | 'acceptor'

interface RelaySocketAttachment {
	role: RelayRole
	connectedAt: number
	uuid?: string
	paired?: boolean
	keyHash?: Uint8Array
}

interface StoredSetupConfig {
	relayKey: string
	relayDomain: string
	initializedAt: number
}

export type SetupInitResult =
	| { ok: true; domain: string }
	| { ok: false; error: 'already_configured' | 'invalid_key' | 'invalid_domain'; message: string }

type BufferedWebSocket = WebSocket & {
	readonly bufferedAmount?: number
}

interface HbbsSession {
	keyRefreshAt?: number
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
	socket: WebSocket
}

interface PendingSocketAttachment {
	kind: 'pending'
	connectedAt: number
}

interface SessionSocketAttachment {
	kind: 'session'
	ip: string
	id: string
	uuid: string
	pk: string
	registeredAt: number
}

interface RelayOffer {
	nonce: string
	targetId: string
	relayServer: string
	expiresAt: number
	signedPk?: Uint8Array
}

type HbbsBaseAttachment = PendingSocketAttachment | SessionSocketAttachment
type HbbsSocketAttachment = HbbsBaseAttachment & {
	offer?: RelayOffer
}

const MAX_RENDEZVOUS_MESSAGE_BYTES = 64 * 1024
const MAX_PEER_UUID_BYTES = 256
const RELAY_UUID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const DEFAULT_RELAY_QUEUE_MESSAGES = 64
const DEFAULT_RELAY_QUEUE_BYTES = 4 * 1024 * 1024
// Keep the per-relay send buffer bounded while giving high-BDP links enough
// headroom for 4K keyframes and file-transfer bursts without spurious drops.
const DEFAULT_RELAY_BUFFERED_BYTES = 4 * 1024 * 1024
const DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS = 30_000
const DEFAULT_MAX_PENDING_CONNECTIONS = 256
const PENDING_CONNECTION_TIMEOUT_MS = 30_000
const RELAY_OFFER_TTL_MS = 15_000
// RustDesk clients drop the rendezvous connection and reconnect once nothing
// has been received for keep_alive * 1.5 seconds. Without a server heartbeat an
// idle device therefore flaps offline every few minutes. Advertise a keep-alive
// and send an empty binary frame (the client's heartbeat format) well inside
// that window. The short interval also keeps idle WebSockets from being reaped
// by intermediaries and lets clients notice dead connections within ~2 minutes.
const HBBS_KEEP_ALIVE_SECONDS = 90
const HBBS_HEARTBEAT_INTERVAL_MS = 30_000
const HEARTBEAT_FRAME = new ArrayBuffer(0)
const ORIGIN_STORAGE_KEY = 'hbbs.origin'
const SETUP_STORAGE_KEY = 'hbbs.setup'
// Bypass Durable Object input/output gates on non-critical alarm and origin
// persistence calls (which are already serialized in JS) so WebSocket upgrades,
// signaling replies, and remote-control frames never stall waiting on disk flush.
const UNGATED_ALARM_OPTIONS: DurableObjectSetAlarmOptions = {
	allowConcurrency: true,
	allowUnconfirmed: true,
}
const UNGATED_GET_ALARM_OPTIONS: DurableObjectGetAlarmOptions = {
	allowConcurrency: true,
}
const UNGATED_PUT_OPTIONS: DurableObjectPutOptions = {
	allowConcurrency: true,
	allowUnconfirmed: true,
}
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
const utf8LossyDecoder = new TextDecoder('utf-8')

function logEvent(message: string, fields: Record<string, string | number | boolean> = {}): void {
	console.log(JSON.stringify({ message, ...fields }))
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === 'object' && value !== null
		? value as Record<string, unknown>
		: null
}

function readRelayAttachment(socket: WebSocket): RelaySocketAttachment | null {
	const record = asRecord(socket.deserializeAttachment() as unknown)
	if (!record) {
		return null
	}

	const role = record.role
	const connectedAt = record.connectedAt
	if ((role !== 'pending' && role !== 'initiator' && role !== 'acceptor')
		|| typeof connectedAt !== 'number'
		|| !Number.isFinite(connectedAt)) {
		return null
	}

	const uuid = typeof record.uuid === 'string' && record.uuid.length > 0
		? record.uuid
		: undefined
	const paired = record.paired === true ? true : undefined
	let keyHash: Uint8Array | undefined
	if (record.keyHash instanceof Uint8Array && record.keyHash.byteLength === 32) {
		keyHash = record.keyHash
	} else if (record.keyHash instanceof ArrayBuffer && record.keyHash.byteLength === 32) {
		keyHash = new Uint8Array(record.keyHash)
	}
	const attachment: RelaySocketAttachment = { role, connectedAt }
	if (uuid) {
		attachment.uuid = uuid
	}
	if (paired) {
		attachment.paired = true
	}
	if (keyHash) {
		attachment.keyHash = keyHash
	}
	return attachment
}

// Older Workers serialized RegisterPk.pk directly on the WebSocket.
// A hibernated registration can outlive several Worker deployments.
function registrationKey(value: unknown): string {
	if (value instanceof Uint8Array && value.byteLength === 32) {
		return bytesToBase64(value)
	}
	if (value instanceof ArrayBuffer && value.byteLength === 32) {
		return bytesToBase64(new Uint8Array(value))
	}
	if (typeof value === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(value)) {
		return value
	}
	return ''
}

function readRelayOffer(value: unknown): RelayOffer | undefined {
	const record = asRecord(value)
	if (!record) {
		return undefined
	}
	if (typeof record.nonce !== 'string'
		|| typeof record.targetId !== 'string'
		|| typeof record.relayServer !== 'string'
		|| typeof record.expiresAt !== 'number'
		|| !Number.isFinite(record.expiresAt)) {
		return undefined
	}
	let signedPk: Uint8Array | undefined
	if (record.signedPk instanceof Uint8Array) {
		signedPk = record.signedPk
	} else if (record.signedPk instanceof ArrayBuffer) {
		signedPk = new Uint8Array(record.signedPk)
	}
	return {
		nonce: record.nonce,
		targetId: record.targetId,
		relayServer: record.relayServer,
		expiresAt: record.expiresAt,
		signedPk,
	}
}

function readHbbsAttachment(socket: WebSocket): HbbsSocketAttachment | null {
	const record = asRecord(socket.deserializeAttachment() as unknown)
	if (!record) {
		return null
	}
	const offer = readRelayOffer(record.offer)

	if (record.kind === 'pending'
		&& typeof record.connectedAt === 'number'
		&& Number.isFinite(record.connectedAt)) {
		return offer
			? { kind: 'pending', connectedAt: record.connectedAt, offer }
			: { kind: 'pending', connectedAt: record.connectedAt }
	}

	// Attachments predating the kind field have the same id and uuid.
	if (typeof record.id === 'string' && typeof record.uuid === 'string') {
		const base: SessionSocketAttachment = {
			kind: 'session',
			ip: typeof record.ip === 'string' ? record.ip : '',
			id: record.id,
			uuid: record.uuid,
			pk: registrationKey(record.pk),
			registeredAt: typeof record.registeredAt === 'number'
				&& Number.isFinite(record.registeredAt)
				? record.registeredAt
				: 0,
		}
		return offer ? { ...base, offer } : base
	}

	return null
}

function stripOffer(attachment: HbbsSocketAttachment): HbbsBaseAttachment {
	if (attachment.kind === 'pending') {
		return {
			kind: 'pending',
			connectedAt: attachment.connectedAt,
		}
	}
	return {
		kind: 'session',
		ip: attachment.ip,
		id: attachment.id,
		uuid: attachment.uuid,
		pk: attachment.pk,
		registeredAt: attachment.registeredAt,
	}
}

// Desktop clients send UTF-8 machine IDs; Android/iOS fall back to raw 32-byte
// binary public keys. Preserve valid UTF-8 strings verbatim for compatibility
// with hibernated attachments and encode non-UTF-8 binary UUIDs losslessly.
function decodePeerUuid(raw: Uint8Array): string {
	if (raw.byteLength === 0) {
		return ''
	}
	try {
		return utf8FatalDecoder.decode(raw)
	} catch {
		return `b64:${bytesToBase64(raw)}`
	}
}

function identityMatches(
	session: HbbsSession,
	incomingUuid: string,
	rawUuid: Uint8Array,
): boolean {
	if (!session.uuid) {
		return true
	}
	if (session.uuid === incomingUuid) {
		return true
	}
	// Backwards compatibility with sockets hibernated before lossless binary
	// UUID encoding (older Workers replaced invalid UTF-8 bytes with U+FFFD).
	if (session.uuid.includes('\uFFFD') && rawUuid.byteLength > 0) {
		return utf8LossyDecoder.decode(rawUuid) === session.uuid
	}
	return false
}

function safeCloseCode(code: number): number {
	return Number.isInteger(code)
		&& ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006)
			|| (code >= 3000 && code <= 4999))
		? code
		: 1000
}

export class Hbbr extends DurableObject<WorkerEnv> {
	private initiator: WebSocket | undefined
	private acceptor: WebSocket | undefined
	private sessionUuid = ''
	private pendingFromInitiator: RelayMessage[] = []
	private pendingFromAcceptor: RelayMessage[] = []
	private pendingFromInitiatorBytes = 0
	private pendingFromAcceptorBytes = 0
	private closed = false
	private wasPaired = false
	private partnerMissing = false
	private handshakeAlarmScheduled = false
	private alarmMayExistInStorage = false
	private handshakeDeadlineAt = 0
	private alarmOpSeq = 0
	private alarmChain: Promise<void> = Promise.resolve()
	private readonly maxQueueMessages: number
	private readonly maxQueueBytes: number
	private readonly maxBufferedBytes: number
	private readonly handshakeTimeoutMs: number
	private expectedKeyRaw = ''
	private expectedKeyHash: Uint8Array | null = null

	constructor(ctx: DurableObjectState, env: WorkerEnv) {
		super(ctx, env)

		this.maxQueueMessages = readPositiveInteger(
			env.MAX_RELAY_QUEUE_MESSAGES,
			DEFAULT_RELAY_QUEUE_MESSAGES,
			1,
			1024,
		)
		this.maxQueueBytes = readPositiveInteger(
			env.MAX_RELAY_QUEUE_BYTES,
			DEFAULT_RELAY_QUEUE_BYTES,
			64 * 1024,
			64 * 1024 * 1024,
		)
		this.maxBufferedBytes = readPositiveInteger(
			env.MAX_RELAY_BUFFERED_BYTES,
			DEFAULT_RELAY_BUFFERED_BYTES,
			64 * 1024,
			64 * 1024 * 1024,
		)
		this.handshakeTimeoutMs = readPositiveInteger(
			env.RELAY_HANDSHAKE_TIMEOUT_MS,
			DEFAULT_RELAY_HANDSHAKE_TIMEOUT_MS,
			5_000,
			5 * 60 * 1_000,
		)

		let earliestConnectedAt = Infinity
		let hasLiveSocket = false
		let hasAnyAttachedSocket = false
		let authenticatedPeerClosed = false

		for (const socket of ctx.getWebSockets()) {
			const attachment = readRelayAttachment(socket)
			const isLive = socket.readyState < 2
			if (!attachment) {
				if (isLive) {
					closeSocket(socket, 4002, 'invalid relay state')
				}
				continue
			}

			hasAnyAttachedSocket = true
			if (!env.RELAY_KEY?.trim() && !this.expectedKeyHash && attachment.keyHash) {
				this.expectedKeyHash = attachment.keyHash
			}
			if (attachment.paired || attachment.role === 'acceptor') {
				this.wasPaired = true
			}

			if (attachment.role === 'initiator') {
				if (!this.initiator) {
					this.initiator = socket
					if (!this.sessionUuid && attachment.uuid) {
						this.sessionUuid = attachment.uuid
					}
				} else if (isLive) {
					closeSocket(socket, 4002, 'relay session is full')
				}
				if (!isLive) {
					authenticatedPeerClosed = true
				}
			} else if (attachment.role === 'acceptor') {
				if (!this.acceptor) {
					this.acceptor = socket
					if (!this.sessionUuid && attachment.uuid) {
						this.sessionUuid = attachment.uuid
					}
				} else if (isLive) {
					closeSocket(socket, 4002, 'relay session is full')
				}
				if (!isLive) {
					authenticatedPeerClosed = true
				}
			}

			if (!isLive) {
				continue
			}

			hasLiveSocket = true
			if (attachment.connectedAt < earliestConnectedAt) {
				earliestConnectedAt = attachment.connectedAt
			}
		}

		if (this.initiator && this.acceptor) {
			this.wasPaired = true
		}

		// Do not eagerly close the surviving socket inside constructor(): when
		// the DO wakes from hibernation for webSocketClose(ws, code), closing
		// here would clobber the peer's close code with 1000 before
		// webSocketClose runs. Record partnerMissing instead so fetch(),
		// webSocketMessage(), and handleRequestRelay() tear down immediately if
		// another event arrives first, while webSocketClose preserves code.
		if (authenticatedPeerClosed || (this.wasPaired && !(isOpen(this.initiator) && isOpen(this.acceptor)))) {
			this.partnerMissing = true
		}

		if (!this.wasPaired) {
			if (hasLiveSocket) {
				// An unpaired relay already scheduled its handshake alarm on first
				// connect; preserve that deadline across hibernation instead of
				// resetting/extending it on subsequent connections.
				this.handshakeDeadlineAt = earliestConnectedAt + this.handshakeTimeoutMs
				this.handshakeAlarmScheduled = true
				this.alarmMayExistInStorage = true
			} else if (hasAnyAttachedSocket) {
				// A closing unpaired socket may still be returned with readyState >= 2;
				// record that an alarm may exist so a late fetch() before webSocketClose
				// still deletes it.
				this.alarmMayExistInStorage = true
			}
		}
	}

	async warmup(): Promise<void> {
		// Calling this RPC instantiates the DO before the clients dial its WebSocket.
	}

	async fetch(req: Request): Promise<Response> {
		if (!isWebSocketUpgrade(req)) {
			return upgradeRequiredResponse()
		}
		this.closeIfAuthenticatedPeerClosed()
		if (this.closed) {
			return new Response('Relay session is closed', { status: 410 })
		}

		const activeSockets = this.ctx.getWebSockets().filter((socket) => socket.readyState < 2)
		if (activeSockets.length >= 2) {
			return new Response('Relay session is full', { status: 503 })
		}

		if (!this.env.RELAY_KEY?.trim() && !this.expectedKeyHash) {
			const hbbsId = this.env.HBBS.idFromName('hbbs')
			const hbbsObj = this.env.HBBS.get(hbbsId, {
				locationHint: readLocationHint(this.env.DO_LOCATION_HINT),
			})
			const hash = await hbbsObj.getRelayKeyHash()
			if (hash) {
				this.expectedKeyHash = hash instanceof Uint8Array ? hash : new Uint8Array(hash)
			}
		}

		const now = Date.now()
		const webSocketPair = new WebSocketPair()
		const [client, server] = Object.values(webSocketPair)
		this.ctx.acceptWebSocket(server)
		const pendingAttachment: RelaySocketAttachment = !this.env.RELAY_KEY?.trim() && this.expectedKeyHash
			? { role: 'pending', connectedAt: now, keyHash: this.expectedKeyHash }
			: { role: 'pending', connectedAt: now }
		server.serializeAttachment(pendingAttachment)

		if (this.handshakeDeadlineAt === 0) {
			this.handshakeDeadlineAt = now + this.handshakeTimeoutMs
		}
		if (!this.handshakeAlarmScheduled && !this.wasPaired && !(this.initiator && this.acceptor)) {
			this.scheduleHandshakeAlarm()
		}

		return new Response(null, {
			status: 101,
			webSocket: client,
		})
	}

	webSocketMessage(socket: WebSocket, message: RelayMessage): void {
		// Synchronous zero-allocation hot path for active remote-control frames.
		if (socket === this.initiator) {
			const target = this.acceptor
			if (target !== undefined) {
				this.forwardToPeer(target, message, 'initiator')
				return
			}
			if (this.partnerMissing) {
				this.closeRelay(1000, 'peer closed')
				return
			}
			this.enqueuePending(message, this.pendingFromInitiator, 'initiator')
			return
		}
		if (socket === this.acceptor) {
			const target = this.initiator
			if (target !== undefined) {
				this.forwardToPeer(target, message, 'acceptor')
				return
			}
			if (this.partnerMissing) {
				this.closeRelay(1000, 'peer closed')
				return
			}
			this.enqueuePending(message, this.pendingFromAcceptor, 'acceptor')
			return
		}

		this.handleHandshakeMessage(socket, message)
	}

	async webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		if (this.closed) {
			return
		}
		const attachment = readRelayAttachment(ws)
		const role = attachment?.role
		if (ws === this.initiator || ws === this.acceptor
			|| role === 'initiator' || role === 'acceptor') {
			const paired = this.wasPaired || Boolean(attachment?.paired) || role === 'acceptor'
			await this.closeRelay(safeCloseCode(code), 'peer closed', !paired)
			return
		}

		this.closeIfAuthenticatedPeerClosed()
		if (this.closed) {
			await this.alarmChain
			return
		}
		await this.reconcileHandshakeAlarm(ws, !attachment?.paired)
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		const attachment = readRelayAttachment(ws)
		const role = attachment?.role
		logEvent('relay websocket error', {
			role: role ?? 'pending',
			error: error instanceof Error ? error.message : String(error),
		})
		if (this.closed) {
			return
		}
		if (ws === this.initiator || ws === this.acceptor
			|| role === 'initiator' || role === 'acceptor') {
			const paired = this.wasPaired || Boolean(attachment?.paired) || role === 'acceptor'
			closeSocket(ws, 1011, 'relay socket error')
			await this.closeRelay(1011, 'relay socket error', !paired)
			return
		}
		closeSocket(ws, 1011, 'relay socket error')
		this.closeIfAuthenticatedPeerClosed()
		if (this.closed) {
			await this.alarmChain
			return
		}
		await this.reconcileHandshakeAlarm(ws, !attachment?.paired)
	}

	async alarm(): Promise<void> {
		this.handshakeAlarmScheduled = false
		this.alarmMayExistInStorage = false
		this.handshakeDeadlineAt = 0
		if (isOpen(this.initiator) && isOpen(this.acceptor)) {
			return
		}

		if (this.wasPaired) {
			await this.closeRelay(1000, 'peer closed')
			return
		}
		await this.closeRelay(4008, 'relay handshake timeout')
	}

	private refreshKeyHash(): Uint8Array | null {
		const relayKey = this.env.RELAY_KEY?.trim() ?? ''
		if (!relayKey) {
			this.expectedKeyRaw = ''
			return this.expectedKeyHash
		}
		if (relayKey !== this.expectedKeyRaw || !this.expectedKeyHash) {
			this.expectedKeyRaw = relayKey
			this.expectedKeyHash = sha256Sync(relayKey)
		}
		return this.expectedKeyHash
	}

	private handleHandshakeMessage(socket: WebSocket, message: RelayMessage): void {
		this.closeIfAuthenticatedPeerClosed()
		if (this.closed) {
			closeSocket(socket, 4002, 'relay session is closed')
			return
		}
		if (!(message instanceof ArrayBuffer)) {
			closeSocket(socket, 1003, 'binary relay handshake required')
			return
		}
		if (message.byteLength > MAX_RENDEZVOUS_MESSAGE_BYTES) {
			closeSocket(socket, 1009, 'relay handshake is too large')
			return
		}

		let msg: rendezvous.RendezvousMessage
		try {
			msg = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(message))
		} catch (error) {
			logEvent('invalid relay handshake', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1003, 'invalid relay handshake')
			return
		}

		if (msg.union?.oneofKind !== 'requestRelay') {
			closeSocket(socket, 1003, 'unsupported relay handshake')
			return
		}

		this.handleRequestRelay(msg.union.requestRelay, socket)
	}

	// Runs completely synchronously so pipelined RustDesk frames arriving right
	// after RequestRelay on the same WebSocket can never overtake role assignment.
	private handleRequestRelay(
		req: rendezvous.RequestRelay,
		socket: WebSocket,
	): void {
		if (this.initiator === socket || this.acceptor === socket || !isOpen(socket)) {
			return
		}
		this.closeIfAuthenticatedPeerClosed()
		if (this.closed) {
			closeSocket(socket, 4002, 'relay session is closed')
			return
		}

		const expectedKeyHash = this.refreshKeyHash()
		if (!expectedKeyHash) {
			logEvent('relay rejected because RELAY_KEY is not configured')
			closeSocket(socket, 1011, 'relay is not configured')
			return
		}
		if (!timingSafeSecretEqualSync(req.licenceKey, expectedKeyHash)) {
			logEvent('relay authentication failed')
			closeSocket(socket, 4001, 'unauthorized')
			return
		}

		const uuid = req.uuid.trim()
		if (!RELAY_UUID_PATTERN.test(uuid)) {
			logEvent('invalid relay session uuid', {
				relayId: this.ctx.id.toString(),
			})
			closeSocket(socket, 4002, 'invalid relay uuid')
			return
		}
		if (this.sessionUuid && uuid !== this.sessionUuid) {
			logEvent('relay session uuid mismatch', {
				relayId: this.ctx.id.toString(),
			})
			closeSocket(socket, 4002, 'relay session mismatch')
			return
		}

		let role: Exclude<RelayRole, 'pending'>
		if (!this.initiator) {
			role = 'initiator'
		} else if (!this.acceptor) {
			role = 'acceptor'
		} else {
			closeSocket(socket, 4002, 'relay session is full')
			return
		}

		const existingAttachment = readRelayAttachment(socket)
		const connectedAt = existingAttachment?.connectedAt ?? Date.now()
		const completesPairing = role === 'initiator'
			? Boolean(this.acceptor)
			: Boolean(this.initiator)
		const attachment: RelaySocketAttachment = completesPairing
			? { role, connectedAt, uuid, paired: true }
			: !this.env.RELAY_KEY?.trim() && this.expectedKeyHash
				? { role, connectedAt, uuid, keyHash: this.expectedKeyHash }
				: { role, connectedAt, uuid }
		try {
			socket.serializeAttachment(attachment)
		} catch (error) {
			logEvent('failed to persist relay attachment', {
				error: error instanceof Error ? error.message : String(error),
			})
			closeSocket(socket, 1011, 'relay state error')
			return
		}

		if (role === 'initiator') {
			this.initiator = socket
		} else {
			this.acceptor = socket
		}
		this.sessionUuid = uuid
		if (completesPairing) {
			this.wasPaired = true
			const partner = role === 'initiator' ? this.acceptor : this.initiator
			if (partner && isOpen(partner)) {
				const partnerAttachment = readRelayAttachment(partner)
				if (partnerAttachment && !partnerAttachment.paired) {
					try {
						partner.serializeAttachment({ ...partnerAttachment, paired: true })
					} catch {
						// Best-effort hint for post-hibernation alarm avoidance.
					}
				}
			}
		}
		logEvent('relay socket assigned', {
			role,
			relayId: this.ctx.id.toString(),
		})

		if (role === 'initiator') {
			this.flushQueue(this.initiator, this.pendingFromAcceptor, 'acceptor')
		} else {
			this.flushQueue(this.acceptor, this.pendingFromInitiator, 'initiator')
		}

		if (this.closed) {
			return
		}

		if (this.initiator && this.acceptor) {
			this.clearHandshakeAlarm()
		} else if (!this.handshakeAlarmScheduled) {
			this.scheduleHandshakeAlarm()
		}
	}

	private closeIfAuthenticatedPeerClosed(): void {
		if (this.partnerMissing
			|| (this.initiator && this.initiator.readyState >= 2)
			|| (this.acceptor && this.acceptor.readyState >= 2)) {
			this.closeRelay(1000, 'peer closed')
		}
	}

	private forwardToPeer(
		target: WebSocket,
		message: RelayMessage,
		direction: 'initiator' | 'acceptor',
	): void {
		if (target.readyState !== 1) {
			this.closeRelay(1000, 'peer closed')
			return
		}
		const bufferedAmount = (target as BufferedWebSocket).bufferedAmount ?? 0
		if (bufferedAmount > this.maxBufferedBytes) {
			logEvent('relay backpressure limit exceeded', {
				direction,
				bufferedAmount,
				maxBufferedBytes: this.maxBufferedBytes,
			})
			this.closeRelay(1013, 'relay backpressure')
			return
		}
		try {
			target.send(message)
		} catch (error) {
			logEvent('relay send failed', {
				error: error instanceof Error ? error.message : String(error),
			})
			this.closeRelay(1011, 'relay send failed')
		}
	}

	private enqueuePending(
		message: RelayMessage,
		queue: RelayMessage[],
		direction: 'initiator' | 'acceptor',
	): void {
		const size = messageByteLength(message)
		const currentBytes = direction === 'initiator'
			? this.pendingFromInitiatorBytes
			: this.pendingFromAcceptorBytes
		if (queue.length >= this.maxQueueMessages
			|| currentBytes + size > this.maxQueueBytes) {
			logEvent('relay pending queue limit reached', { direction })
			this.closeRelay(1009, 'relay queue limit reached')
			return
		}

		queue.push(message)
		if (direction === 'initiator') {
			this.pendingFromInitiatorBytes += size
		} else {
			this.pendingFromAcceptorBytes += size
		}
	}

	private flushQueue(
		target: WebSocket | undefined,
		queue: RelayMessage[],
		direction: 'initiator' | 'acceptor',
	): void {
		if (!target || queue.length === 0) {
			return
		}

		const pending = queue.splice(0)
		if (direction === 'initiator') {
			this.pendingFromInitiatorBytes = 0
		} else {
			this.pendingFromAcceptorBytes = 0
		}

		for (const message of pending) {
			this.forwardToPeer(target, message, direction)
			if (this.closed) {
				return
			}
		}
	}

	private closeRelay(
		code: number,
		reason: string,
		forceClearAlarm = false,
	): Promise<void> {
		if (this.closed) {
			return this.clearHandshakeAlarm(forceClearAlarm)
		}
		// A relay may still have a third state in flight: one endpoint can have
		// authenticated while the other is pending. Close every socket so a
		// half-open connection cannot be reused by a later session.
		const sockets = this.ctx.getWebSockets()
		this.closed = true
		this.initiator = undefined
		this.acceptor = undefined
		this.pendingFromInitiator = []
		this.pendingFromAcceptor = []
		this.pendingFromInitiatorBytes = 0
		this.pendingFromAcceptorBytes = 0
		this.handshakeDeadlineAt = 0

		for (const socket of sockets) {
			closeSocket(socket, code, reason)
		}

		return this.clearHandshakeAlarm(forceClearAlarm)
	}

	private enqueueAlarmOp(op: () => Promise<void>): Promise<void> {
		const run = this.alarmChain.then(op, op)
		this.alarmChain = run.catch(() => undefined)
		this.ctx.waitUntil(run)
		return run
	}

	private scheduleHandshakeAlarm(): Promise<void> {
		this.handshakeAlarmScheduled = true
		const seq = ++this.alarmOpSeq
		const deadline = Math.max(
			Date.now(),
			this.handshakeDeadlineAt || (Date.now() + this.handshakeTimeoutMs),
		)
		return this.enqueueAlarmOp(async () => {
			if (this.alarmOpSeq !== seq || !this.handshakeAlarmScheduled) {
				return
			}
			this.alarmMayExistInStorage = true
			try {
				await this.ctx.storage.setAlarm(deadline, UNGATED_ALARM_OPTIONS)
			} catch (error) {
				if (this.alarmOpSeq === seq) {
					this.handshakeAlarmScheduled = false
				}
				logEvent('failed to schedule relay handshake cleanup', {
					error: error instanceof Error ? error.message : String(error),
				})
			}
		})
	}

	private clearHandshakeAlarm(forceStorageDelete = false): Promise<void> {
		if (forceStorageDelete) {
			this.alarmMayExistInStorage = true
		}
		if (!this.handshakeAlarmScheduled && !this.alarmMayExistInStorage) {
			return this.alarmChain
		}
		this.handshakeAlarmScheduled = false
		const seq = ++this.alarmOpSeq
		return this.enqueueAlarmOp(async () => {
			if (this.alarmOpSeq !== seq || !this.alarmMayExistInStorage) {
				return
			}
			try {
				await this.ctx.storage.deleteAlarm(UNGATED_ALARM_OPTIONS)
				if (this.alarmOpSeq === seq) {
					this.alarmMayExistInStorage = false
				}
			} catch (error) {
				logEvent('failed to clear relay alarm', {
					error: error instanceof Error ? error.message : String(error),
				})
			}
		})
	}

	private async reconcileHandshakeAlarm(
		closingSocket?: WebSocket,
		forceClearIfEmpty = false,
	): Promise<void> {
		if (this.closed || this.wasPaired || (this.initiator && this.acceptor)) {
			await this.clearHandshakeAlarm()
			return
		}

		if (this.ctx.getWebSockets().some((socket) => socket !== closingSocket && socket.readyState < 2)) {
			if (!this.handshakeAlarmScheduled) {
				await this.scheduleHandshakeAlarm()
			}
		} else {
			this.handshakeDeadlineAt = 0
			await this.clearHandshakeAlarm(forceClearIfEmpty)
		}
	}
}

export class Hbbs extends DurableObject<WorkerEnv> {
	private sessions = new Map<string, HbbsSession>()
	private pendingSockets = new Map<WebSocket, number>()
	private pendingOffers = new Map<string, { socket: WebSocket; offer: RelayOffer }>()
	private identitySigner = new PeerIdentitySigner()
	private expectedKeyRaw = ''
	private expectedKeyHash: Uint8Array | null = null
	private storedRelayKey = ''
	private storedRelayKeyHash: Uint8Array | null = null
	private storedRelayDomain = ''
	private origin = ''
	private cachedRelayUrlConfigured: string | undefined = undefined
	private cachedRelayUrlOrigin = ''
	private cachedRelayUrl: string | null = null
	// Kept in memory only; after hibernation it is re-derived from the stored
	// alarm so frequent wake-ups cannot keep postponing the heartbeat.
	private nextHeartbeatAt = 0
	// undefined = unknown (sync on first reconcile), null = cleared, number = scheduled timestamp.
	private scheduledAlarmAt: number | null | undefined = undefined
	private alarmReconciling = false
	private alarmReconcilePromise: Promise<void> | undefined
	private alarmReconcileDirty = false
	private alarmForceResync = false

	constructor(ctx: DurableObjectState, env: WorkerEnv) {
		super(ctx, env)

		// Production deployments with RELAY_KEY and HBBS_RELAY_URL configured as
		// Secrets/Vars avoid touching Durable Object storage on wakeup. When
		// either is omitted (first-run Web Setup or dev), hydrate stored setup
		// and/or request origin once during construction.
		const needOrigin = !env.HBBS_RELAY_URL?.trim()
		const needSetup = !env.RELAY_KEY?.trim() || needOrigin
		if (needSetup) {
			ctx.blockConcurrencyWhile(async () => {
				const keysToLoad = needOrigin
					? [ORIGIN_STORAGE_KEY, SETUP_STORAGE_KEY]
					: [SETUP_STORAGE_KEY]
				const loaded = await ctx.storage.get(keysToLoad)
				if (needOrigin) {
					const storedOrigin = loaded.get(ORIGIN_STORAGE_KEY)
					this.origin = typeof storedOrigin === 'string' ? storedOrigin : ''
				}
				const setup = asRecord(loaded.get(SETUP_STORAGE_KEY))
				if (setup && typeof setup.relayKey === 'string' && isValidRelayKey(setup.relayKey)) {
					this.storedRelayKey = setup.relayKey
					this.storedRelayKeyHash = sha256Sync(setup.relayKey)
				}
				if (setup && typeof setup.relayDomain === 'string') {
					const normalizedDomain = normalizeCustomDomain(setup.relayDomain)
					this.storedRelayDomain = normalizedDomain ?? ''
				}
			})
		}

		this.refreshKeyHash()
		const now = Date.now()

		for (const webSocket of ctx.getWebSockets()) {
			if (webSocket.readyState >= 2) {
				continue
			}
			const meta = readHbbsAttachment(webSocket)
			if (!meta) {
				// Older deployments did not attach metadata until registration.
				webSocket.serializeAttachment({
					kind: 'pending',
					connectedAt: now,
				} satisfies PendingSocketAttachment)
				this.pendingSockets.set(webSocket, now)
				continue
			}
			if (meta.offer && meta.offer.expiresAt > now) {
				this.pendingOffers.set(meta.offer.nonce, { socket: webSocket, offer: meta.offer })
			}
			if (meta.kind === 'pending') {
				this.pendingSockets.set(webSocket, meta.connectedAt)
				continue
			}

			if (meta.pk && meta.registeredAt === 0) {
				// Persist the normalized key without changing reconnect ordering.
				const stored = asRecord(webSocket.deserializeAttachment())
				if (stored && typeof stored.pk !== 'string') {
					webSocket.serializeAttachment({ ...stored, pk: meta.pk })
					logEvent('restored binary registration key')
				}
			}
			const existing = this.sessions.get(meta.id)
			if (!existing || existing.registeredAt <= meta.registeredAt) {
				if (existing) {
					this.deleteOffersForSocket(existing.socket)
					closeSocket(existing.socket, 4009, 'duplicate session')
				}
				this.sessions.set(meta.id, {
					ip: meta.ip,
					id: meta.id,
					uuid: meta.uuid,
					pk: meta.pk,
					registeredAt: meta.registeredAt,
					socket: webSocket,
				})
			} else {
				this.deleteOffersForSocket(webSocket)
				closeSocket(webSocket, 4009, 'duplicate session')
			}
		}
	}

	isConfigured(): boolean {
		return this.getActiveRelayKey() !== null
	}

	getRelayKeyHash(): Uint8Array | null {
		return this.getActiveRelayKey()?.hash ?? null
	}

	async initializeSetup(rawKey: string, rawDomain: string): Promise<SetupInitResult> {
		if (this.env.RELAY_KEY?.trim() || this.storedRelayKey) {
			return {
				ok: false,
				error: 'already_configured',
				message: 'Already configured',
			}
		}
		if (typeof rawKey !== 'string' || !isValidRelayKey(rawKey)) {
			return {
				ok: false,
				error: 'invalid_key',
				message: 'Key must be 20–256 characters, single-line, with no leading or trailing spaces',
			}
		}

		let normalizedDomain = ''
		if (typeof rawDomain === 'string' && rawDomain.trim() !== '') {
			const parsed = normalizeCustomDomain(rawDomain)
			if (!parsed) {
				return {
					ok: false,
					error: 'invalid_domain',
					message: 'Invalid domain name',
				}
			}
			normalizedDomain = parsed
		}

		return this.ctx.blockConcurrencyWhile(async () => {
			if (this.env.RELAY_KEY?.trim() || this.storedRelayKey) {
				return {
					ok: false as const,
					error: 'already_configured' as const,
					message: 'Already configured',
				}
			}
			const existing = asRecord(await this.ctx.storage.get(SETUP_STORAGE_KEY))
			if (existing && typeof existing.relayKey === 'string' && isValidRelayKey(existing.relayKey)) {
				this.storedRelayKey = existing.relayKey
				this.storedRelayKeyHash = sha256Sync(existing.relayKey)
				if (typeof existing.relayDomain === 'string') {
					this.storedRelayDomain = normalizeCustomDomain(existing.relayDomain) ?? ''
				}
				return {
					ok: false as const,
					error: 'already_configured' as const,
					message: 'Already configured',
				}
			}

			const record: StoredSetupConfig = {
				relayKey: rawKey,
				relayDomain: normalizedDomain,
				initializedAt: Date.now(),
			}
			await this.ctx.storage.put(SETUP_STORAGE_KEY, record)
			this.storedRelayKey = rawKey
			this.storedRelayKeyHash = sha256Sync(rawKey)
			this.storedRelayDomain = normalizedDomain
			this.cachedRelayUrlConfigured = undefined
			this.cachedRelayUrlOrigin = ''
			this.cachedRelayUrl = null
			logEvent('web setup completed', {
				hasCustomDomain: Boolean(normalizedDomain),
			})
			return {
				ok: true as const,
				domain: normalizedDomain,
			}
		})
	}

	async fetch(req: Request): Promise<Response> {
		if (!isWebSocketUpgrade(req)) {
			return upgradeRequiredResponse()
		}
		if (this.countPendingSockets() >= this.maxPendingConnections) {
			return new Response('Too many pending connections', { status: 503 })
		}

		if (!this.env.HBBS_RELAY_URL?.trim()) {
			const requestOrigin = new URL(req.url).origin
			if (this.origin !== requestOrigin) {
				this.origin = requestOrigin
				this.ctx.waitUntil(
					this.ctx.storage.put(ORIGIN_STORAGE_KEY, this.origin, UNGATED_PUT_OPTIONS).catch((error) => {
						logEvent('failed to persist rendezvous origin', {
							error: error instanceof Error ? error.message : String(error),
						})
					}),
				)
			}
		}

		const now = Date.now()
		const webSocketPair = new WebSocketPair()
		const [client, server] = Object.values(webSocketPair)
		this.ctx.acceptWebSocket(server)
		server.serializeAttachment({
			kind: 'pending',
			connectedAt: now,
		} satisfies PendingSocketAttachment)
		this.pendingSockets.set(server, now)
		if (this.alarmReconciling
			|| typeof this.scheduledAlarmAt !== 'number'
			|| this.scheduledAlarmAt > now + PENDING_CONNECTION_TIMEOUT_MS) {
			this.ctx.waitUntil(this.reconcileAlarmSafely('schedule'))
		}

		return new Response(null, {
			status: 101,
			webSocket: client,
		})
	}

	webSocketMessage(ws: WebSocket, message: RelayMessage): void | Promise<void> {
		if (!(message instanceof ArrayBuffer)) {
			this.removeSocketState(ws)
			closeSocket(ws, 1003, 'binary rendezvous messages required')
			return this.reconcileAlarmSafely('reconcile')
		}
		if (message.byteLength > MAX_RENDEZVOUS_MESSAGE_BYTES) {
			this.removeSocketState(ws)
			closeSocket(ws, 1009, 'rendezvous message is too large')
			return this.reconcileAlarmSafely('reconcile')
		}
		// Empty frames are heartbeats (or the client's echo of ours).
		if (message.byteLength === 0) {
			return
		}

		let msg: rendezvous.RendezvousMessage
		try {
			msg = rendezvous.RendezvousMessage.fromBinary(new Uint8Array(message))
		} catch (error) {
			logEvent('invalid rendezvous message', {
				error: error instanceof Error ? error.message : String(error),
			})
			this.removeSocketState(ws)
			closeSocket(ws, 1003, 'invalid rendezvous message')
			return this.reconcileAlarmSafely('reconcile')
		}

		switch (msg.union?.oneofKind) {
			case 'registerPk':
				this.handleRegisterPk(msg.union.registerPk, ws)
				// Reconcile both successful registrations (need heartbeats) and
				// rejected registrations (clear any pending-only alarm).
				return this.reconcileAlarmSafely('reconcile')
			case 'registerPeer':
				this.handleRegisterPeer(msg.union.registerPeer, ws)
				return
			case 'onlineRequest':
				this.handleOnlineRequest(msg.union.onlineRequest, ws)
				return
			case 'punchHoleRequest':
				return this.handlePunchHoleRequest(msg.union.punchHoleRequest, ws)
			case 'relayResponse':
				this.handleRelayResponse(msg.union.relayResponse)
				return
			default:
				// Clients also send messages this worker does not implement
				// (HealthCheck, TestNatRequest, SoftwareUpdate, ...). Closing the
				// socket for those turns into a reconnect loop on the client, which
				// is what the original hbbs avoids by ignoring them as well.
				logEvent('ignored rendezvous message', {
					type: msg.union?.oneofKind ?? 'empty',
				})
		}
	}

	async webSocketClose(
		ws: WebSocket,
		_code: number,
		_reason: string,
		_wasClean: boolean,
	): Promise<void> {
		this.removeSocketState(ws, true)
		await this.reconcileAlarmSafely('reconcile')
	}

	async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
		logEvent('rendezvous websocket error', {
			error: error instanceof Error ? error.message : String(error),
		})
		this.removeSocketState(ws, true)
		closeSocket(ws, 1011, 'rendezvous socket error')
		await this.reconcileAlarmSafely('reconcile')
	}

	async alarm(): Promise<void> {
		// The runtime consumed the alarm; force reconcileAlarm() to persist the next one.
		this.scheduledAlarmAt = undefined
		this.alarmForceResync = true
		const now = Date.now()
		for (const [socket, connectedAt] of this.pendingSockets) {
			if (socket.readyState >= 2) {
				this.pendingSockets.delete(socket)
				this.deleteOffersForSocket(socket)
				continue
			}
			if (connectedAt + PENDING_CONNECTION_TIMEOUT_MS <= now) {
				this.pendingSockets.delete(socket)
				this.deleteOffersForSocket(socket)
				closeSocket(socket, 4004, 'registration timeout')
			}
		}

		for (const [nonce, entry] of this.pendingOffers) {
			if (entry.offer.expiresAt <= now || !isOpen(entry.socket)) {
				this.pendingOffers.delete(nonce)
			}
		}

		// nextHeartbeatAt is 0 after hibernation; the alarm only fires when
		// something is due, so sending a slightly early heartbeat is harmless.
		if (now >= this.nextHeartbeatAt) {
			this.sendHeartbeats()
			this.nextHeartbeatAt = now + HBBS_HEARTBEAT_INTERVAL_MS
		}
		await this.reconcileAlarm()
	}

	sendRendezvous(data: RendezvousPayload, socket: WebSocket | undefined): boolean {
		if (!socket) {
			return false
		}
		if (socket.readyState !== 1) {
			if (socket.readyState >= 2) {
				this.removeSocketState(socket)
			}
			return false
		}

		const keys = Object.keys(data)
		if (keys.length !== 1) {
			return false
		}
		const [type] = keys as [keyof RendezvousPayload]
		const msg = {
			union: {
				oneofKind: type,
				...data,
			},
		} as rendezvous.RendezvousMessage

		try {
			socket.send(rendezvous.RendezvousMessage.toBinary(msg))
			return true
		} catch (error) {
			logEvent('rendezvous send failed', {
				error: error instanceof Error ? error.message : String(error),
			})
			this.removeSocketState(socket)
			closeSocket(socket, 1011, 'rendezvous send failed')
			return false
		}
	}

	// RustDesk clients send RelayResponse, PunchHoleRequest and OnlineRequest on
	// short-lived connections of their own, never on the registered long-lived
	// one, so none of these handlers may require a registered socket.
	handleRelayResponse(res: rendezvous.RelayResponse): void {
		// The controlled client replies over a fresh WebSocket. Match its opaque
		// address to one live request, including after the DO has hibernated.
		const refuseReason = res.refuseReason.trim().slice(0, 256)
		if (res.socketAddr.byteLength !== 18 || res.union.oneofKind !== 'id') {
			return
		}
		if (!refuseReason && !RELAY_UUID_PATTERN.test(res.uuid)) {
			return
		}
		const nonce = bytesToBase64(res.socketAddr)
		const entry = this.pendingOffers.get(nonce)
		if (!entry) {
			return
		}

		const { socket: controller, offer } = entry
		if (offer.expiresAt <= Date.now() || !isOpen(controller)) {
			this.pendingOffers.delete(nonce)
			return
		}
		if (offer.targetId !== res.union.id) {
			return
		}

		// Consume exactly once. Never send a client to a peer-supplied host.
		this.pendingOffers.delete(nonce)
		const state = readHbbsAttachment(controller)
		if (state?.offer) {
			controller.serializeAttachment(stripOffer(state))
		}

		if (refuseReason) {
			this.sendRendezvous({
				relayResponse: rendezvous.RelayResponse.create({
					socketAddr: res.socketAddr,
					refuseReason,
					version: res.version.slice(0, 32),
					feedback: res.feedback,
				}),
			}, controller)
			logEvent('relay offer refused')
			return
		}

		if (res.relayServer !== offer.relayServer) {
			logEvent('relay override conflicts with allocated session')
			this.sendPunchFailure(
				controller,
				'Clear the Relay Server override on the remote device',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		this.sendRendezvous({
			relayResponse: rendezvous.RelayResponse.create({
				socketAddr: res.socketAddr,
				uuid: res.uuid,
				relayServer: offer.relayServer,
				version: res.version.slice(0, 32),
				feedback: res.feedback,
				union: offer.signedPk
					? { oneofKind: 'pk', pk: offer.signedPk }
					: { oneofKind: undefined },
			}),
		}, controller)
		logEvent('relay offer confirmed')
	}

	handleRegisterPeer(req: rendezvous.RegisterPeer, socket: WebSocket): void {
		const session = this.getSessionForSocket(socket, req.id.trim())
		this.sendRendezvous({
			registerPeerResponse: rendezvous.RegisterPeerResponse.create({
				requestPk: !session?.pk,
			}),
		}, socket)
	}

	handlePunchHoleRequest(req: rendezvous.PunchHoleRequest, socket: WebSocket): void | Promise<void> {
		const requester = this.getSessionForSocket(socket)

		const activeKey = this.getActiveRelayKey()
		if (!activeKey) {
			logEvent('rendezvous rejected because RELAY_KEY is not configured')
			this.sendPunchFailure(
				socket,
				'license mismatch',
				rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
			)
			return
		}
		const { raw: relayKey, hash: expectedKeyHash } = activeKey
		if (!timingSafeSecretEqualSync(req.licenceKey, expectedKeyHash)) {
			logEvent('rendezvous authentication failed')
			this.sendPunchFailure(
				socket,
				'license mismatch',
				rendezvous.PunchHoleResponse_Failure.LICENSE_MISMATCH,
			)
			return
		}

		const targetId = req.id.trim()
		if (!isValidPeerId(targetId) || targetId === requester?.id) {
			this.sendPunchFailure(socket, 'invalid target', rendezvous.PunchHoleResponse_Failure.ID_NOT_EXIST)
			return
		}

		const onlineSession = this.sessions.get(targetId)
		if (!onlineSession || !isOpen(onlineSession.socket)) {
			if (onlineSession && !isOpen(onlineSession.socket)) {
				this.evictClosedSession(targetId, onlineSession)
			}
			this.sendPunchFailure(socket, 'target not online', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		const relayUrl = this.getRelayBaseUrl()
		if (!relayUrl) {
			this.sendPunchFailure(socket, 'relay unavailable', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		// RustDesk 1.5.5 ignores an unsolicited RequestRelay for an unknown
		// session URL. Send a forced PunchHole so the target chooses the UUID
		// and returns the relay it will actually join.
		const keyPriv = this.env.KEY_PRIV?.trim()
		if (!keyPriv) {
			this.finishPunchHoleOffer(socket, targetId, onlineSession, relayUrl, undefined)
			return
		}

		if (!onlineSession.pk) {
			// Ask the registered socket for its key. RustDesk retries the
			// punch automatically, so let that retry use the fresh record.
			const now = Date.now()
			if (!onlineSession.keyRefreshAt || now - onlineSession.keyRefreshAt > RELAY_OFFER_TTL_MS) {
				onlineSession.keyRefreshAt = now
				logEvent('requesting fresh peer registration')
				const requested = this.sendRendezvous({
					registerPeerResponse: rendezvous.RegisterPeerResponse.create({ requestPk: true }),
				}, onlineSession.socket)
				if (!requested) {
					this.sendPunchFailure(socket, 'target connection closed', rendezvous.PunchHoleResponse_Failure.OFFLINE)
				}
				return
			}
			this.sendPunchFailure(socket, 'Remote device has not supplied a valid public key',
				rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		const cachedSignedPk = this.identitySigner.getCached(targetId, onlineSession.pk, keyPriv, relayKey)
		if (cachedSignedPk !== undefined) {
			this.finishPunchHoleOffer(socket, targetId, onlineSession, relayUrl, cachedSignedPk)
			return
		}

		return this.signAndFinishPunchHoleOffer(socket, targetId, onlineSession, relayUrl, keyPriv, relayKey)
	}

	private async signAndFinishPunchHoleOffer(
		socket: WebSocket,
		targetId: string,
		onlineSession: HbbsSession,
		relayUrl: string,
		keyPriv: string,
		relayKey: string,
	): Promise<void> {
		let signedPk: Uint8Array
		try {
			signedPk = await this.identitySigner.sign(targetId, onlineSession.pk, keyPriv, relayKey)
		} catch {
			logEvent('peer identity signing failed')
			this.sendPunchFailure(
				socket,
				'Unable to verify server signing key',
				rendezvous.PunchHoleResponse_Failure.OFFLINE,
			)
			return
		}
		this.finishPunchHoleOffer(socket, targetId, onlineSession, relayUrl, signedPk)
	}

	private finishPunchHoleOffer(
		socket: WebSocket,
		targetId: string,
		onlineSession: HbbsSession,
		relayUrl: string,
		signedPk: Uint8Array | undefined,
	): void {
		const state = readHbbsAttachment(socket)
		if (!state || !isOpen(socket)) {
			return
		}
		if (this.sessions.get(targetId) !== onlineSession || !isOpen(onlineSession.socket)) {
			if (this.sessions.get(targetId) === onlineSession && !isOpen(onlineSession.socket)) {
				this.evictClosedSession(targetId, onlineSession)
			}
			this.sendPunchFailure(socket, 'target connection changed', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}

		// The address is echoed verbatim. Use RustDesk's 18-byte IPv6 form
		// with a documentation prefix, 111 random bits, and a guaranteed
		// non-zero port (>= 1024), never a real IP.
		const socketAddr = crypto.getRandomValues(new Uint8Array(18))
		socketAddr.set([0x20, 0x01, 0x0d, 0xb8])
		socketAddr[16] |= 0x04
		const hbbrObjId = this.env.HBBR.newUniqueId()
		const relayServer = `${relayUrl}/ws/relay/${hbbrObjId.toString()}`
		const offer: RelayOffer = {
			nonce: bytesToBase64(socketAddr),
			targetId,
			relayServer,
			expiresAt: Date.now() + RELAY_OFFER_TTL_MS,
			signedPk,
		}
		const baseState = stripOffer(state)
		try {
			socket.serializeAttachment({ ...baseState, offer })
		} catch (error) {
			logEvent('failed to persist relay offer', {
				error: error instanceof Error ? error.message : String(error),
			})
			this.sendPunchFailure(socket, 'relay unavailable', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}
		// A retry on the same controller socket supersedes its old offer.
		if (state.offer) {
			this.pendingOffers.delete(state.offer.nonce)
		}
		this.pendingOffers.set(offer.nonce, { socket, offer })
		const sent = this.sendRendezvous({
			punchHole: rendezvous.PunchHole.create({ socketAddr, relayServer, forceRelay: true }),
		}, onlineSession.socket)
		if (!sent) {
			this.pendingOffers.delete(offer.nonce)
			socket.serializeAttachment(baseState)
			this.sendPunchFailure(socket, 'target connection closed', rendezvous.PunchHoleResponse_Failure.OFFLINE)
			return
		}
		logEvent('forced relay offered')

		// Only pre-warm HBBR from HBBS when RELAY_LOCATION_HINT is explicitly
		// pinned. Otherwise, let the controlled peer instantiate HBBR directly
		// at its nearest DO-capable edge PoP when it dials /ws/relay/:session.
		const relayHint = readOptionalLocationHint(this.env.RELAY_LOCATION_HINT)
		if (relayHint) {
			const hbbr = this.env.HBBR.get(hbbrObjId, { locationHint: relayHint })
			this.ctx.waitUntil(hbbr.warmup().catch(() => logEvent('relay warmup failed')))
		}
	}

	/** Returns true when the socket ended up registered. */
	handleRegisterPk(req: rendezvous.RegisterPk, socket: WebSocket): boolean {
		const peerId = req.id.trim()
		if (!isValidPeerId(peerId)) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.INVALID_ID_FORMAT)
			this.removeSocketState(socket)
			closeSocket(socket, 4004, 'invalid peer id')
			return false
		}
		if (req.uuid.byteLength > MAX_PEER_UUID_BYTES) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.INVALID_ID_FORMAT)
			this.removeSocketState(socket)
			closeSocket(socket, 4004, 'invalid peer uuid')
			return false
		}
		const peerUuid = decodePeerUuid(req.uuid)
		const peerPk = registrationKey(req.pk)

		let currentForId = this.sessions.get(peerId)
		if (currentForId && !isOpen(currentForId.socket)) {
			this.evictClosedSession(peerId, currentForId)
			currentForId = undefined
		}
		if (currentForId && !identityMatches(currentForId, peerUuid, req.uuid)) {
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.UUID_MISMATCH)
			this.removeSocketState(socket)
			closeSocket(socket, 4004, 'peer identity mismatch')
			return false
		}

		const maxSessions = readPositiveInteger(
			this.env.MAX_SESSIONS,
			100,
			1,
			10_000,
		)
		if (!currentForId && this.sessions.size >= maxSessions) {
			this.pruneClosedSessions()
			if (this.sessions.size >= maxSessions) {
				logEvent('registration rejected because session table is full', { maxSessions })
				this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.SERVER_ERROR)
				this.removeSocketState(socket)
				closeSocket(socket, 4003, 'server full')
				return false
			}
		}

		// Read previous attachment and persist the new session attachment BEFORE
		// mutating in-memory maps or replacing an existing socket so a storage/
		// attachment error can never leave a zombie socket behind.
		const previousMeta = readHbbsAttachment(socket)
		const registeredAt = Date.now()
		const attachment: SessionSocketAttachment = {
			kind: 'session',
			ip: '',
			id: peerId,
			uuid: peerUuid,
			pk: peerPk,
			registeredAt,
		}
		try {
			socket.serializeAttachment(attachment)
		} catch (error) {
			logEvent('failed to persist registration attachment', {
				error: error instanceof Error ? error.message : String(error),
			})
			this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.SERVER_ERROR)
			this.removeSocketState(socket)
			closeSocket(socket, 1011, 'registration failed')
			return false
		}

		if (currentForId && currentForId.socket !== socket) {
			this.deleteOffersForSocket(currentForId.socket)
			closeSocket(currentForId.socket, 4009, 'replaced by reconnect')
		}

		// Remove any previous ID or pending state owned by this same WebSocket.
		if (previousMeta?.kind === 'session' && previousMeta.id !== peerId) {
			const previousSession = this.sessions.get(previousMeta.id)
			if (previousSession?.socket === socket) {
				this.sessions.delete(previousMeta.id)
			}
		}
		if (previousMeta?.offer) {
			this.pendingOffers.delete(previousMeta.offer.nonce)
		}
		this.pendingSockets.delete(socket)

		this.sessions.set(peerId, {
			...attachment,
			socket,
		})

		if (!this.sendRegisterResponse(socket, rendezvous.RegisterPkResponse_Result.OK)) {
			const current = this.sessions.get(peerId)
			if (current?.socket === socket) {
				this.sessions.delete(peerId)
			}
			closeSocket(socket, 1011, 'registration response failed')
			return false
		}
		return true
	}

	handleOnlineRequest(req: rendezvous.OnlineRequest, socket: WebSocket): void {
		const peers = req.peers.length > MAX_ONLINE_QUERY_PEERS
			? req.peers.slice(0, MAX_ONLINE_QUERY_PEERS)
			: req.peers
		const states = packOnlineStates(
			peers,
			(peerId) => {
				const session = this.sessions.get(peerId)
				if (!session) {
					return false
				}
				if (!isOpen(session.socket)) {
					this.evictClosedSession(peerId, session)
					return false
				}
				return true
			},
		)
		this.sendRendezvous({
			onlineResponse: rendezvous.OnlineResponse.create({ states }),
		}, socket)
	}

	private getActiveRelayKey(): { raw: string; hash: Uint8Array } | null {
		const envHash = this.refreshKeyHash()
		if (envHash && this.expectedKeyRaw) {
			return { raw: this.expectedKeyRaw, hash: envHash }
		}
		if (this.storedRelayKey && this.storedRelayKeyHash) {
			return { raw: this.storedRelayKey, hash: this.storedRelayKeyHash }
		}
		return null
	}

	private refreshKeyHash(): Uint8Array | null {
		const relayKey = this.env.RELAY_KEY?.trim() ?? ''
		if (!relayKey) {
			this.expectedKeyRaw = ''
			this.expectedKeyHash = null
			return null
		}
		if (relayKey !== this.expectedKeyRaw || !this.expectedKeyHash) {
			this.expectedKeyRaw = relayKey
			this.expectedKeyHash = sha256Sync(relayKey)
		}
		return this.expectedKeyHash
	}

	private sendRegisterResponse(
		socket: WebSocket,
		result: rendezvous.RegisterPkResponse_Result,
	): boolean {
		return this.sendRendezvous({
			registerPkResponse: rendezvous.RegisterPkResponse.create({
				result,
				keepAlive: HBBS_KEEP_ALIVE_SECONDS,
			}),
		}, socket)
	}

	private sendPunchFailure(
		socket: WebSocket,
		message: string,
		failure: rendezvous.PunchHoleResponse_Failure,
	): boolean {
		return this.sendRendezvous({
			punchHoleResponse: rendezvous.PunchHoleResponse.create({
				failure,
				otherFailure: message,
			}),
		}, socket)
	}

	private getSessionForSocket(socket: WebSocket, expectedId?: string): HbbsSession | undefined {
		const meta = readHbbsAttachment(socket)
		if (meta?.kind !== 'session') {
			return undefined
		}
		if (expectedId && meta.id !== expectedId) {
			return undefined
		}
		const session = this.sessions.get(meta.id)
		return session?.socket === socket ? session : undefined
	}

	private removeSocketState(ws: WebSocket, logSessionClose = false): void {
		this.pendingSockets.delete(ws)
		const meta = readHbbsAttachment(ws)
		if (meta?.offer) {
			const entry = this.pendingOffers.get(meta.offer.nonce)
			if (entry?.socket === ws) {
				this.pendingOffers.delete(meta.offer.nonce)
			}
		}
		if (meta?.kind === 'session') {
			const current = this.sessions.get(meta.id)
			if (current?.socket === ws) {
				this.sessions.delete(meta.id)
				if (logSessionClose) {
					logEvent('rendezvous client closed', { id: meta.id })
				}
			}
		}
	}

	private deleteOffersForSocket(ws: WebSocket): void {
		const meta = readHbbsAttachment(ws)
		if (meta?.offer) {
			const entry = this.pendingOffers.get(meta.offer.nonce)
			if (entry?.socket === ws) {
				this.pendingOffers.delete(meta.offer.nonce)
			}
		}
	}

	private evictClosedSession(id: string, session: HbbsSession): void {
		this.sessions.delete(id)
		this.deleteOffersForSocket(session.socket)
	}

	private getRelayBaseUrl(): string | null {
		const configured = this.env.HBBS_RELAY_URL?.trim()
			|| (this.storedRelayDomain ? `wss://${this.storedRelayDomain}` : undefined)
		if (configured !== this.cachedRelayUrlConfigured || this.origin !== this.cachedRelayUrlOrigin) {
			this.cachedRelayUrlConfigured = configured
			this.cachedRelayUrlOrigin = this.origin
			this.cachedRelayUrl = normalizeRelayBaseUrl(configured, this.origin)
		}
		return this.cachedRelayUrl
	}

	private pruneClosedSessions(): void {
		for (const [id, session] of this.sessions) {
			if (!isOpen(session.socket)) {
				this.evictClosedSession(id, session)
			}
		}
	}

	private countPendingSockets(): number {
		if (this.pendingSockets.size >= this.maxPendingConnections) {
			for (const socket of this.pendingSockets.keys()) {
				if (socket.readyState >= 2) {
					this.pendingSockets.delete(socket)
					this.deleteOffersForSocket(socket)
				}
			}
		}
		return this.pendingSockets.size
	}

	private get maxPendingConnections(): number {
		return readPositiveInteger(
			this.env.MAX_PENDING_CONNECTIONS,
			DEFAULT_MAX_PENDING_CONNECTIONS,
			16,
			10_000,
		)
	}

	private sendHeartbeats(): void {
		for (const [id, session] of this.sessions) {
			if (!isOpen(session.socket)) {
				this.evictClosedSession(id, session)
				continue
			}
			try {
				session.socket.send(HEARTBEAT_FRAME)
			} catch {
				this.evictClosedSession(id, session)
				closeSocket(session.socket, 1011, 'heartbeat failed')
			}
		}
	}

	private hasOpenSessions(): boolean {
		for (const session of this.sessions.values()) {
			if (isOpen(session.socket)) {
				return true
			}
		}
		return false
	}

	private reconcileAlarmSafely(action: string): Promise<void> {
		return this.reconcileAlarm().catch((error) => {
			logEvent(`failed to ${action} rendezvous alarm`, {
				error: error instanceof Error ? error.message : String(error),
			})
		})
	}

	/**
	 * One alarm drives both pending-registration timeouts and heartbeats; it
	 * is set to whichever is due first, or cleared when nothing is connected.
	 * Concurrent callers coalesce into a single serialized loop so storage
	 * calls can never interleave out of order or resurrect an alarm on an
	 * empty Durable Object.
	 */
	private reconcileAlarm(): Promise<void> {
		if (this.alarmReconciling) {
			this.alarmReconcileDirty = true
			return this.alarmReconcilePromise ?? Promise.resolve()
		}
		this.alarmReconciling = true
		const promise = this.runReconcileAlarmLoop()
		if (this.alarmReconciling) {
			this.alarmReconcilePromise = promise
		}
		return promise
	}

	private async runReconcileAlarmLoop(): Promise<void> {
		try {
			do {
				this.alarmReconcileDirty = false
				if (this.alarmForceResync) {
					this.alarmForceResync = false
					this.scheduledAlarmAt = undefined
				}

				if (this.hasOpenSessions() && this.nextHeartbeatAt === 0) {
					let stored: number | null
					if (this.scheduledAlarmAt !== undefined) {
						stored = this.scheduledAlarmAt
					} else {
						stored = await this.ctx.storage.getAlarm(UNGATED_GET_ALARM_OPTIONS)
						if (this.scheduledAlarmAt === undefined) {
							this.scheduledAlarmAt = stored
						}
					}
					const now = Date.now()
					if (this.hasOpenSessions() && this.nextHeartbeatAt === 0) {
						this.nextHeartbeatAt = stored !== null && stored > now
							? Math.min(stored, now + HBBS_HEARTBEAT_INTERVAL_MS)
							: now + HBBS_HEARTBEAT_INTERVAL_MS
					}
				}

				let next: number | undefined
				for (const [socket, connectedAt] of this.pendingSockets) {
					if (socket.readyState >= 2) {
						this.pendingSockets.delete(socket)
						this.deleteOffersForSocket(socket)
						continue
					}
					const deadline = connectedAt + PENDING_CONNECTION_TIMEOUT_MS
					if (next === undefined || deadline < next) {
						next = deadline
					}
				}

				if (this.hasOpenSessions()) {
					if (next === undefined || this.nextHeartbeatAt < next) {
						next = this.nextHeartbeatAt
					}
				} else {
					this.nextHeartbeatAt = 0
				}

				try {
					if (next === undefined) {
						if (this.scheduledAlarmAt !== null) {
							await this.ctx.storage.deleteAlarm(UNGATED_ALARM_OPTIONS)
							this.scheduledAlarmAt = null
						}
					} else if (this.scheduledAlarmAt !== next) {
						await this.ctx.storage.setAlarm(next, UNGATED_ALARM_OPTIONS)
						this.scheduledAlarmAt = next
					}
				} catch (error) {
					this.scheduledAlarmAt = undefined
					throw error
				}
			} while (this.alarmReconcileDirty)
		} finally {
			this.alarmReconciling = false
			this.alarmReconcilePromise = undefined
		}
	}
}
