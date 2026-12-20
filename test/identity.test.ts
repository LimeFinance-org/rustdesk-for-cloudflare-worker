import { describe, expect, it } from 'vitest'
import { IdPk } from '../src/hbbs-message'
import { signPeerIdentity } from '../src/identity'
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
})
