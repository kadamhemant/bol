// What the phone's passkey signs: shared by the page, which asks for it, and the Mac, which checks it.

import { sha256, toBase64, utf8, type Bytes } from './channel'

/** A signature for one of these is worth nothing for another. */
export type Purpose = 'register' | 'unlock' | 'approve'

/**
 * The challenge ties a signature to one thing: this purpose, this connection, this one-time number from the Mac, and
 * for a yes every character of the card. The page makes it from the card it shows, so what's shown is what's signed.
 */
export async function challengeFor({
	purpose,
	channel,
	nonce,
	about = '',
}: {
	purpose: Purpose
	channel: string
	nonce: string
	about?: string
}): Promise<Bytes> {
	const content = toBase64({ bytes: await sha256({ bytes: utf8(about) }) })
	return sha256({ bytes: utf8(JSON.stringify(['bol-phone-passkey-v1', purpose, channel, nonce, content])) })
}

/** A new passkey as the browser gives it, in base64url. */
export type Registration = { id: string; clientData: string; authenticatorData: string; publicKey: string }
/** A passkey's signature over a challenge, in base64url. */
export type Proof = { id: string; clientData: string; authenticatorData: string; signature: string }
