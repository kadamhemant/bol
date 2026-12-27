// The link in the QR code. Everything after the # stays on the phone: browsers never send that part to a server.

import { fromBase64, toBase64, type Bytes } from './channel'

/** Where a phone meets the Mac, and the secret that works once, for a few minutes. */
export type PairingLink = { relay: string; room: string; secret: Bytes }

const isLocal = ({ hostname }: URL) => hostname === 'localhost' || hostname === '127.0.0.1'

/** An address as typed in Settings, or null if it's none: encrypted, except to this Mac itself (for trying it out). */
export function relayAddress({ text }: { text: string }): string | null {
	const url = URL.parse(text.trim())
	if (url == null || url.username !== '' || url.search !== '' || url.hash !== '') return null
	if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && isLocal(url))) return null
	return url.href.replace(/\/+$/, '')
}

/** The page's address, without anything after its path. */
export function pageAddress({ text }: { text: string }): string | null {
	const url = URL.parse(text.trim())
	if (url == null || url.username !== '' || url.search !== '' || url.hash !== '') return null
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocal(url))) return null
	return url.href
}

export function pairingLink({ page, relay, room, secret }: PairingLink & { page: string }): string {
	return `${page}#${new URLSearchParams({ relay, room, secret: toBase64({ bytes: secret }) })}`
}

/** Reads a scanned or pasted link: null if it isn't one. */
export function readPairingLink({ link }: { link: string }): PairingLink | null {
	const params = new URLSearchParams(link.slice(link.indexOf('#') + 1))
	const relay = relayAddress({ text: params.get('relay') ?? '' })
	const room = params.get('room') ?? ''
	if (!link.includes('#') || relay == null || !ROOM.test(room)) return null
	try {
		const secret = fromBase64({ text: params.get('secret') ?? '' })
		return secret.length === 32 ? { relay, room, secret } : null
	} catch {
		return null
	}
}

/** 16 random bytes in base64url. */
export const ROOM = /^[\w-]{22}$/
