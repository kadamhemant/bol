// The relay on Cloudflare: one Durable Object per meeting place, which sleeps while nobody says anything. It hasn't
// run on Cloudflare yet; tests/typescript/relay.test.ts runs it against stand-ins for the parts it uses.

/// <reference path="./cloudflare.d.ts" />

import { DurableObject } from 'cloudflare:workers'
import { newSeat, Relay, roomOf, type Room, type Seat, type Socket, type Stored } from './core'

type Env = { ROOMS: DurableObjectNamespace }

export default {
	fetch(request: Request, env: Env): Response | Promise<Response> {
		const room = roomOf({ url: request.url })
		if (room == null) return new Response('Not found', { status: 404 })
		if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 })
		return env.ROOMS.getByName(room).fetch(request)
	},
}

export class PhoneRoom extends DurableObject<Env> implements Room {
	private relay = new Relay(this)

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env)
		// Answered without waking up, so an open line costs nothing.
		ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
	}

	override async fetch(): Promise<Response> {
		if (!this.relay.hasSpace()) return new Response('Too many connections', { status: 429 })
		const { 0: client, 1: server } = new WebSocketPair()
		this.ctx.acceptWebSocket(server)
		server.serializeAttachment(newSeat({ now: Date.now() }))
		return new Response(null, { status: 101, webSocket: client } as ResponseInit)
	}

	async webSocketMessage(ws: HibernatingSocket, message: string | ArrayBuffer) {
		if (typeof message === 'string') await this.relay.received({ socket: asSocket(ws), text: message })
		else ws.close(4400, 'wrong')
	}
	webSocketClose(ws: HibernatingSocket) {
		this.relay.closed({ socket: asSocket(ws) })
	}
	webSocketError(ws: HibernatingSocket) {
		this.relay.closed({ socket: asSocket(ws) })
	}

	sockets = () => this.ctx.getWebSockets().map(asSocket)
	load = async () => (await this.ctx.storage.get<Stored>('room')) ?? null
	save = (stored: Stored) => this.ctx.storage.put('room', stored)
}

/** The same object for the same connection, so two can be compared. */
const known = new WeakMap<HibernatingSocket, Socket>()
function asSocket(ws: HibernatingSocket): Socket {
	const earlier = known.get(ws)
	if (earlier != null) return earlier
	const socket: Socket = {
		get seat() {
			return ws.deserializeAttachment() as Seat
		},
		set seat(seat) {
			ws.serializeAttachment(seat)
		},
		// One that just went away is no reason to fail the other side.
		send: (text) => {
			try {
				ws.send(text)
			} catch {}
		},
		close: (code, reason) => {
			try {
				ws.close(code, reason)
			} catch {}
		},
	}
	known.set(ws, socket)
	return socket
}
