// The Yes/No cards the app shows for calls the guard held back (see guard.ts): what's on one, which of it the
// user may reword, and the copy on disk that brings waiting cards back after a restart. Only what is waiting is
// ever saved, never a yes, so nothing written to that file can let a call through.

import { readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { APPROVALS_FILE } from './constants'
import { callKey, CARD_MS, type Concern, type Waiting } from './guard'
import { log } from './protocol'

export type CardField = { key: string; label: string; value: string; isEditable: boolean }
export type Card = {
	id: string
	/** What will happen, in a few words: the tool, or the model's own title. */
	title: string
	/** Why it needs a yes. */
	reason: string
	/** What Bol asked out loud. */
	question: string
	/** The model wrote what's on the card: it isn't the exact thing that will happen. */
	isDescribed: boolean
	fields: CardField[]
}

const REASONS: Record<Concern, string> = {
	send: 'Sends, posts or pays for something',
	delete: 'Deletes something permanently',
	discard: 'Throws away work that isn’t saved elsewhere',
}

/** The fields that hold wording, which the user can change without changing who gets it or what it does. */
const TITLES = new Set(['subject', 'title'])
const TEXTS = new Set(['body', 'text', 'message', 'content', 'comment', 'caption'])
/** The same text a second time (an email's HTML beside its plain text): editing one would leave the other as it was. */
const SECOND_COPY = /html|blocks|markdown|rich/i

/** Characters that make text read in another order than it's written, so a recipient could pass for another. */
const REORDERING = /[\u202a-\u202e\u2066-\u2069]/g

/** Who it's for first, then the wording; anything else keeps its place after them. */
const FIRST = ['command', 'to', 'recipient', 'recipients', 'channel', 'channel_id', 'cc', 'bcc', ...TITLES, ...TEXTS]

function isEditable({ key, held }: { key: string; held: NonNullable<Waiting['held']> }): boolean {
	const { input, concern } = held
	const value = input[key]
	if (concern !== 'send' || typeof value !== 'string' || value.search(REORDERING) >= 0) return false
	if (typeof input.command === 'string') return false
	if (TITLES.has(key)) return true
	const hasSecondCopy = Object.entries(input).some(
		([other, value]) => SECOND_COPY.test(other) && value != null && typeof value !== 'boolean',
	)
	return TEXTS.has(key) && !hasSecondCopy
}

/** "thread_ts" and "threadTs" as "Thread ts". */
function labelOf({ key }: { key: string }): string {
	const words = key
		.replace(/([a-z\d])([A-Z])/g, '$1 $2')
		.replace(/[_-]+/g, ' ')
		.toLowerCase()
		.trim()
	return words.charAt(0).toUpperCase() + words.slice(1)
}

function shown({ value }: { value: unknown }): string {
	const isList = Array.isArray(value) && value.every((item) => typeof item === 'string')
	const text = typeof value === 'string' ? value : isList ? value.join(', ') : JSON.stringify(value, null, 2)
	return text.replace(REORDERING, (char) => `[U+${char.charCodeAt(0).toString(16).toUpperCase()}]`)
}

function titleOf({ name, input }: { name: string; input: Record<string, unknown> }): string {
	const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
	if (server == null || tool == null) return typeof input.command === 'string' ? 'Run a command' : name
	return `${labelOf({ key: server.replace(/^claude_ai_/, '') })}: ${labelOf({ key: tool }).toLowerCase()}`
}

/** What the app shows. Every field of the call is on it, so nothing about it is hidden. */
export function cardOf({ waiting }: { waiting: Waiting }): Card {
	const { id, question, held, described } = waiting
	if (held == null)
		return {
			id,
			question,
			title: described?.title ?? question,
			reason: 'Bol’s own description, not the exact content',
			isDescribed: true,
			fields: (described?.details ?? []).map(({ label, value }, i) => ({
				key: String(i),
				label,
				value: shown({ value }),
				isEditable: false,
			})),
		}
	const place = (key: string) => (FIRST.includes(key) ? FIRST.indexOf(key) : FIRST.length)
	return {
		id,
		question,
		title: titleOf(held),
		reason: REASONS[held.concern],
		isDescribed: false,
		fields: Object.entries(held.input)
			.filter(([, value]) => value !== undefined)
			.sort(([a], [b]) => place(a) - place(b))
			.map(([key, value]) => ({
				key,
				label: labelOf({ key }),
				value: shown({ value }),
				isEditable: isEditable({ key, held }),
			})),
	}
}

/**
 * The call's input with the user's wording in it: null if they changed nothing, 'rejected' if an edit is to
 * something that isn't wording (who it goes to, a command), which no card offers.
 */
export function applyEdits({
	waiting,
	edits,
}: {
	waiting: Waiting
	edits: Record<string, string>
}): Record<string, unknown> | null | 'rejected' {
	const { held } = waiting
	const keys = Object.keys(edits)
	if (keys.length === 0) return null
	if (held == null) return 'rejected'
	if (!keys.every((key) => Object.hasOwn(held.input, key) && isEditable({ key, held }))) return 'rejected'
	return keys.some((key) => edits[key] !== held.input[key]) ? { ...held.input, ...edits } : null
}

// MARK: On disk

const SavedSchema = z.object({
	id: z.string(),
	owner: z.string().nullable(),
	/** The conversation it belongs to, when no task does. */
	threadId: z.string().nullable(),
	question: z.string(),
	at: z.number(),
	held: z
		.object({
			name: z.string(),
			input: z.record(z.string(), z.unknown()),
			concern: z.enum(['delete', 'discard', 'send']),
		})
		.nullable(),
	described: z
		.object({ title: z.string(), details: z.array(z.object({ label: z.string(), value: z.string() })) })
		.nullable(),
})
export type SavedCard = { card: Waiting; threadId: string | null }

/** Replaces the file whole, so a crash halfway leaves the previous one. */
let saving = Promise.resolve()
export function saveCards({ cards }: { cards: SavedCard[] }) {
	const text = JSON.stringify(cards.map(({ card, threadId }) => SavedSchema.parse({ ...card, threadId })))
	saving = saving
		.then(async () => {
			const draft = `${APPROVALS_FILE}.new`
			await writeFile(draft, text, { mode: 0o600 })
			await rename(draft, APPROVALS_FILE)
		})
		.catch((e) => log({ msg: `approvals: ${(e as Error).name}` }))
	return saving
}

/** Resolves once every save so far is on disk. */
export const cardsSaved = () => saving

/** The cards still waiting when Bol last stopped, without the ones that have been waiting too long. */
export async function loadCards(): Promise<SavedCard[]> {
	const text = await readFile(APPROVALS_FILE, 'utf8').catch(() => '')
	if (text === '') return []
	try {
		return z
			.array(SavedSchema)
			.parse(JSON.parse(text))
			.filter(({ at }) => Date.now() - at <= CARD_MS)
			.map(({ threadId, held, ...card }) => ({
				threadId,
				// What a yes lets through always comes from the input the card shows.
				card: { ...card, held: held == null ? null : { ...held, id: card.id, call: callKey(held) } },
			}))
	} catch (e) {
		log({ msg: `approvals unreadable: ${(e as Error).name}` })
		return []
	}
}
