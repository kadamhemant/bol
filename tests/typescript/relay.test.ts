import { afterEach, expect, mock, test } from 'bun:test'
import { CLOSED, MAX_FROM_PHONE, newSeat, Relay, type Room, type Socket, type Stored } from '../../relay/core'
import { tokenHash } from '../../src/typescript/phone/channel'

// The relay's own rules, without a network; phone.test.ts runs it over real sockets.

class FakeSocket implements Socket {
	seat
	got: Record<string, unknown>[] = []
	closed: number | null = null
	constructor(
		private all: Set<FakeSocket>,
		now: number,
	) {
		this.seat = newSeat({ now })
		all.add(this)
	}
	send(text: string) {
		this.got.push(JSON.parse(text))
	}
	close(code: number) {
		this.closed ??= code
		this.all.delete(this)
	}
}

function setUp() {
	const clock = { now: 1_000_000 }
	const all = new Set<FakeSocket>()
	let stored: Stored | null = null
	const room: Room = {
		sockets: () => [...all],
		load: async () => structuredClone(stored),
		save: async (value) => void (stored = structuredClone(value)),
	}
	const relay = new Relay(room, () => clock.now)
	const join = async ({ as, token }: { as: string; token: string }) => {
		const socket = new FakeSocket(all, clock.now)
		await relay.received({ socket, text: JSON.stringify({ as, token }) })
		return socket
	}
	const say = (socket: FakeSocket, message: object) => relay.received({ socket, text: JSON.stringify(message) })
	return { clock, all, relay, join, say, stored: () => stored }
}

test('only the first Mac is this place’s Mac, and only whom it lets in gets in', async () => {
	const { join, say, stored, clock } = setUp()
	const early = await join({ as: 'phone', token: 'phone' })
	expect(early.closed).toBe(CLOSED.refused)
	const mac = await join({ as: 'mac', token: 'mac' })
	expect(mac.got).toEqual([{ ok: true }])
	const impostor = await join({ as: 'mac', token: 'other' })
	expect([impostor.closed, impostor.got, mac.closed]).toEqual([CLOSED.refused, [], null])

	const until = clock.now + 1000
	await say(mac, { allow: [{ hash: await tokenHash({ token: 'phone' }), until }, { hash: 'nonsense' }, null] })
	const phone = await join({ as: 'phone', token: 'phone' })
	expect(phone.got).toEqual([{ ok: true, mac: true }])
	await say(phone, { data: 'scrambled' })
	expect(mac.got.at(-1)).toEqual({ from: phone.seat.conn, data: 'scrambled' })
	await say(mac, { to: phone.seat.conn, data: 'back' })
	expect(phone.got.at(-1)).toEqual({ data: 'back' })
	// A phone can't speak for the Mac.
	await say(phone, { allow: [] })
	expect(phone.closed).toBe(CLOSED.wrong)
	clock.now = until
	expect((await join({ as: 'phone', token: 'phone' })).closed).toBe(CLOSED.refused)
	expect(JSON.stringify(stored())).not.toContain('"phone"')
	expect(stored()!.mac).toBe(await tokenHash({ token: 'mac' }))
})

test('whoever is taken off the list is out at once, and phones wait for a Mac that’s away', async () => {
	const { join, say, relay, all } = setUp()
	const mac = await join({ as: 'mac', token: 'mac' })
	const allow = await Promise.all(
		['a', 'b'].map(async (token) => ({ hash: await tokenHash({ token }), until: null })),
	)
	await say(mac, { allow })
	const [a, b] = [await join({ as: 'phone', token: 'a' }), await join({ as: 'phone', token: 'b' })]
	await say(mac, { allow: allow.slice(0, 1) })
	expect([a.closed, b.closed]).toEqual([null, CLOSED.refused])
	all.delete(mac)
	relay.closed({ socket: mac })
	expect(a.got.at(-1)).toEqual({ mac: false })
	await say(a, { data: 'nobody keeps this' })
	const back = await join({ as: 'mac', token: 'mac' })
	expect(a.got.at(-1)).toEqual({ mac: true })
	expect(back.got).toEqual([{ ok: true }, { open: a.seat.conn, hash: a.seat.hash }])
	const newer = await join({ as: 'mac', token: 'mac' })
	expect([back.closed, newer.closed]).toEqual([CLOSED.replaced, null])
	relay.closed({ socket: back })
	expect(a.got.at(-1)).toEqual({ mac: true }) // not told that the Mac went away
})

test('silent, noisy, oversized and nonsense connections are closed', async () => {
	const { join, say, relay, clock, all } = setUp()
	const mac = await join({ as: 'mac', token: 'mac' })
	await say(mac, { allow: [{ hash: await tokenHash({ token: 'a' }), until: null }] })
	const waiting = Array.from({ length: 8 }, () => new FakeSocket(all, clock.now))
	expect(relay.hasSpace()).toBe(false)
	clock.now += 11_000
	expect(relay.hasSpace()).toBe(true)
	expect(waiting.every(({ closed }) => closed === CLOSED.refused)).toBe(true)

	const noisy = await join({ as: 'phone', token: 'a' })
	for (let i = 0; i < 260; i++) if (noisy.closed == null) await say(noisy, { data: 'x' })
	expect(noisy.closed).toBe(CLOSED.full)
	const long = await join({ as: 'phone', token: 'a' })
	await say(long, { data: 'x'.repeat(MAX_FROM_PHONE) })
	const nonsense = await join({ as: 'phone', token: 'a' })
	await relay.received({ socket: nonsense, text: 'not JSON' })
	expect([long.closed, nonsense.closed, mac.closed]).toEqual([CLOSED.wrong, CLOSED.wrong, null])
	expect((await join({ as: 'admin', token: 'a' })).closed).toBe(CLOSED.refused)
})

// MARK: On Cloudflare

const originals = { Response: globalThis.Response }
afterEach(() => void Object.assign(globalThis, originals))

test('the Cloudflare wrapper does the same, also after a sleep', async () => {
	/** As Cloudflare's: what's attached is copied, and is all that's left after a sleep. */
	class Server {
		attached = ''
		got: string[] = []
		code: number | null = null
		serializeAttachment = (value: unknown) => void (this.attached = JSON.stringify(value))
		deserializeAttachment = () => JSON.parse(this.attached)
		send = (text: string) => {
			if (this.code != null) throw new Error('closed')
			this.got.push(text)
		}
		close = (code: number) => void (this.code ??= code)
	}
	const sockets: Server[] = []
	const disk = new Map<string, unknown>()
	const ctx = {
		acceptWebSocket: (ws: Server) => void sockets.push(ws),
		getWebSockets: () => sockets.filter(({ code }) => code == null),
		setWebSocketAutoResponse() {},
		storage: {
			get: async (key: string) => disk.get(key),
			put: async (key: string, value: unknown) => void disk.set(key, value),
		},
	}
	void mock.module('cloudflare:workers', () => ({
		DurableObject: class {
			constructor(protected ctx: unknown) {}
		},
	}))
	Object.assign(globalThis, {
		WebSocketPair: class {
			0 = {}
			1 = new Server()
		},
		WebSocketRequestResponsePair: class {},
		// Bun's refuses 101, which is what Cloudflare answers an upgrade with.
		Response: class {
			status: number
			constructor(_: unknown, { status = 200 }: { status?: number } = {}) {
				this.status = status
			}
		},
	})
	const worker = await import('../../relay/worker')
	type RoomClass = {
		fetch(): Promise<Response>
		webSocketMessage(ws: unknown, text: string): Promise<void>
		webSocketClose(ws: unknown): void
	}
	const wake = () => new (worker.PhoneRoom as unknown as new (...args: unknown[]) => RoomClass)(ctx, {})
	let room = wake()
	const names: string[] = []
	const ROOMS = { getByName: (name: string) => (names.push(name), { fetch: () => room.fetch() }) }
	const ask = (path: string, headers = {}) =>
		worker.default.fetch(new Request(`https://relay.example.com${path}`, { headers }), { ROOMS } as never)
	const name = 'r'.repeat(22)
	expect((await ask('/')).status).toBe(404)
	expect((await ask('/r/short')).status).toBe(404)
	expect((await ask(`/r/${name}`)).status).toBe(426)
	const join = async (message: object) => {
		expect((await ask(`/r/${name}`, { Upgrade: 'websocket' })).status).toBe(101)
		const ws = sockets.at(-1)!
		await room.webSocketMessage(ws, JSON.stringify(message))
		return ws
	}
	const mac = await join({ as: 'mac', token: 'mac' })
	await room.webSocketMessage(
		mac,
		JSON.stringify({ allow: [{ hash: await tokenHash({ token: 'a' }), until: null }] }),
	)
	const phone = await join({ as: 'phone', token: 'a' })
	expect(phone.got).toEqual(['{"ok":true,"mac":true}'])
	room = wake()
	await room.webSocketMessage(phone, JSON.stringify({ data: 'scrambled' }))
	expect(JSON.parse(mac.got.at(-1)!)).toMatchObject({ data: 'scrambled' })
	expect((await join({ as: 'mac', token: 'other' })).code).toBe(CLOSED.refused)
	mac.code = 1006
	room.webSocketClose(mac)
	expect(phone.got.at(-1)).toBe('{"mac":false}')
	expect(names.every((used) => used === name)).toBe(true)
})
