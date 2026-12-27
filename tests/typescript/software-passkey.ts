// A passkey made in software, for tests: it answers as a phone's would, and can be told to misbehave.

import { randomBytes, sha256, toBase64, utf8, type Bytes } from '../../src/typescript/phone/channel'
import type { Proof, Registration } from '../../src/typescript/phone/proof'

const P256 = { name: 'ECDSA', namedCurve: 'P-256' } as const

function der({ raw }: { raw: Uint8Array }): Bytes {
	const number = (half: Uint8Array) => {
		let bytes = [...half]
		while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.slice(1)
		if (bytes[0]! >= 0x80) bytes.unshift(0)
		return [0x02, bytes.length, ...bytes]
	}
	const both = [...number(raw.subarray(0, 32)), ...number(raw.subarray(32))]
	return new Uint8Array([0x30, both.length, ...both])
}

export class SoftwarePasskey {
	origin: string
	/** Whether a face or finger was checked. */
	isVerified = true
	count = 0
	/** How often it was asked to sign. */
	uses = 0
	private id = randomBytes({ length: 20 })
	private keys = crypto.subtle.generateKey(P256, true, ['sign', 'verify']) as Promise<CryptoKeyPair>

	constructor({ origin }: { origin: string }) {
		this.origin = origin
	}

	private client = ({ type, challenge }: { type: string; challenge: Bytes }) =>
		utf8(
			JSON.stringify({
				type,
				challenge: toBase64({ bytes: challenge }),
				origin: this.origin,
				crossOrigin: false,
			}),
		)

	private async data({ extra = new Uint8Array() }: { extra?: Uint8Array } = {}): Promise<Bytes> {
		const site = await sha256({ bytes: utf8(new URL(this.origin).hostname) })
		const flags = 0x01 | (this.isVerified ? 0x04 : 0) | (extra.length > 0 ? 0x40 : 0)
		const count = new Uint8Array(4)
		new DataView(count.buffer).setUint32(0, this.count)
		return new Uint8Array([...site, flags, ...count, ...extra])
	}

	create = async ({ challenge }: { challenge: Bytes }): Promise<Registration> => {
		const { publicKey } = await this.keys
		const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey))
		// The key in COSE: EC2, ES256, P-256, x, y.
		const cose = [
			0xa5,
			1,
			2,
			3,
			0x26,
			0x20,
			1,
			0x21,
			0x58,
			32,
			...raw.subarray(1, 33),
			0x22,
			0x58,
			32,
			...raw.subarray(33),
		]
		const extra = new Uint8Array([...new Uint8Array(16), 0, this.id.length, ...this.id, ...cose])
		return {
			id: toBase64({ bytes: this.id }),
			clientData: toBase64({ bytes: this.client({ type: 'webauthn.create', challenge }) }),
			authenticatorData: toBase64({ bytes: await this.data({ extra }) }),
			publicKey: toBase64({ bytes: await crypto.subtle.exportKey('spki', publicKey) }),
		}
	}

	sign = async ({ challenge }: { challenge: Bytes }): Promise<Proof> => {
		this.uses++
		const client = this.client({ type: 'webauthn.get', challenge })
		const data = await this.data()
		const signed = new Uint8Array([...data, ...(await sha256({ bytes: client }))])
		const { privateKey } = await this.keys
		const raw = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, signed)
		return {
			id: toBase64({ bytes: this.id }),
			clientData: toBase64({ bytes: client }),
			authenticatorData: toBase64({ bytes: data }),
			signature: toBase64({ bytes: der({ raw: new Uint8Array(raw) }) }),
		}
	}
}
