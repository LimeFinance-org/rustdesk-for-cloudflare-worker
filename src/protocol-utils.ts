import { createHash } from 'node:crypto'

export const MAX_PEER_ID_LENGTH = 64
export const MAX_ONLINE_QUERY_PEERS = 4096
export type LocationHint =
	| 'wnam'
	| 'enam'
	| 'sam'
	| 'weur'
	| 'eeur'
	| 'apac'
	| 'apac-ne'
	| 'apac-se'
	| 'oc'
	| 'afr'
	| 'me'

const textEncoder = new TextEncoder()
const LOCATION_HINTS = new Set<LocationHint>([
	'wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'apac-ne', 'apac-se', 'oc', 'afr', 'me',
])

export function readLocationHint(value: string | undefined): LocationHint {
	const candidate = value?.trim().toLowerCase() as LocationHint | undefined
	return candidate && LOCATION_HINTS.has(candidate) ? candidate : 'apac'
}

export function readOptionalLocationHint(value: string | undefined): LocationHint | undefined {
	const candidate = value?.trim().toLowerCase()
	if (!candidate || candidate === 'auto') {
		return undefined
	}
	return LOCATION_HINTS.has(candidate as LocationHint) ? candidate as LocationHint : undefined
}

export function isValidPeerId(peerId: string): boolean {
	return peerId.length >= 2
		&& peerId.length <= MAX_PEER_ID_LENGTH
		&& /^[A-Za-z0-9_-]+$/.test(peerId)
}

export function isValidRelayKey(value: string): boolean {
	return value.length >= 20
		&& value.length <= 256
		&& value.trim() === value
		&& !/[\r\n]/.test(value)
}

export function normalizeCustomDomain(value: string): string | null {
	const lower = value.trim().toLowerCase()
	if (lower.length === 0 || lower.length > 253) {
		return null
	}
	if (/[\s/:]/.test(lower) || lower.startsWith('.') || lower.endsWith('.') || lower.includes('..')) {
		return null
	}
	if (/^\d+(?:\.\d+){3}$/.test(lower)) {
		return null
	}
	if (lower === 'example.com' || lower.endsWith('.example.com')) {
		return null
	}
	try {
		const parsed = new URL(`https://${lower}`)
		return parsed.hostname === lower && lower.includes('.') ? lower : null
	} catch {
		return null
	}
}

export function packOnlineStates(
	peers: readonly string[],
	isOnline: (peerId: string) => boolean,
): Uint8Array {
	const states = new Uint8Array(Math.ceil(peers.length / 8))
	for (let i = 0; i < peers.length; i++) {
		if (!isOnline(peers[i])) {
			continue
		}

		states[i >> 3] |= 0x80 >> (i & 7)
	}
	return states
}

export function bytesToBase64(bytes: Uint8Array): string {
	let binary = ''
	const chunkSize = 0x8000
	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
	}
	return btoa(binary)
}

export function messageByteLength(message: string | ArrayBuffer): number {
	return typeof message === 'string'
		? textEncoder.encode(message).byteLength
		: message.byteLength
}

export function readPositiveInteger(
	value: string | undefined,
	fallback: number,
	minimum: number,
	maximum: number,
): number {
	const parsed = Number(value)
	return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum
		? parsed
		: fallback
}

export function normalizeRelayBaseUrl(
	configuredUrl: string | undefined,
	fallbackOrigin: string,
): string | null {
	const rawUrl = configuredUrl?.trim() || fallbackOrigin.trim()
	if (!rawUrl) {
		return null
	}

	try {
		const url = new URL(rawUrl)
		if (url.protocol === 'https:') {
			url.protocol = 'wss:'
		} else if (url.protocol === 'http:') {
			url.protocol = 'ws:'
		}
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
			return null
		}
		url.search = ''
		url.hash = ''
		url.pathname = url.pathname.replace(/\/+$/, '')
		return url.toString().replace(/\/$/, '')
	} catch {
		return null
	}
}

export function sha256Sync(value: string): Uint8Array {
	return new Uint8Array(createHash('sha256').update(value).digest())
}

/**
 * Synchronous constant-time secret check against a pre-hashed expected secret.
 * Hashing both sides to 32 bytes prevents secret length from being observable.
 */
export function timingSafeSecretEqualSync(
	provided: string,
	expectedHash: Uint8Array,
): boolean {
	return crypto.subtle.timingSafeEqual(sha256Sync(provided), expectedHash)
}

/**
 * Compare secrets without returning early on the first different byte.
 * Hashing first also prevents the secret length from being observable.
 */
export async function timingSafeSecretEqual(
	provided: string,
	expected: string,
): Promise<boolean> {
	const [providedHash, expectedHash] = await Promise.all([
		crypto.subtle.digest('SHA-256', textEncoder.encode(provided)),
		crypto.subtle.digest('SHA-256', textEncoder.encode(expected)),
	])
	return crypto.subtle.timingSafeEqual(providedHash, expectedHash)
}
