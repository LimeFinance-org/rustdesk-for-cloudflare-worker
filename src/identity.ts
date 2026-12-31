import { BinaryWriter, WireType } from '@protobuf-ts/runtime'

const ED25519_PKCS8_PREFIX = new Uint8Array([
	0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
	0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
])
const KEY_PROBE_MESSAGE = new Uint8Array([0x72, 0x75, 0x73, 0x74, 0x64, 0x65, 0x73, 0x6b])
const MAX_SIGNED_IDENTITY_CACHE = 1024

function decode(value: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(value.trim()), c => c.charCodeAt(0))
}

/**
 * Encode hbb.IdPk (string id = 1; bytes pk = 2;) directly without pulling the
 * 11k-line generated hbbs-message.ts module into the Worker bundle.
 */
function encodeIdPk(id: string, pk: Uint8Array): Uint8Array<ArrayBuffer> {
	const writer = new BinaryWriter()
	if (id !== '') {
		writer.tag(1, WireType.LengthDelimited).string(id)
	}
	if (pk.length) {
		writer.tag(2, WireType.LengthDelimited).bytes(pk)
	}
	return new Uint8Array(writer.finish())
}

async function importVerifiedSigningKey(
	serverSecret: string,
	serverKey: string,
): Promise<CryptoKey> {
	const stored = decode(serverSecret.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''))
	let der: Uint8Array<ArrayBuffer> = stored
	if (stored.length === 32 || stored.length === 64) {
		// RFC 8410 PrivateKeyInfo for Ed25519, followed by the 32-byte seed.
		der = new Uint8Array(ED25519_PKCS8_PREFIX.length + 32)
		der.set(ED25519_PKCS8_PREFIX, 0)
		der.set(stored.subarray(0, 32), ED25519_PKCS8_PREFIX.length)
	}
	const [privateKey, publicKey] = await Promise.all([
		crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign']),
		crypto.subtle.importKey('raw', decode(serverKey), 'Ed25519', false, ['verify']),
	])
	const probeSig = await crypto.subtle.sign('Ed25519', privateKey, KEY_PROBE_MESSAGE)
	if (!await crypto.subtle.verify('Ed25519', publicKey, probeSig, KEY_PROBE_MESSAGE)) {
		throw new Error('server signing key does not match the configured client key')
	}
	return privateKey
}

async function signWithKey(
	id: string,
	registeredPk: string,
	privateKey: CryptoKey,
): Promise<Uint8Array> {
	const pk = decode(registeredPk)
	if (pk.byteLength !== 32) {
		throw new Error('invalid registration key')
	}
	const message = encodeIdPk(id, pk)
	const signature = new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, message))
	const signed = new Uint8Array(signature.byteLength + message.byteLength)
	signed.set(signature, 0)
	signed.set(message, signature.byteLength)
	return signed
}

/**
 * Per-DO signer that imports and verifies the Ed25519 keypair once, reuses the
 * verified private key, and caches signed peer identities scoped to the active
 * (serverSecret, serverKey) pair.
 */
export class PeerIdentitySigner {
	private keyPromise: Promise<CryptoKey> | undefined
	private serverSecret = ''
	private serverKey = ''
	private signedCache = new Map<string, Uint8Array>()

	getCached(
		id: string,
		registeredPk: string,
		serverSecret: string,
		serverKey: string,
	): Uint8Array | undefined {
		if (!this.keyPromise || this.serverSecret !== serverSecret || this.serverKey !== serverKey) {
			return undefined
		}
		const cacheKey = `${registeredPk}\0${id}`
		const cached = this.signedCache.get(cacheKey)
		if (cached !== undefined) {
			this.signedCache.delete(cacheKey)
			this.signedCache.set(cacheKey, cached)
		}
		return cached
	}

	async sign(
		id: string,
		registeredPk: string,
		serverSecret: string,
		serverKey: string,
	): Promise<Uint8Array> {
		const cached = this.getCached(id, registeredPk, serverSecret, serverKey)
		if (cached !== undefined) {
			return cached
		}

		if (!this.keyPromise || this.serverSecret !== serverSecret || this.serverKey !== serverKey) {
			this.serverSecret = serverSecret
			this.serverKey = serverKey
			this.signedCache.clear()
			const pending = importVerifiedSigningKey(serverSecret, serverKey).catch((error) => {
				if (this.keyPromise === pending) {
					this.keyPromise = undefined
					this.signedCache.clear()
				}
				throw error
			})
			this.keyPromise = pending
		}

		const activeKeyPromise = this.keyPromise
		const privateKey = await activeKeyPromise
		const signed = await signWithKey(id, registeredPk, privateKey)
		if (this.keyPromise === activeKeyPromise) {
			const cacheKey = `${registeredPk}\0${id}`
			if (this.signedCache.has(cacheKey)) {
				this.signedCache.delete(cacheKey)
			} else if (this.signedCache.size >= MAX_SIGNED_IDENTITY_CACHE) {
				const oldestKey = this.signedCache.keys().next().value
				if (oldestKey !== undefined) {
					this.signedCache.delete(oldestKey)
				}
			}
			this.signedCache.set(cacheKey, signed)
		}
		return signed
	}
}

// RustDesk expects an Ed25519 signature followed by the serialized IdPk.
// Existing RustDesk server secrets can be a sodium seed/keypair or PKCS#8.
export async function signPeerIdentity(
	id: string, registeredPk: string, serverSecret: string, serverKey: string,
): Promise<Uint8Array> {
	const pk = decode(registeredPk)
	if (pk.byteLength !== 32) {
		throw new Error('invalid registration key')
	}
	const privateKey = await importVerifiedSigningKey(serverSecret, serverKey)
	return signWithKey(id, registeredPk, privateKey)
}
