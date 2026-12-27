// The relay on this Mac, for trying phone access without anything going online: 127.0.0.1 only.
// Usage: bun relay/local.ts [port]

import { newSeat, Relay, roomOf, type Room, type Socket, type Stored } from './core'

export function serveRelay({
	port,
	now = Date.now,
	pass = ({ text }) => [text],
}: {
	port: number
	now?: () => number
	/** For tests: what a hostile relay sends on in place of each message. */
	pass?: (args: { to: 'mac' | 'phone'; text: string }) => string[]
}) {
	type Data = { room: string }
	/** Everything the relay keeps, to look at in tests. */
	const stored = new Map<string, Stored>()
	const rooms = new Map<string, { relay: Relay; sockets: Map<unknown, Socket> }>()
	const roomFor = (name: string) => {
		const existing = rooms.get(name)
		if (existing != null) return existing
		const sockets = new Map<unknown, Socket>()
		const room: Room = {
			sockets: () => [...sockets.values()],
			load: async () => structuredClone(stored.get(name) ?? null),
			save: async (value) => void stored.set(name, structuredClone(value)),
		}
		const made = { relay: new Relay(room, now), sockets }
		rooms.set(name, made)
		return made
	}
	const server = Bun.serve<Data>({
		hostname: '127.0.0.1',
		port,
		fetch(request, server) {
			const room = roomOf({ url: request.url })
			if (room == null) return new Response('Not found', { status: 404 })
			if (!roomFor(room).relay.hasSpace()) return new Response('Too many connections', { status: 429 })
			if (server.upgrade(request, { data: { room } })) return undefined
			return new Response('Expected WebSocket', { status: 426 })
		},
		websocket: {
			open(ws) {
				const socket: Socket = {
					seat: newSeat({ now: now() }),
					send: (text) => {
						for (const sent of pass({ to: socket.seat.as ?? 'phone', text })) ws.send(sent)
					},
					close: (code, reason) => ws.close(code, reason),
				}
				roomFor(ws.data.room).sockets.set(ws, socket)
			},
			message(ws, message) {
				if (message === 'ping') return void ws.send('pong')
				const { relay, sockets } = roomFor(ws.data.room)
				const socket = sockets.get(ws)
				if (socket != null && typeof message === 'string') void relay.received({ socket, text: message })
				else ws.close(4400, 'wrong')
			},
			close(ws) {
				const { relay, sockets } = roomFor(ws.data.room)
				const socket = sockets.get(ws)
				sockets.delete(ws)
				if (socket != null) relay.closed({ socket })
			},
		},
	})
	return { server, stored, address: `ws://127.0.0.1:${server.port}` }
}

if (import.meta.main) {
	const { address } = serveRelay({ port: Number(process.argv[2] ?? 8788) })
	console.log(`relay: ${address}`)
}
