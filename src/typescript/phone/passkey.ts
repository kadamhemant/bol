// Checks what a phone's passkey signed (WebAuthn), on the Mac: the relay and the page are never asked.

import { fromBase64, sha256, toBase64, utf8, type Bytes } from './channel'
import type { Proof, Registration } from './proof'

export type Passkey = {
	id: string
	/** The P-256 public key (SPKI, base64url). */
	publicKey: string
	/** How often it has signed, or 0 for passkeys that don't count. */
	count: number
	/** The page it was made on, e.g. "https://phone.example.com": it signs for no other. */
	origin: string
}

/** Why it doesn't count. Safe to log: it never holds what was signed. */
export class PasskeyError extends Error {}

const PRESENT = 0x01
const VERIFIED = 0x04
const HAS_KEY = 0x40
const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const

function isSame({ a, b }: { a: Uint8Array; b: Uint8Array }): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i])
}

function check({ isTrue, or }: { isTrue: boolean; or: string }) {
	if (!isTrue) throw new PasskeyError(or)
}

/** The parts a registration and a signature share: the right page, the right challenge, and a face or finger seen. */
async function checkCommon({
	type,
	clientData,
	authenticatorData,
	challenge,
	origin,
}: {
	type: 'webauthn.create' | 'webauthn.get'
	clientData: Bytes
	authenticatorData: Bytes
	challenge: Bytes
	origin: string
}) {
	let client: Record<string, unknown>
	try {
		client = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientData))
	} catch {
		throw new PasskeyError('unreadable')
	}
	check({ isTrue: client.type === type, or: 'the wrong kind of signature' })
	check({ isTrue: client.challenge === toBase64({ bytes: challenge }), or: 'signed for something else' })
	check({ isTrue: client.origin === origin, or: 'signed on another page' })
	check({ isTrue: client.crossOrigin !== true && client.topOrigin == null, or: 'signed inside another page' })
	check({ isTrue: authenticatorData.length >= 37, or: 'too short' })
	const site = await sha256({ bytes: utf8(new URL(origin).hostname) })
	check({ isTrue: isSame({ a: authenticatorData.subarray(0, 32), b: site }), or: 'made for another site' })
	const flags = authenticatorData[32]!
	check({ isTrue: (flags & PRESENT) !== 0, or: 'nobody was there' })
	check({ isTrue: (flags & VERIFIED) !== 0, or: 'no face, fingerprint or passcode was checked' })
	return { flags, count: new DataView(authenticatorData.buffer, authenticatorData.byteOffset).getUint32(33) }
}

const importKey = ({ publicKey }: { publicKey: string }) =>
	crypto.subtle.importKey('spki', fromBase64({ text: publicKey }), P256, true, ['verify']).catch(() => {
		throw new PasskeyError('not a P-256 key')
	})

/** Takes on a new passkey, made on `origin` for `challenge`. */
export async function readRegistration({
	registration,
	challenge,
	origin,
}: {
	registration: Registration
	challenge: Bytes
	origin: string
}): Promise<Passkey> {
	const authenticatorData = fromBase64({ text: registration.authenticatorData })
	const clientData = fromBase64({ text: registration.clientData })
	const { flags, count } = await checkCommon({
		type: 'webauthn.create',
		clientData,
		authenticatorData,
		challenge,
		origin,
	})
	check({ isTrue: (flags & HAS_KEY) !== 0 && authenticatorData.length > 55, or: 'no key in it' })
	const idLength = new DataView(authenticatorData.buffer, authenticatorData.byteOffset).getUint16(53)
	const id = fromBase64({ text: registration.id })
	const keyStart = 55 + idLength
	check({ isTrue: isSame({ a: authenticatorData.subarray(55, keyStart), b: id }), or: 'another passkey’s id' })
	// The browser hands over the key twice; both must be the same one.
	const key = await importKey(registration)
	const raw = new Uint8Array(await crypto.subtle.exportKey('raw', key))
	const inside = toHex({ bytes: authenticatorData.subarray(keyStart) })
	const isInside = [raw.subarray(1, 33), raw.subarray(33)].every((half) => inside.includes(toHex({ bytes: half })))
	check({ isTrue: isInside, or: 'two different keys' })
	return { id: registration.id, publicKey: registration.publicKey, count, origin }
}

const toHex = ({ bytes }: { bytes: Uint8Array }) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Throws PasskeyError unless `passkey` signed exactly `challenge` with its user verified. Returns its new count. */
export async function checkProof({
	proof,
	passkey,
	challenge,
}: {
	proof: Proof
	passkey: Passkey
	challenge: Bytes
}): Promise<number> {
	check({ isTrue: proof.id === passkey.id, or: 'another passkey' })
	const clientData = fromBase64({ text: proof.clientData })
	const authenticatorData = fromBase64({ text: proof.authenticatorData })
	const { count } = await checkCommon({
		type: 'webauthn.get',
		clientData,
		authenticatorData,
		challenge,
		origin: passkey.origin,
	})
	const signed = new Uint8Array([...authenticatorData, ...(await sha256({ bytes: clientData }))])
	const key = await importKey(passkey)
	const signature = rawSignature({ der: fromBase64({ text: proof.signature }) })
	const isGood = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, signed)
	check({ isTrue: isGood, or: 'a wrong signature' })
	// One that counts must have counted on; otherwise there may be two copies of it.
	check({ isTrue: (count === 0 && passkey.count === 0) || count > passkey.count, or: 'an old signature' })
	return count
}

/** Passkeys sign in DER, two numbers of any length; WebCrypto wants them as 32 bytes each. */
export function rawSignature({ der }: { der: Bytes }): Bytes {
	const raw = new Uint8Array(64)
	check({ isTrue: der[0] === 0x30 && der[1] === der.length - 2 && der.length <= 72, or: 'not a signature' })
	let at = 2
	for (const end of [32, 64]) {
		const length = der[at + 1] ?? 0
		check({ isTrue: der[at] === 0x02 && length > 0 && at + 2 + length <= der.length, or: 'not a signature' })
		let number = der.subarray(at + 2, at + 2 + length)
		at += 2 + length
		while (number.length > 1 && number[0] === 0) number = number.subarray(1)
		check({ isTrue: number.length <= 32, or: 'not a signature' })
		raw.set(number, end - number.length)
	}
	check({ isTrue: at === der.length, or: 'not a signature' })
	return raw
}
