// What a phone and the Mac say to each other once their line is open. The Mac checks everything a phone sends.

import { z } from 'zod'

const base64 = z.string().max(4000)
const Proof = z.object({ id: base64, clientData: base64, authenticatorData: base64, signature: base64 })

/** The longest request that can be typed on the phone. */
export const MAX_REQUEST = 4000
const text = z.string().trim().min(1).max(MAX_REQUEST)

/** From a phone. `id` numbers a request, so its `done` can be told apart. */
export const PhoneMessage = z.discriminatedUnion('type', [
	/** The first thing a paired phone says: it proves the phone has the key. */
	z.object({ type: z.literal('here') }),
	/** While pairing: what the phone calls itself, then the passkey it made. */
	z.object({ type: z.literal('pair'), name: z.string().max(200) }),
	z.object({
		type: z.literal('passkey'),
		registration: z.object({ id: base64, clientData: base64, authenticatorData: base64, publicKey: base64 }),
	}),
	z.object({ type: z.literal('unlock'), proof: Proof }),
	z.object({ type: z.literal('start'), id: z.number(), text }),
	z.object({ type: z.literal('message'), id: z.number(), job: z.string().max(100), text }),
	/** A yes needs a passkey's signature over that exact card. There's no "always" and no other wording. */
	z.object({ type: z.literal('yes'), id: z.number(), card: z.string().max(100), proof: Proof }),
	z.object({ type: z.literal('no'), id: z.number(), card: z.string().max(100) }),
])
export type PhoneMessage = z.infer<typeof PhoneMessage>

export type PhoneTask = {
	job: string
	name: string
	/** `waiting`: for a card's answer. */
	status: 'running' | 'waiting' | 'done' | 'failed' | 'stopped'
	steps: string[]
	stepsDone: number
	/** What it last said while running, or its result. */
	text: string
}

/** A card as the phone shows it: every field of the call, as on the Mac. */
export type PhoneCard = {
	id: string
	/** The task that asks, or null for the conversation. */
	name: string | null
	title: string
	reason: string
	question: string
	isDescribed: boolean
	fields: { label: string; value: string }[]
}

/** To a phone. */
export type MacMessage =
	/** Pairing was allowed on the Mac: make a passkey for this. */
	| { type: 'allowed'; phone: string; nonce: string }
	| { type: 'refused'; text: string }
	| { type: 'paired' }
	/** Nothing is shown and nothing is taken until a passkey signs this. */
	| { type: 'locked'; nonce: string }
	| { type: 'unlocked' }
	/** All of them, newest first, whenever something changes. */
	| { type: 'tasks'; tasks: PhoneTask[] }
	/** `card` is a PhoneCard as JSON: the phone signs that very text, with `nonce`, which works once. */
	| { type: 'card'; id: string; card: string; nonce: string }
	/** A card too long to send whole can only be answered on the Mac. */
	| { type: 'longCard'; id: string; title: string }
	| { type: 'cardGone'; id: string }
	| { type: 'done'; id: number; isOk: boolean; text: string }
