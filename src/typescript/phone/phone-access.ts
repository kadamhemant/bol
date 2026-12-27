// Phone access: the Mac's end of the line to paired phones (docs/phone-access.md has the whole picture). It connects
// out to the relay, only while it's turned on in Settings and an address is set. A phone sees nothing and can do
// nothing until its passkey has unlocked the connection, and a yes needs a signature over that exact card. What the
// cards ask, and what a yes lets through, stays with guard.ts.

import { log } from '../protocol'
import {
	fromBase64,
	macHandshake,
	randomBytes,
	readHello,
	relayToken,
	secretKey,
	toBase64,
	tokenHash,
	utf8,
	type Bytes,
	type Channel,
} from './channel'
import { pageAddress, pairingLink, relayAddress } from './link'
import { PhoneMessage, type MacMessage, type PhoneCard, type PhoneTask } from './messages'
import { checkProof, PasskeyError, readRegistration } from './passkey'
import { type Phone, Phones } from './phones'
import { challengeFor, type Proof } from './proof'

/** How long a QR code works, and then how long the pairing it started may take. */
export const PAIRING_MS = 5 * 60_000
/** An unlocked phone locks itself after this long without a request or an answer. */
export const LOCK_MS = 10 * 60_000
/** A card has to reach the phone whole, or it can't be answered there. */
const MAX_CARD = 200_000
const PING_MS = 30_000
const SLOWEST_RETRY_MS = 60_000
/** Failed tries of the QR code's secret before it's no good any more. */
const MAX_PAIRING_TRIES = 5

/** What Bol lets a phone see and do (see session.ts). */
export type PhoneHost = {
	tasks(): PhoneTask[]
	cards(): PhoneCard[]
	/** Neither can be a yes, an undo or a card's answer. */
	start(args: { text: string }): void
	/** Whether that task is still there. */
	message(args: { job: string; text: string }): boolean
	answer(args: { id: string; isApproved: boolean }): void
}

export type PhoneSettings = { isEnabled: boolean; relay: string; page: string }

/** Why the last pairing didn't happen. */
type PairingEnd = 'done' | 'cancelled' | 'expired' | 'failed'
export type PhoneEvent =
	| {
			type: 'phones'
			/** `refused`: the relay knows this meeting place by another Mac. */
			line: 'off' | 'connecting' | 'connected' | 'refused' | 'badAddress'
			phones: { id: string; name: string; pairedAt: number; usedAt: number; isOnline: boolean }[]
	  }
	/** `link` goes in the QR code; `code` is what both screens must show. */
	| { type: 'phonePairing'; step: 'scan'; link: string; until: number }
	| { type: 'phonePairing'; step: 'compare'; name: string; code: string }
	| { type: 'phonePairing'; step: 'passkey'; name: string }
	| { type: 'phonePairing'; step: PairingEnd }

type Pairing = {
	secret: Bytes
	hash: string
	until: number
	tries: number
	/** The one connection that proved it has the code; the code works for no other after that. */
	link: Link | null
	name: string
	isAllowed: boolean
	id: string
	nonce: string
}

/** One phone's connection, from the relay telling of it to its end. */
type Link = {
	conn: string
	hash: string
	kind: 'pair' | 'session' | null
	phone: string | null
	handshake: Awaited<ReturnType<typeof macHandshake>> | null
	channel: Channel | null
	/** The Mac has read something only the holder of the secret could have sent. */
	isProven: boolean
	/** What the next unlock must sign; null once used or while unlocked. */
	unlockNonce: string | null
	unlockedAt: number | null
	/** Each card as it was sent, and what a yes to it must sign. */
	cards: Map<string, { card: string; nonce: string }>
	tasks: string
	/** Its messages are handled one after another. */
	last: Promise<void>
	isClosed: boolean
}

type RelayMessage = { ok?: true; open?: string; hash?: string; from?: string; data?: string; shut?: string }

const newNonce = () => toBase64({ bytes: randomBytes({ length: 32 }) })

export class PhoneAccess {
	private host: PhoneHost
	private phones: Phones
	private emit: (event: PhoneEvent) => void
	private now: () => number
	private settings: PhoneSettings = { isEnabled: false, relay: '', page: '' }
	private relay: string | null = null
	private page: string | null = null
	private socket: WebSocket | null = null
	private isConnected = false
	private isRefused = false
	private retries = 0
	private retryTimer: Timer | null = null
	private pingTimer: Timer | null = null
	private isPongDue = false
	private links = new Map<string, Link>()
	private pairing: Pairing | null = null
	private pairingTimer: Timer | null = null
	private isSyncDue = false

	constructor({
		host,
		phones,
		emit,
		now = Date.now,
	}: {
		host: PhoneHost
		phones: Phones
		emit: (event: PhoneEvent) => void
		now?: () => number
	}) {
		this.host = host
		this.phones = phones
		this.emit = emit
		this.now = now
	}

	// MARK: From the app

	/** What Settings says. With phone access off, or no address, there's no connection at all. */
	configure(settings: PhoneSettings) {
		const relay = relayAddress({ text: settings.relay })
		const page = pageAddress({ text: settings.page })
		const isSame = settings.isEnabled === this.settings.isEnabled && relay === this.relay && page === this.page
		this.settings = settings
		this.relay = relay
		this.page = page
		if (isSame && (this.socket != null || this.retryTimer != null)) return this.tell()
		this.disconnect()
		if (this.isWanted()) this.connect()
		this.tell()
	}

	/** Makes a QR code's link. An earlier one stops working. */
	async pair() {
		this.endPairing({ step: null })
		if (this.page == null || this.relay == null || !this.isConnected) return this.emitStep('failed')
		const secret = randomBytes({ length: 32 })
		const hash = await tokenHash({ token: await relayToken({ secret }) })
		const until = this.now() + PAIRING_MS
		this.pairing = {
			secret,
			hash,
			until,
			tries: 0,
			link: null,
			name: '',
			isAllowed: false,
			id: toBase64({ bytes: randomBytes({ length: 12 }) }),
			nonce: newNonce(),
		}
		this.startPairingTimer()
		this.sendAllowed()
		const link = pairingLink({ page: this.page, relay: this.relay, room: this.phones.room, secret })
		this.emit({ type: 'phonePairing', step: 'scan', link, until })
	}

	/** The user compared the digits and pressed Allow or Don't, with their own hand (the app checks that). */
	async allow({ isAllowed }: { isAllowed: boolean }) {
		const { pairing } = this
		if (pairing?.link == null || pairing.name === '' || pairing.isAllowed) return
		if (!isAllowed) return this.endPairing({ step: 'cancelled' })
		pairing.isAllowed = true
		await this.send({ link: pairing.link, message: { type: 'allowed', phone: pairing.id, nonce: pairing.nonce } })
		this.emit({ type: 'phonePairing', step: 'passkey', name: pairing.name })
	}

	cancelPairing() {
		if (this.pairing != null) this.endPairing({ step: 'cancelled' })
	}

	/** Out at once: here first, then at the relay. */
	async remove({ id }: { id: string }) {
		const saved = this.phones.remove({ id })
		for (const link of this.links.values()) if (link.phone === id) this.shut({ link })
		this.sendAllowed()
		log({ msg: 'phone removed' })
		this.tell()
		await saved
	}

	/** Something a phone shows may have changed. */
	changed() {
		if (this.isSyncDue) return
		this.isSyncDue = true
		setTimeout(() => {
			this.isSyncDue = false
			for (const link of this.links.values()) void this.sync({ link })
		}, 100)
	}

	/** Now and then: pairings unused for 30 days end, and phones left open lock. */
	tick() {
		if (this.phones.prune({ now: this.now() })) {
			log({ msg: 'a phone left unused was removed' })
			for (const link of this.links.values())
				if (link.phone != null && this.phones.find({ id: link.phone, now: this.now() }) == null)
					this.shut({ link })
			this.sendAllowed()
			this.tell()
		}
		for (const link of this.links.values()) this.isUnlocked({ link })
	}

	close() {
		this.endPairing({ step: null })
		this.disconnect()
	}

	/** Every phone, and how the line stands. */
	tell() {
		const online = new Set([...this.links.values()].filter(({ isProven }) => isProven).map(({ phone }) => phone))
		const isMissing = this.relay == null || this.page == null
		this.emit({
			type: 'phones',
			line: !this.settings.isEnabled
				? 'off'
				: isMissing
					? this.settings.relay.trim() === '' || this.settings.page.trim() === ''
						? 'off'
						: 'badAddress'
					: this.isRefused
						? 'refused'
						: this.isConnected
							? 'connected'
							: 'connecting',
			phones: this.phones.list({ now: this.now() }).map(({ id, name, pairedAt, usedAt }) => ({
				id,
				name,
				pairedAt,
				usedAt,
				isOnline: online.has(id),
			})),
		})
	}

	// MARK: The relay

	private isWanted = () => this.settings.isEnabled && this.relay != null && this.page != null

	private connect() {
		this.retryTimer = null
		const socket = new WebSocket(`${this.relay}/r/${this.phones.room}`)
		this.socket = socket
		const isCurrent = () => this.socket === socket
		socket.onopen = () => {
			if (isCurrent()) socket.send(JSON.stringify({ as: 'mac', token: this.phones.token }))
		}
		socket.onmessage = ({ data }) => {
			if (!isCurrent() || typeof data !== 'string') return
			if (data === 'pong') this.isPongDue = false
			else this.received({ text: data })
		}
		socket.onclose = ({ code }) => {
			if (!isCurrent()) return
			const wasConnected = this.isConnected
			this.drop()
			// 4003: another Mac's token is known there. Only another address, or turning it off and on, helps.
			this.isRefused = code === 4003
			if (wasConnected) log({ msg: `phone relay: closed (${code})` })
			if (!this.isRefused && this.isWanted()) {
				const wait = Math.min(SLOWEST_RETRY_MS, 1000 * 2 ** this.retries++)
				this.retryTimer = setTimeout(() => this.connect(), wait * (0.75 + Math.random() / 2))
			}
			this.tell()
		}
		socket.onerror = () => {} // its close follows
	}

	private disconnect() {
		if (this.retryTimer != null) clearTimeout(this.retryTimer)
		this.retryTimer = null
		this.retries = 0
		this.isRefused = false
		const { socket } = this
		this.drop()
		socket?.close(1000)
	}

	/** Forgets the connection and everything that went over it. */
	private drop() {
		this.socket = null
		this.isConnected = false
		if (this.pingTimer != null) clearInterval(this.pingTimer)
		this.pingTimer = null
		for (const link of this.links.values()) link.isClosed = true
		this.links.clear()
		// Its phone is gone, and the code was used: it takes a new one.
		if (this.pairing?.link != null) this.endPairing({ step: 'failed' })
	}

	private ping() {
		if (this.isPongDue) return this.socket?.close()
		this.isPongDue = true
		this.socket?.send('ping')
	}

	private received({ text }: { text: string }) {
		let message: RelayMessage
		try {
			message = JSON.parse(text)
		} catch {
			return
		}
		if (message.ok === true && !this.isConnected) {
			this.isConnected = true
			this.isPongDue = false
			this.retries = 0
			this.pingTimer = setInterval(() => this.ping(), PING_MS)
			this.sendAllowed()
			log({ msg: 'phone relay: connected' })
			this.tell()
		}
		if (typeof message.open === 'string' && typeof message.hash === 'string') {
			this.links.set(message.open, {
				conn: message.open,
				hash: message.hash,
				kind: null,
				phone: null,
				handshake: null,
				channel: null,
				isProven: false,
				unlockNonce: null,
				unlockedAt: null,
				cards: new Map(),
				tasks: '',
				last: Promise.resolve(),
				isClosed: false,
			})
		}
		if (typeof message.shut === 'string') {
			const link = this.links.get(message.shut)
			if (link != null) this.forget({ link })
		}
		const link = message.from == null ? undefined : this.links.get(message.from)
		const { data } = message
		if (link == null || typeof data !== 'string') return
		link.last = link.last
			.then(() => this.fromPhone({ link, data }))
			.catch((e) => {
				// Whatever it was, it wasn't a phone doing what it should: that connection is over.
				log({ msg: `phone: connection ended (${(e as Error).name}: ${reasonOf({ error: e })})` })
				if (link.kind === 'pair') this.pairingFailed({ link })
				this.shut({ link })
			})
	}

	/** Whom the relay may let through. Hashes only. */
	private sendAllowed() {
		if (!this.isConnected) return
		const allow = this.phones
			.list({ now: this.now() })
			.map(({ tokenHash }): { hash: string; until: number | null } => ({ hash: tokenHash, until: null }))
		if (this.pairing != null) allow.push({ hash: this.pairing.hash, until: this.pairing.until })
		this.socket?.send(JSON.stringify({ allow }))
	}

	private sendTo({ link, data }: { link: Link; data: string }) {
		if (!link.isClosed) this.socket?.send(JSON.stringify({ to: link.conn, data }))
	}

	private shut({ link }: { link: Link }) {
		if (link.isClosed) return
		this.socket?.send(JSON.stringify({ to: link.conn, shut: true }))
		this.forget({ link })
	}

	private forget({ link }: { link: Link }) {
		link.isClosed = true
		this.links.delete(link.conn)
		if (this.pairing?.link === link) this.endPairing({ step: 'failed' })
		if (link.isProven) this.tell()
	}

	// MARK: A phone

	private async send({ link, message }: { link: Link; message: MacMessage }) {
		const { channel } = link
		if (channel == null || link.isClosed) return
		this.sendTo({ link, data: await channel.seal({ text: JSON.stringify(message) }) })
	}

	private async fromPhone({ link, data }: { link: Link; data: string }) {
		if (link.isClosed) return
		if (link.handshake == null) {
			const hello = readHello({ text: data })
			link.kind = hello.kind
			const secret = await this.secretFor({ link, phone: hello.phone })
			link.phone = hello.phone
			link.handshake = await macHandshake({
				kind: hello.kind,
				room: this.phones.room,
				phone: hello.phone,
				secret,
				commitment: hello.commitment,
			})
			return this.sendTo({ link, data: link.handshake.answer })
		}
		if (link.channel == null) {
			link.channel = await link.handshake.finish({ reply: data })
			return
		}
		const message = PhoneMessage.parse(JSON.parse(await link.channel.open({ sealed: data })))
		if (link.isClosed) return
		if (!link.isProven) {
			link.isProven = true
			if (link.kind === 'session') this.tell()
		}
		if (link.kind === 'pair') return this.pairingMessage({ link, message })
		await this.sessionMessage({ link, message })
	}

	private async secretFor({ link, phone }: { link: Link; phone: string | null }): Promise<CryptoKey> {
		if (link.kind === 'pair') {
			const { pairing } = this
			if (pairing == null || this.now() >= pairing.until || pairing.link != null || link.hash !== pairing.hash)
				throw new Refusal('no pairing under way')
			return secretKey({ secret: pairing.secret })
		}
		const found = this.phones.find({ id: phone ?? '', now: this.now() })
		if (found == null || found.tokenHash !== link.hash) throw new Refusal('not a paired phone')
		return secretKey({ secret: fromBase64({ text: found.secret }) })
	}

	// MARK: Pairing

	private async pairingMessage({ link, message }: { link: Link; message: PhoneMessage }) {
		const { pairing } = this
		if (pairing == null || this.now() >= pairing.until) throw new Refusal('no pairing under way')
		if (message.type === 'pair' && pairing.link == null) {
			// Used up, whatever comes of it.
			pairing.link = link
			pairing.secret.fill(0)
			pairing.until = this.now() + PAIRING_MS
			this.startPairingTimer()
			const code = await link.channel!.code()
			if (this.pairing !== pairing) return
			pairing.name = phoneName({ text: message.name })
			this.emit({ type: 'phonePairing', step: 'compare', name: pairing.name, code })
			return
		}
		if (message.type !== 'passkey' || pairing.link !== link || !pairing.isAllowed)
			throw new Refusal('out of turn while pairing')
		const origin = new URL(this.page!).origin
		const challenge = await challengeFor({ purpose: 'register', channel: link.channel!.id, nonce: pairing.nonce })
		const passkey = await readRegistration({ registration: message.registration, challenge, origin })
		const secret = await link.channel!.pairingSecret()
		const phone: Phone = {
			id: pairing.id,
			name: pairing.name,
			secret: toBase64({ bytes: secret }),
			tokenHash: await tokenHash({ token: await relayToken({ secret }) }),
			passkey,
			pairedAt: this.now(),
			usedAt: this.now(),
		}
		// Cancelled, or out of time, while that was checked.
		if (this.pairing !== pairing || link.isClosed) return
		void this.phones.add({ phone })
		await this.send({ link, message: { type: 'paired' } })
		log({ msg: 'phone paired' })
		pairing.link = null
		this.endPairing({ step: 'done' })
		this.tell()
	}

	/** Whoever tries the code without knowing the secret gets a few goes; one who used it wrongly gets none. */
	private pairingFailed({ link }: { link: Link }) {
		const { pairing } = this
		if (pairing == null || (pairing.link != null && pairing.link !== link)) return
		if (pairing.link === link || ++pairing.tries >= MAX_PAIRING_TRIES) this.endPairing({ step: 'failed' })
	}

	private startPairingTimer() {
		if (this.pairingTimer != null) clearTimeout(this.pairingTimer)
		this.pairingTimer = setTimeout(() => this.endPairing({ step: 'expired' }), PAIRING_MS)
	}

	private emitStep(step: PairingEnd) {
		this.emit({ type: 'phonePairing', step })
	}

	/** `step` null: without a word, as another takes its place. */
	private endPairing({ step }: { step: PairingEnd | null }) {
		const { pairing } = this
		if (this.pairingTimer != null) clearTimeout(this.pairingTimer)
		this.pairingTimer = null
		this.pairing = null
		if (pairing == null) return
		pairing.secret.fill(0)
		const { link } = pairing
		if (link != null && !link.isClosed)
			void this.send({ link, message: { type: 'refused', text: 'Not paired.' } }).then(() => this.shut({ link }))
		this.sendAllowed()
		if (step != null) this.emitStep(step)
	}

	// MARK: A paired phone

	private async sessionMessage({ link, message }: { link: Link; message: PhoneMessage }) {
		const phone = this.phones.find({ id: link.phone ?? '', now: this.now() })
		if (phone == null) throw new Refusal('not a paired phone')
		if (message.type === 'pair' || message.type === 'passkey') throw new Refusal('out of turn')
		if (message.type === 'here') return this.lock({ link })
		if (message.type === 'unlock') return this.unlock({ link, phone, proof: message.proof })
		const isOk = this.isUnlocked({ link })
		if (!isOk) return this.done({ link, id: message.id, isOk, text: 'Unlock first.' })
		link.unlockedAt = this.now()
		switch (message.type) {
			case 'start':
				this.host.start({ text: message.text })
				log({ msg: 'phone: started a task' })
				return this.done({ link, id: message.id, isOk: true, text: '' })
			case 'message': {
				const isThere = this.host.message({ job: message.job, text: message.text })
				const text = isThere ? '' : 'That task is no longer there.'
				return this.done({ link, id: message.id, isOk: isThere, text })
			}
			case 'no':
				if (this.current({ card: message.card }) == null) return this.isGone({ link, message })
				this.host.answer({ id: message.card, isApproved: false })
				return this.done({ link, id: message.id, isOk: true, text: '' })
			case 'yes':
				return this.yes({ link, phone, message })
		}
	}

	private async done({ link, id, isOk, text }: { link: Link; id: number; isOk: boolean; text: string }) {
		await this.send({ link, message: { type: 'done', id, isOk, text } })
	}

	private async lock({ link }: { link: Link }) {
		link.unlockedAt = null
		link.unlockNonce = newNonce()
		link.cards.clear()
		link.tasks = ''
		await this.send({ link, message: { type: 'locked', nonce: link.unlockNonce } })
	}

	private isUnlocked({ link }: { link: Link }): boolean {
		if (link.unlockedAt == null) return false
		if (this.now() - link.unlockedAt < LOCK_MS) return true
		void this.lock({ link })
		return false
	}

	private async unlock({ link, phone, proof }: { link: Link; phone: Phone; proof: Proof }) {
		const nonce = link.unlockNonce
		link.unlockNonce = null // good for one try
		if (nonce == null) return
		const challenge = await challengeFor({ purpose: 'unlock', channel: link.channel!.id, nonce })
		const count = await this.check({ phone, proof, challenge })
		if (count == null) return this.lock({ link })
		if (link.isClosed || this.phones.find({ id: phone.id, now: this.now() }) == null) return
		link.unlockedAt = this.now()
		void this.phones.used({ id: phone.id, now: this.now(), count })
		await this.send({ link, message: { type: 'unlocked' } })
		await this.sync({ link })
		this.tell()
	}

	/** The passkey's new count, or null if the signature doesn't count. */
	private async check({ phone, proof, challenge }: { phone: Phone; proof: Proof; challenge: Bytes }) {
		try {
			return await checkProof({ proof, passkey: phone.passkey, challenge })
		} catch (e) {
			log({ msg: `phone: refused a passkey (${reasonOf({ error: e })})` })
			return null
		}
	}

	/** A card that's waiting, exactly as a phone is shown it. */
	private current({ card }: { card: string }): string | null {
		const found = this.host.cards().find(({ id }) => id === card)
		return found == null ? null : JSON.stringify(found)
	}

	private async isGone({ link, message }: { link: Link; message: { id: number } }) {
		await this.done({ link, id: message.id, isOk: false, text: 'That’s no longer waiting for an answer.' })
		await this.sync({ link })
	}

	private async yes({
		link,
		phone,
		message,
	}: {
		link: Link
		phone: Phone
		message: Extract<PhoneMessage, { type: 'yes' }>
	}) {
		const { card: id, proof } = message
		const shown = link.cards.get(id)
		// Good for one try: another needs the card, and a new number, sent again.
		if (shown != null) link.cards.set(id, { card: '', nonce: '' })
		if (shown == null || this.current({ card: id }) !== shown.card) return this.isGone({ link, message })
		const challenge = await challengeFor({
			purpose: 'approve',
			channel: link.channel!.id,
			nonce: shown.nonce,
			about: shown.card,
		})
		const count = await this.check({ phone, proof, challenge })
		if (count == null) {
			await this.done({
				link,
				id: message.id,
				isOk: false,
				text: 'That wasn’t confirmed, so nothing was approved.',
			})
			return this.sync({ link })
		}
		// The check took a moment: the phone may be gone, or the card answered on the Mac or replaced by another.
		const isStillPaired = this.phones.find({ id: phone.id, now: this.now() }) != null && !link.isClosed
		if (!isStillPaired || this.current({ card: id }) !== shown.card) return this.isGone({ link, message })
		void this.phones.used({ id: phone.id, now: this.now(), count })
		this.host.answer({ id, isApproved: true })
		await this.done({ link, id: message.id, isOk: true, text: '' })
		await this.sync({ link })
	}

	/** Sends an unlocked phone what changed since it was last told. */
	private async sync({ link }: { link: Link }) {
		if (link.isClosed || !this.isUnlocked({ link })) return
		const sending: Promise<void>[] = []
		const tasks = this.host.tasks()
		const all = JSON.stringify(tasks)
		if (all !== link.tasks) {
			link.tasks = all
			sending.push(this.send({ link, message: { type: 'tasks', tasks } }))
		}
		const cards = this.host.cards()
		for (const id of [...link.cards.keys()]) {
			if (cards.some((card) => card.id === id)) continue
			link.cards.delete(id)
			sending.push(this.send({ link, message: { type: 'cardGone', id } }))
		}
		for (const card of cards) {
			const text = JSON.stringify(card)
			if (link.cards.get(card.id)?.card === text) continue
			const nonce = newNonce()
			link.cards.set(card.id, { card: text, nonce })
			const isWhole = utf8(text).length <= MAX_CARD
			sending.push(
				this.send({
					link,
					message: isWhole
						? { type: 'card', id: card.id, card: text, nonce }
						: { type: 'longCard', id: card.id, title: card.title.slice(0, 200) },
				}),
			)
		}
		await Promise.all(sending)
	}
}

class Refusal extends Error {}

/** For the log: what was wrong, never what was said. */
function reasonOf({ error }: { error: unknown }): string {
	return error instanceof Refusal || error instanceof PasskeyError ? error.message : 'unexpected'
}

/** What the phone calls itself goes on the Mac's screen: one short line, nothing that reorders it. */
function phoneName({ text }: { text: string }): string {
	const name = text
		.replace(/[^\p{L}\p{N} .,'’()+-]/gu, ' ')
		.replace(/ +/g, ' ')
		.trim()
		.slice(0, 40)
	return name === '' ? 'A phone' : name
}
