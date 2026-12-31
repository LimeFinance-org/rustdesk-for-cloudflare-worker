import { describe, expect, it } from 'vitest'
import { IdPk } from '../src/hbbs-message'
import { PeerIdentitySigner, signPeerIdentity } from '../src/identity'
import { bytesToBase64 } from '../src/protocol-utils'

describe('signed relay identities', () => {
	it('signs the registered IdPk using an Ed25519 seed, keypair or PKCS#8', async () => {
		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer)
		const der = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey) as ArrayBuffer)
		const seed = der.slice(-32)
		const peerPk = crypto.getRandomValues(new Uint8Array(32))
		for (const secret of [seed, new Uint8Array([...seed, ...serverPk]), der]) {
			const result = await signPeerIdentity(
				'device-a', bytesToBase64(peerPk), bytesToBase64(secret), bytesToBase64(serverPk),
			)
			const signature = result.slice(0, 64)
			const message = result.slice(64)
			expect(await crypto.subtle.verify('Ed25519', keys.publicKey, signature, message)).toBe(true)
			expect(IdPk.fromBinary(message)).toMatchObject({ id: 'device-a', pk: peerPk })
		}
	})

	it('rejects a signing key that does not match the configured client key', async () => {
		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer)
		const other = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
		await expect(signPeerIdentity('device-a', other, other, bytesToBase64(serverPk)))
			.rejects.toThrow('does not match')
	})

	it('caches verified signing keys in PeerIdentitySigner and encodes arbitrary IdPk values identically', async () => {
		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer))
		const der = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey) as ArrayBuffer))
		const signer = new PeerIdentitySigner()

		// Failed verification should not poison subsequent valid calls.
		const wrongSecret = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
		const peerPkA = crypto.getRandomValues(new Uint8Array(32))
		await expect(signer.sign('device-a', bytesToBase64(peerPkA), wrongSecret, serverPk))
			.rejects.toThrow('does not match')

		for (const id of ['device-a', '设备-β', '']) {
			const peerPk = crypto.getRandomValues(new Uint8Array(32))
			const signed = await signer.sign(id, bytesToBase64(peerPk), der, serverPk)
			const signature = signed.slice(0, 64)
			const message = signed.slice(64)
			expect(await crypto.subtle.verify('Ed25519', keys.publicKey, signature, message)).toBe(true)
			expect(IdPk.fromBinary(message)).toMatchObject({ id, pk: peerPk })
		}

		// A concurrently rejected verification must not clear a newer valid keyPromise.
		const peerPk = crypto.getRandomValues(new Uint8Array(32))
		const badCall = signer.sign('device-a', bytesToBase64(peerPk), wrongSecret, serverPk)
		const goodCall = signer.sign('device-a', bytesToBase64(peerPk), der, serverPk)
		await expect(badCall).rejects.toThrow('does not match')
		const goodSigned = await goodCall
		expect(await crypto.subtle.verify('Ed25519', keys.publicKey, goodSigned.slice(0, 64), goodSigned.slice(64))).toBe(true)
	})

	it('caches signed peer identities per (serverSecret, serverKey) and invalidates on key rotation', async () => {
		const keys1 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys1.publicKey) as ArrayBuffer))
		const der1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys1.privateKey) as ArrayBuffer))

		const keys2 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys2.publicKey) as ArrayBuffer))
		const der2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys2.privateKey) as ArrayBuffer))

		const peerPkA = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
		const peerPkB = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
		const signer = new PeerIdentitySigner()

		expect(signer.getCached('device-a', peerPkA, der1, pk1)).toBeUndefined()
		const signed1 = await signer.sign('device-a', peerPkA, der1, pk1)
		expect(signer.getCached('device-a', peerPkA, der1, pk1)).toBe(signed1)
		expect(await signer.sign('device-a', peerPkA, der1, pk1)).toBe(signed1)

		// Different peer public key for the same ID must not hit the old entry.
		expect(signer.getCached('device-a', peerPkB, der1, pk1)).toBeUndefined()
		const signed1B = await signer.sign('device-a', peerPkB, der1, pk1)
		expect(signed1B).not.toEqual(signed1)

		// Rotating server keys must miss and clear previous cache entries.
		expect(signer.getCached('device-a', peerPkA, der2, pk2)).toBeUndefined()
		const signed2 = await signer.sign('device-a', peerPkA, der2, pk2)
		expect(await crypto.subtle.verify('Ed25519', keys2.publicKey, signed2.slice(0, 64), signed2.slice(64))).toBe(true)
		expect(await crypto.subtle.verify('Ed25519', keys1.publicKey, signed2.slice(0, 64), signed2.slice(64))).toBe(false)
		expect(signer.getCached('device-a', peerPkA, der1, pk1)).toBeUndefined()
		expect(signer.getCached('device-a', peerPkA, der2, pk2)).toBe(signed2)

		// Mismatched rotation clears cache and rejects.
		await expect(signer.sign('device-a', peerPkA, der1, pk2)).rejects.toThrow('does not match')
		expect(signer.getCached('device-a', peerPkA, der2, pk2)).toBeUndefined()
	})

	it('bounds signed identity cache to 1,024 entries with LRU eviction', async () => {
		const keys = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const serverPk = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey) as ArrayBuffer))
		const der = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey) as ArrayBuffer))
		const peerPk = bytesToBase64(new Uint8Array(32).fill(9))
		const signer = new PeerIdentitySigner()

		for (let i = 0; i < 1024; i++) {
			await signer.sign(`peer-${i}`, peerPk, der, serverPk)
		}
		expect(signer.getCached('peer-0', peerPk, der, serverPk)).toBeDefined()

		await signer.sign('peer-1024', peerPk, der, serverPk)
		expect(signer.getCached('peer-1', peerPk, der, serverPk)).toBeUndefined()
		expect(signer.getCached('peer-0', peerPk, der, serverPk)).toBeDefined()
		expect(signer.getCached('peer-1024', peerPk, der, serverPk)).toBeDefined()
	})

	it('does not pollute the cache with stale signatures during concurrent key rotation', async () => {
		const keys1 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys1.publicKey) as ArrayBuffer))
		const der1 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys1.privateKey) as ArrayBuffer))

		const keys2 = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair
		const pk2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys2.publicKey) as ArrayBuffer))
		const der2 = bytesToBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys2.privateKey) as ArrayBuffer))

		const peerPk = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)))
		const signer = new PeerIdentitySigner()

		const p1 = signer.sign('device-race', peerPk, der1, pk1)
		const p2 = signer.sign('device-race', peerPk, der2, pk2)
		const [sig1, sig2] = await Promise.all([p1, p2])

		expect(await crypto.subtle.verify('Ed25519', keys1.publicKey, sig1.slice(0, 64), sig1.slice(64))).toBe(true)
		expect(await crypto.subtle.verify('Ed25519', keys2.publicKey, sig2.slice(0, 64), sig2.slice(64))).toBe(true)
		expect(signer.getCached('device-race', peerPk, der1, pk1)).toBeUndefined()
		expect(signer.getCached('device-race', peerPk, der2, pk2)).toBe(sig2)
	})
})
