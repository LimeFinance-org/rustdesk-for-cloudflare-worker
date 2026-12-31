import { IdPk } from './hbbs-message'

function decode(value: string): Uint8Array<ArrayBuffer> {
	return Uint8Array.from(atob(value.trim()), c => c.charCodeAt(0))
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
	const stored = decode(serverSecret.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''))
	let der = stored
	if (stored.length === 32 || stored.length === 64) {
		// RFC 8410 PrivateKeyInfo for Ed25519, followed by the 32-byte seed.
		const prefix = [
			0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
			0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
		]
		der = new Uint8Array([...prefix, ...stored.subarray(0, 32)])
	}
	const privateKey = await crypto.subtle.importKey('pkcs8', der, 'Ed25519', false, ['sign'])
	const publicKey = await crypto.subtle.importKey('raw', decode(serverKey), 'Ed25519', false, ['verify'])
	const message = new Uint8Array(IdPk.toBinary(IdPk.create({ id, pk })))
	const signature = await crypto.subtle.sign('Ed25519', privateKey, message)
	if (!await crypto.subtle.verify('Ed25519', publicKey, signature, message)) {
		throw new Error('server signing key does not match the configured client key')
	}
	return new Uint8Array([...new Uint8Array(signature), ...message])
}
