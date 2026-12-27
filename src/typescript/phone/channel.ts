// The encrypted line between a paired phone and this Mac, through a relay that may do anything to it (see
// docs/phone-access.md). Shared with the phone's page, so it uses only what browsers have: WebCrypto.
//
// Every connection makes fresh P-256 keys and mixes them with a secret both sides already have: the one in the QR
// code while pairing, the pairing's own key after that. Messages are AES-256-GCM, numbered from zero in each
// direction, and the number is never sent: one that was changed, repeated, dropped or moved doesn't open, and the
// connection is over.

export type Bytes = Uint8Array<ArrayBuffer>
/** `pair` runs on the QR code's secret, `session` on the key the pairing left. */
export type Kind = 'pair' | 'session'

const VERSION = 'bol-phone-v1'
const CURVE = { name: 'ECDH', namedCurve: 'P-256' } as const
const HMAC = { name: 'HMAC', hash: 'SHA-256' } as const
/** Lengths tell the relay something, so messages are padded: to a power of two, then to whole blocks. */
const SMALLEST_PADDED = 256
const PADDED_BLOCK = 4096

/** Something on the line wasn't from the other side as it was sent. The connection must not be used again. */
export class ChannelError extends Error {}

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export const utf8 = (text: string): Bytes => encoder.encode(text)
export const randomBytes = ({ length }: { length: number }): Bytes => crypto.getRandomValues(new Uint8Array(length))

export function toBase64({ bytes }: { bytes: ArrayBuffer | Uint8Array }): string {
	const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
	let binary = ''
	for (const byte of view) binary += String.fromCharCode(byte)
	return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

export function fromBase64({ text }: { text: string }): Bytes {
	if (!/^[\w-]*$/.test(text)) throw new ChannelError('not base64url')
	try {
		return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0))
	} catch {
		throw new ChannelError('not base64url')
	}
}

export async function sha256({ bytes }: { bytes: Bytes }): Promise<Bytes> {
	return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
}

/** What the relay is shown and remembers in place of a token, so what it stores opens nothing. */
export const tokenHash = async ({ token }: { token: string }) =>
	toBase64({ bytes: await sha256({ bytes: utf8(token) }) })

/** A shared secret as a key that can be used but not read back: that's how the phone keeps its own. */
export const secretKey = ({ secret }: { secret: Bytes }) =>
	crypto.subtle.importKey('raw', secret, HMAC, false, ['sign'])

/** HKDF's second half: `label` says what the result is for, so no two uses share a key. */
async function expand({ secret, label }: { secret: Bytes; label: string }): Promise<Bytes> {
	const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits'])
	const params = { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: utf8(`${VERSION} ${label}`) }
	return new Uint8Array(await crypto.subtle.deriveBits(params, key, 256))
}

/** What a phone shows the relay to be let in. Made from the secret, but says nothing about it. */
export const relayToken = async ({ secret }: { secret: Bytes }) =>
	toBase64({ bytes: await expand({ secret, label: 'relay token' }) })

// MARK: Messages

function padded({ text }: { text: string }): Bytes {
	const body = utf8(text)
	const length = body.length + 4
	const size =
		length <= PADDED_BLOCK
			? Math.max(SMALLEST_PADDED, 2 ** Math.ceil(Math.log2(length)))
			: Math.ceil(length / PADDED_BLOCK) * PADDED_BLOCK
	const bytes = new Uint8Array(size)
	new DataView(bytes.buffer).setUint32(0, body.length)
	bytes.set(body, 4)
	return bytes
}

function unpadded({ bytes }: { bytes: Bytes }): string {
	if (bytes.length < 4) throw new ChannelError('too short')
	const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0)
	if (length > bytes.length - 4) throw new ChannelError('wrong length')
	return decoder.decode(bytes.subarray(4, 4 + length))
}

/** One direction of the line. Calls run in the order they were made. */
class Direction {
	private count = 0
	private last: Promise<unknown> = Promise.resolve()
	private isBroken = false

	constructor(private key: CryptoKey) {}

	private next<T>(work: (params: { name: 'AES-GCM'; iv: Bytes }) => Promise<T>): Promise<T> {
		const run = this.last.then(() => {
			if (this.isBroken) throw new ChannelError('the line is closed')
			const iv = new Uint8Array(12)
			new DataView(iv.buffer).setBigUint64(4, BigInt(this.count++))
			return work({ name: 'AES-GCM', iv })
		})
		this.last = run.catch(() => {
			this.isBroken = true
		})
		return run
	}

	seal({ text }: { text: string }): Promise<string> {
		return this.next(async (params) =>
			toBase64({ bytes: await crypto.subtle.encrypt(params, this.key, padded({ text })) }),
		)
	}

	open({ sealed }: { sealed: string }): Promise<string> {
		return this.next(async (params) => {
			const bytes = fromBase64({ text: sealed })
			const plain = await crypto.subtle.decrypt(params, this.key, bytes).catch(() => {
				throw new ChannelError('changed, repeated or out of order')
			})
			return unpadded({ bytes: new Uint8Array(plain) })
		})
	}
}

export class Channel {
	constructor(
		private sending: Direction,
		private receiving: Direction,
		/** Names this connection and nothing else: what a passkey signs includes it. */
		readonly id: string,
		private secret: Bytes,
	) {}

	seal = ({ text }: { text: string }) => this.sending.seal({ text })
	/** Throws ChannelError if it isn't exactly the next message the other side sent. */
	open = ({ sealed }: { sealed: string }) => this.receiving.open({ sealed })

	/** The secret a pairing leaves for later connections. */
	pairingSecret = () => expand({ secret: this.secret, label: 'pairing' })

	/** Six digits both screens show while pairing. They differ if anyone sits between the two. */
	async code(): Promise<string> {
		const bytes = await expand({ secret: this.secret, label: 'compare' })
		const number = new DataView(bytes.buffer).getBigUint64(0) % 1_000_000n
		return String(number).padStart(6, '0')
	}
}

// MARK: Opening a line

type Terms = {
	kind: Kind
	/** The meeting place on the relay, and the phone's id once it has one. */
	room: string
	phone: string | null
	secret: CryptoKey
}

type Ephemeral = { privateKey: CryptoKey; publicKey: string }

async function ephemeral(): Promise<Ephemeral> {
	const pair = (await crypto.subtle.generateKey(CURVE, false, ['deriveBits'])) as CryptoKeyPair
	const raw = await crypto.subtle.exportKey('raw', pair.publicKey)
	return { privateKey: pair.privateKey, publicKey: toBase64({ bytes: raw }) }
}

async function agree({
	terms,
	own,
	phoneKey,
	macKey,
	commitment,
	side,
}: {
	terms: Terms
	own: Ephemeral
	phoneKey: string
	macKey: string
	commitment: string
	side: 'phone' | 'mac'
}): Promise<Channel> {
	const theirs = fromBase64({ text: side === 'phone' ? macKey : phoneKey })
	const publicKey = await crypto.subtle.importKey('raw', theirs, CURVE, false, []).catch(() => {
		throw new ChannelError('not a key')
	})
	const shared = new Uint8Array(
		await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, own.privateKey, 256),
	)
	const { kind, room, phone } = terms
	const said = await sha256({
		bytes: utf8(JSON.stringify([VERSION, kind, room, phone, commitment, macKey, phoneKey])),
	})
	const both = new Uint8Array([...shared, ...said])
	// HKDF's first half, with the secret both sides already have as its salt.
	const secret = new Uint8Array(await crypto.subtle.sign('HMAC', terms.secret, both))
	const direction = async (label: string, use: 'encrypt' | 'decrypt') =>
		new Direction(await crypto.subtle.importKey('raw', await expand({ secret, label }), 'AES-GCM', false, [use]))
	const [sending, receiving] =
		side === 'phone'
			? await Promise.all([direction('phone to mac', 'encrypt'), direction('mac to phone', 'decrypt')])
			: await Promise.all([direction('mac to phone', 'encrypt'), direction('phone to mac', 'decrypt')])
	return new Channel(sending, receiving, toBase64({ bytes: said }), secret)
}

/**
 * The phone's side: send `hello`, give the Mac's answer to `finish`, send its `reply`. The phone promises its key
 * before it sees the Mac's, so nobody in between can try keys until the two screens show the same digits.
 */
export async function phoneHandshake(terms: Terms) {
	const own = await ephemeral()
	const commitment = await tokenHash({ token: own.publicKey })
	return {
		hello: JSON.stringify({ kind: terms.kind, phone: terms.phone, commitment }),
		async finish({ answer }: { answer: string }) {
			const { key } = fields({ text: answer, names: ['key'] })
			const channel = await agree({
				terms,
				own,
				phoneKey: own.publicKey,
				macKey: key!,
				commitment,
				side: 'phone',
			})
			return { reply: JSON.stringify({ key: own.publicKey }), channel }
		},
	}
}

/** The Mac's side: `answer` goes back, then the phone's `reply` opens the line. */
export async function macHandshake({ commitment, ...terms }: Terms & { commitment: string }) {
	const own = await ephemeral()
	return {
		answer: JSON.stringify({ key: own.publicKey }),
		async finish({ reply }: { reply: string }) {
			const { key } = fields({ text: reply, names: ['key'] })
			if ((await tokenHash({ token: key! })) !== commitment) throw new ChannelError('not the key it promised')
			return agree({ terms, own, phoneKey: key!, macKey: own.publicKey, commitment, side: 'mac' })
		},
	}
}

/** What a phone's `hello` says. Nothing in it is trusted: it only picks which secret to try. */
export function readHello({ text }: { text: string }): { kind: Kind; phone: string | null; commitment: string } {
	const { kind, commitment } = fields({ text, names: ['kind', 'commitment'] })
	if (kind !== 'pair' && kind !== 'session') throw new ChannelError('unknown kind')
	const phone = kind === 'pair' ? null : fields({ text, names: ['phone'] }).phone!
	return { kind, phone, commitment: commitment! }
}

function fields({ text, names }: { text: string; names: string[] }): Record<string, string> {
	let json: unknown
	try {
		json = JSON.parse(text)
	} catch {
		throw new ChannelError('not JSON')
	}
	const all = (typeof json === 'object' && json != null ? json : {}) as Record<string, unknown>
	return Object.fromEntries(
		names.map((name) => {
			const value = all[name]
			if (typeof value !== 'string' || value.length > 200) throw new ChannelError(`no ${name}`)
			return [name, value]
		}),
	)
}
