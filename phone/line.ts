// The phone's end of the line to the Mac, without anything on screen: pairing, connecting, and what goes over it.
// The page (page.ts) shows it; the tests drive it with a passkey made in software.

import {
	fromBase64,
	phoneHandshake,
	relayToken,
	secretKey,
	type Channel,
	type Kind,
} from '../src/typescript/phone/channel'
import type { PairingLink } from '../src/typescript/phone/link'
import type { MacMessage, PhoneMessage } from '../src/typescript/phone/messages'
import { challengeFor, type Proof, type Registration } from '../src/typescript/phone/proof'

/** What the phone keeps. The secret is a key the browser uses but never gives back. */
export type Pairing = {
	relay: string
	room: string
	phone: string
	secret: CryptoKey
	/** What lets it past the relay. */
	token: string
	/** The passkey's id. */
	passkey: string
}

/** Closed by the relay: this phone isn't let in (any more). */
export const REFUSED = 4003

/** One connection: through the relay to the Mac, and its line once both sides have shown they know the secret. */
export function connect({
	relay,
	room,
	token,
	kind,
	phone,
	secret,
	first,
	onChannel,
	onMessage,
	onAway,
	onClosed,
}: {
	relay: string
	room: string
	token: string
	kind: Kind
	phone: string | null
	secret: CryptoKey
	/** The first message, which proves this phone knows the secret. */
	first: PhoneMessage
	onChannel?: (channel: Channel) => void
	onMessage: (message: MacMessage) => void
	/** The Mac isn't there now: asleep, or Bol is closed. */
	onAway: () => void
	onClosed: (args: { code: number }) => void
}) {
	const socket = new WebSocket(`${relay}/r/${room}`)
	let handshake: Awaited<ReturnType<typeof phoneHandshake>> | null = null
	let channel: Channel | null = null
	let isClosed = false
	const toMac = (data: string) => {
		if (!isClosed) socket.send(JSON.stringify({ data }))
	}
	const send = async ({ message }: { message: PhoneMessage }) => {
		if (channel == null) throw new Error('not connected')
		toMac(await channel.seal({ text: JSON.stringify(message) }))
	}
	const begin = async () => {
		channel = null
		handshake = await phoneHandshake({ kind, room, phone, secret })
		toMac(handshake.hello)
	}
	const received = async ({ text }: { text: string }) => {
		const message = JSON.parse(text) as { ok?: true; mac?: boolean; data?: string }
		if (message.mac === true) return begin()
		if (message.mac === false) {
			channel = handshake = null
			return onAway()
		}
		if (typeof message.data !== 'string') return
		if (channel == null) {
			if (handshake == null) return
			const { reply, channel: opened } = await handshake.finish({ answer: message.data })
			toMac(reply)
			channel = opened
			onChannel?.(opened)
			return send({ message: first })
		}
		onMessage(JSON.parse(await channel.open({ sealed: message.data })))
	}
	let last: Promise<void> = Promise.resolve()
	socket.onopen = () => socket.send(JSON.stringify({ as: 'phone', token }))
	socket.onmessage = ({ data }) => {
		// Anything that doesn't fit wasn't from the Mac as it was sent: start over on a new connection.
		last = last.then(() => received({ text: String(data) })).catch(() => socket.close())
	}
	socket.onclose = ({ code }) => {
		if (isClosed) return
		isClosed = true
		onClosed({ code })
	}
	socket.onerror = () => {}
	return {
		send,
		close() {
			isClosed = true
			socket.close(1000)
		},
	}
}
export type Connection = ReturnType<typeof connect>

/** Why pairing didn't work, for the person holding the phone. */
export class PairingFailed extends Error {}

/** Pairs with the Mac whose QR code was scanned. `onCode`: digits that must be the same on the Mac's screen. */
export async function pair({
	link,
	name,
	onCode,
	makePasskey,
}: {
	link: PairingLink
	name: string
	onCode: (args: { code: string }) => void
	/** Asked for once the Mac's user pressed Allow. */
	makePasskey: (args: { challenge: Uint8Array<ArrayBuffer> }) => Promise<Registration>
}): Promise<Pairing> {
	const { relay, room } = link
	const token = await relayToken({ secret: link.secret })
	const secret = await secretKey({ secret: link.secret })
	let channel: Channel | null = null
	let made: Omit<Pairing, 'secret' | 'token'> | null = null
	const ended = Promise.withResolvers<Pairing>()
	const fail = (text: string) => ended.reject(new PairingFailed(text))
	const received = async (message: MacMessage) => {
		if (message.type === 'refused') return fail('The Mac didn’t allow it.')
		if (message.type === 'allowed') {
			const challenge = await challengeFor({ purpose: 'register', channel: channel!.id, nonce: message.nonce })
			const registration = await makePasskey({ challenge })
			made = { relay, room, phone: message.phone, passkey: registration.id }
			return connection.send({ message: { type: 'passkey', registration } })
		}
		if (message.type !== 'paired' || made == null) return
		const lasting = await channel!.pairingSecret()
		const [token, secret] = await Promise.all([relayToken({ secret: lasting }), secretKey({ secret: lasting })])
		lasting.fill(0)
		ended.resolve({ ...made, token, secret })
	}
	const connection = connect({
		relay,
		room,
		token,
		kind: 'pair',
		phone: null,
		secret,
		first: { type: 'pair', name },
		onChannel: (opened) => {
			channel = opened
			void opened.code().then((code) => onCode({ code }))
		},
		onMessage: (message) =>
			void received(message).catch(() => fail('Setting up Face ID or fingerprint didn’t work.')),
		onAway: () => fail('Your Mac isn’t connected. Is Bol open on it?'),
		onClosed: ({ code }) =>
			// The Mac ends the connection right after it says "paired", which may still be being worked out.
			setTimeout(
				() =>
					fail(
						code === REFUSED
							? 'That code no longer works. Make a new one on your Mac.'
							: 'The connection broke.',
					),
				made == null ? 0 : 2000,
			),
	})
	return ended.promise.finally(() => connection.close())
}

export type LineState = 'connecting' | 'away' | 'locked' | 'open' | 'refused'
export type Card = { id: string; card: string; nonce: string }

/** The line of a paired phone: it connects again by itself, and starts out locked each time. */
export class Line {
	state: LineState = 'connecting'
	private connection: Connection | null = null
	private channel: Channel | null = null
	private retries = 0
	private timer: ReturnType<typeof setTimeout> | null = null
	private count = 0
	private waiting = new Map<number, (args: { isOk: boolean; text: string }) => void>()
	/** Worked out before the button is pressed: browsers want the passkey asked for right in the press. */
	private unlockChallenge: Uint8Array<ArrayBuffer> | null = null

	constructor(
		private pairing: Pairing,
		private sign: (args: { passkey: string; challenge: Uint8Array<ArrayBuffer> }) => Promise<Proof>,
		private on: {
			state: (state: LineState) => void
			message: (message: MacMessage) => void
		},
	) {}

	start() {
		this.stop()
		this.setState('connecting')
		const { relay, room, token, phone, secret } = this.pairing
		const isCurrent = () => this.connection === connection
		const connection = connect({
			relay,
			room,
			token,
			kind: 'session',
			phone,
			secret,
			first: { type: 'here' },
			onChannel: (channel) => {
				this.channel = channel
			},
			onMessage: (message) => {
				if (isCurrent()) void this.received({ message })
			},
			onAway: () => {
				this.settleAll()
				this.setState('away')
			},
			onClosed: ({ code }) => {
				if (!isCurrent()) return
				this.connection = null
				this.settleAll()
				if (code === REFUSED) return this.setState('refused')
				this.setState('connecting')
				this.timer = setTimeout(() => this.start(), Math.min(30_000, 1000 * 2 ** this.retries++))
			},
		})
		this.connection = connection
	}

	stop() {
		if (this.timer != null) clearTimeout(this.timer)
		this.timer = null
		const { connection } = this
		this.connection = null
		connection?.close()
		this.settleAll()
	}

	private setState(state: LineState) {
		this.state = state
		this.on.state(state)
	}

	private async received({ message }: { message: MacMessage }) {
		switch (message.type) {
			case 'locked':
				this.retries = 0
				this.unlockChallenge = await challengeFor({
					purpose: 'unlock',
					channel: this.channel!.id,
					nonce: message.nonce,
				})
				return this.setState('locked')
			case 'unlocked':
				return this.setState('open')
			case 'done':
				this.waiting.get(message.id)?.({ isOk: message.isOk, text: message.text })
				this.waiting.delete(message.id)
				return
			default:
				this.on.message(message)
		}
	}

	async unlock() {
		const challenge = this.unlockChallenge
		if (challenge == null) return
		const proof = await this.sign({ passkey: this.pairing.passkey, challenge })
		this.unlockChallenge = null
		await this.connection?.send({ message: { type: 'unlock', proof } })
	}

	/** What a yes to this card must sign: this connection, its one-time number, and every character of the card. */
	challengeOf = ({ card, nonce }: Card) =>
		challengeFor({ purpose: 'approve', channel: this.channel!.id, nonce, about: card })

	async yes({ card, challenge }: { card: Card; challenge: Uint8Array<ArrayBuffer> }) {
		const proof = await this.sign({ passkey: this.pairing.passkey, challenge })
		return this.ask({ message: { type: 'yes', card: card.id, proof } })
	}
	no = ({ id }: { id: string }) => this.ask({ message: { type: 'no', card: id } })
	request = ({ text }: { text: string }) => this.ask({ message: { type: 'start', text } })
	message = ({ job, text }: { job: string; text: string }) => this.ask({ message: { type: 'message', job, text } })

	/** Sends it and resolves with the Mac's answer. Never sent twice: if the line breaks, the user is told. */
	private ask({ message }: { message: WithoutId<PhoneMessage> }): Promise<{ isOk: boolean; text: string }> {
		const id = ++this.count
		const answer = Promise.withResolvers<{ isOk: boolean; text: string }>()
		this.waiting.set(id, answer.resolve)
		const { connection } = this
		const lost = () => {
			this.waiting.delete(id)
			answer.resolve(LOST)
		}
		if (connection == null) lost()
		else connection.send({ message: { ...message, id } as PhoneMessage }).catch(lost)
		return answer.promise
	}

	private settleAll() {
		for (const resolve of this.waiting.values()) resolve(LOST)
		this.waiting.clear()
	}
}

type WithoutId<T> = T extends { id: number } ? Omit<T, 'id'> : never

const LOST = { isOk: false, text: 'The connection broke, so check whether it arrived before trying again.' }

export const decode = (text: string) => fromBase64({ text })
