// The few Cloudflare types worker.ts uses, so checking it needs no extra package.

interface HibernatingSocket {
	send(text: string): void
	close(code?: number, reason?: string): void
	serializeAttachment(value: unknown): void
	deserializeAttachment(): unknown
}
interface DurableObjectState {
	acceptWebSocket(ws: HibernatingSocket): void
	getWebSockets(): HibernatingSocket[]
	setWebSocketAutoResponse(pair: WebSocketRequestResponsePair): void
	storage: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }
}
interface DurableObjectNamespace {
	getByName(name: string): { fetch(request: Request): Promise<Response> }
}
declare const WebSocketPair: new () => { 0: HibernatingSocket; 1: HibernatingSocket }
declare class WebSocketRequestResponsePair {
	constructor(request: string, response: string)
}
declare module 'cloudflare:workers' {
	export abstract class DurableObject<Env> {
		protected ctx: DurableObjectState
		protected env: Env
		constructor(ctx: DurableObjectState, env: Env)
		fetch(request: Request): Promise<Response>
	}
}
