// The relay between one Mac and its phones, without anything of Cloudflare's or Bun's in it: worker.ts and local.ts
// give it sockets and somewhere to keep a few hashes. It passes on messages it can't read, keeps none of them, and
// logs nothing. Phones and the Mac treat it as hostile (see docs/phone-access.md); what it checks here only keeps
// strangers from getting in the way.

/** What the relay remembers about a connection; it outlives a sleep. */
export type Seat = {
	/** Null until its first message says who it is. */
	as: 'mac' | 'phone' | null
	/** Names a phone's connection to the Mac. */
	conn: string
	/** The SHA-256 of the token it came with. */
	hash: string
	at: number
}
export interface Socket {
	seat: Seat
	send(text: string): void
	close(code: number, reason: string): void
}
/** Everything the relay stores, for one meeting place. */
export type Stored = {
	/** The hash of the first Mac's token to come here: nobody else can be the Mac. */
	mac: string | null
	/** Whom the Mac lets in: hashes, with when that ends (a pairing code) or null. */
	allowed: { hash: string; until: number | null }[]
}
export interface Room {
	sockets(): Socket[]
	load(): Promise<Stored | null>
	save(stored: Stored): Promise<void>
}

export const MAX_FROM_MAC = 512 * 1024
export const MAX_FROM_PHONE = 32 * 1024
const MAX_PHONES = 8
const MAX_WAITING = 8
const MAX_ALLOWED = 32
/** How long a connection may stay without saying who it is. */
const INTRODUCE_MS = 10_000
const MAX_PER_MINUTE = 240

export const CLOSED = { replaced: 4000, ended: 4001, refused: 4003, full: 4008, wrong: 4400 } as const

const HASH = /^[\w-]{43}$/

export const newSeat = ({ now }: { now: number }): Seat => ({ as: null, conn: crypto.randomUUID(), hash: '', at: now })

async function hashOf(token: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)))
	return btoa(String.fromCharCode(...digest))
		.replaceAll('+', '-')
		.replaceAll('/', '_')
		.replaceAll('=', '')
}

export class Relay {
	/** Messages in the current minute; forgotten in a sleep, which is a pause anyway. */
	private counts = new Map<string, { since: number; count: number }>()
	/** Everything happens in order: a phone the Mac just removed can't slip in between. */
	private last: Promise<void> = Promise.resolve()

	constructor(
		private room: Room,
		private now: () => number = Date.now,
	) {}

	/** Whether another connection may come in. */
	hasSpace(): boolean {
		this.sweep()
		return this.room.sockets().filter(({ seat }) => seat.as == null).length < MAX_WAITING
	}

	/** Closes connections that never said who they are. */
	sweep() {
		for (const socket of this.room.sockets())
			if (socket.seat.as == null && this.now() - socket.seat.at > INTRODUCE_MS)
				socket.close(CLOSED.refused, 'said nothing')
	}

	received({ socket, text }: { socket: Socket; text: string }): Promise<void> {
		this.last = this.last.then(() => this.handle({ socket, text })).catch(() => socket.close(CLOSED.wrong, 'wrong'))
		return this.last
	}

	closed({ socket }: { socket: Socket }) {
		const { as, conn } = socket.seat
		this.counts.delete(conn)
		if (as === 'phone') this.mac({ except: socket })?.send(JSON.stringify({ shut: conn }))
		if (as === 'mac' && this.mac({ except: socket }) == null)
			for (const phone of this.phones()) phone.send(JSON.stringify({ mac: false }))
	}

	private mac({ except }: { except?: Socket } = {}) {
		return this.room.sockets().find((socket) => socket.seat.as === 'mac' && socket !== except)
	}
	private phones() {
		return this.room.sockets().filter(({ seat }) => seat.as === 'phone')
	}

	private async handle({ socket, text }: { socket: Socket; text: string }) {
		const { as, conn } = socket.seat
		if (text.length > (as === 'mac' ? MAX_FROM_MAC : MAX_FROM_PHONE)) return socket.close(CLOSED.wrong, 'too long')
		if (as !== 'mac' && this.isTooMany({ conn })) return socket.close(CLOSED.full, 'too many messages')
		const message = JSON.parse(text) as Record<string, unknown>
		if (as == null) return this.introduce({ socket, message })
		if (as === 'phone') {
			if (typeof message.data !== 'string') return socket.close(CLOSED.wrong, 'wrong')
			this.mac()?.send(JSON.stringify({ from: conn, data: message.data }))
			return
		}
		if (Array.isArray(message.allow)) return this.allow({ allowed: message.allow })
		const phone = this.phones().find(({ seat }) => seat.conn === message.to)
		if (typeof message.data === 'string') phone?.send(JSON.stringify({ data: message.data }))
		else if (message.shut === true) phone?.close(CLOSED.ended, 'ended by the Mac')
	}

	private async introduce({ socket, message }: { socket: Socket; message: Record<string, unknown> }) {
		const { as, token } = message
		if (typeof token !== 'string' || token.length > 100) return socket.close(CLOSED.refused, 'refused')
		const hash = await hashOf(token)
		const stored = (await this.room.load()) ?? { mac: null, allowed: [] }
		if (as === 'mac') {
			if (stored.mac == null) await this.room.save({ ...stored, mac: hash })
			else if (stored.mac !== hash) return socket.close(CLOSED.refused, 'refused')
			const earlier = this.mac()
			socket.seat = { ...socket.seat, as, hash }
			earlier?.close(CLOSED.replaced, 'connected again')
			socket.send(JSON.stringify({ ok: true }))
			for (const phone of this.phones()) {
				socket.send(JSON.stringify({ open: phone.seat.conn, hash: phone.seat.hash }))
				phone.send(JSON.stringify({ mac: true }))
			}
			return
		}
		const isAllowed = stored.allowed.some(
			(entry) => entry.hash === hash && (entry.until == null || this.now() < entry.until),
		)
		if (as !== 'phone' || !isAllowed) return socket.close(CLOSED.refused, 'refused')
		if (this.phones().length >= MAX_PHONES) return socket.close(CLOSED.full, 'full')
		socket.seat = { ...socket.seat, as, hash }
		const mac = this.mac()
		mac?.send(JSON.stringify({ open: socket.seat.conn, hash }))
		socket.send(JSON.stringify({ ok: true, mac: mac != null }))
	}

	/** The Mac's whole list, in place of the last one. Whoever isn't on it is out at once. */
	private async allow({ allowed }: { allowed: unknown[] }) {
		const entries = allowed.slice(0, MAX_ALLOWED).flatMap((entry) => {
			const { hash, until } = (entry ?? {}) as Record<string, unknown>
			if (typeof hash !== 'string' || !HASH.test(hash)) return []
			return [{ hash, until: typeof until === 'number' ? until : null }]
		})
		const stored = await this.room.load()
		await this.room.save({ mac: stored?.mac ?? null, allowed: entries })
		for (const phone of this.phones())
			if (!entries.some(({ hash }) => hash === phone.seat.hash)) phone.close(CLOSED.refused, 'refused')
	}

	private isTooMany({ conn }: { conn: string }): boolean {
		const now = this.now()
		const minute = this.counts.get(conn)
		if (minute == null || now - minute.since > 60_000) {
			this.counts.set(conn, { since: now, count: 1 })
			return false
		}
		return ++minute.count > MAX_PER_MINUTE
	}
}

/** The meeting place in a request's path, "/r/<room>", or null. */
export function roomOf({ url }: { url: string }): string | null {
	return /^\/r\/([\w-]{22})$/.exec(new URL(url).pathname)?.[1] ?? null
}
