// The phones paired with this Mac, in ~/.bol/phones.json: readable only by the user and replaced whole. It holds the
// keys of each pairing, so the guard keeps Claude from reading or changing it (see guard.ts). A yes can't be made from
// what's in it: that takes the passkey's private key, which never leaves the phone.

import { readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { log } from '../protocol'
import { randomBytes, toBase64 } from './channel'

/** A pairing nobody used for this long is over. */
export const UNUSED_MS = 30 * 24 * 60 * 60 * 1000

const PhoneSchema = z.object({
	id: z.string(),
	name: z.string(),
	secret: z.string(),
	/** What the relay knows the phone by. */
	tokenHash: z.string(),
	passkey: z.object({ id: z.string(), publicKey: z.string(), count: z.number(), origin: z.string() }),
	pairedAt: z.number(),
	/** When its passkey last unlocked it. */
	usedAt: z.number(),
})
export type Phone = z.infer<typeof PhoneSchema>

const PhonesSchema = z.object({
	/** The meeting place on the relay, and what proves it's this Mac's. */
	room: z.string(),
	token: z.string(),
	phones: z.array(PhoneSchema),
})
type Saved = z.infer<typeof PhonesSchema>

const newSaved = (): Saved => ({
	room: toBase64({ bytes: randomBytes({ length: 16 }) }),
	token: toBase64({ bytes: randomBytes({ length: 32 }) }),
	phones: [],
})

export class Phones {
	private saving = Promise.resolve()
	private saved = newSaved()

	constructor(private file: string) {}

	async load() {
		const text = await readFile(this.file, 'utf8').catch(() => '')
		if (text === '') return
		try {
			this.saved = PhonesSchema.parse(JSON.parse(text))
		} catch (e) {
			log({ msg: `phones unreadable: ${(e as Error).name}` })
			await rename(this.file, `${this.file}.unreadable`).catch(() => {})
		}
	}

	get room() {
		return this.saved.room
	}
	get token() {
		return this.saved.token
	}

	/** The pairings that count now. One left unused too long doesn't, whether or not it has been cleared away. */
	list({ now }: { now: number }): Phone[] {
		return this.saved.phones.filter(({ usedAt }) => now - usedAt < UNUSED_MS)
	}
	find({ id, now }: { id: string; now: number }): Phone | null {
		return this.list({ now }).find((phone) => phone.id === id) ?? null
	}

	add({ phone }: { phone: Phone }) {
		this.saved.phones.push(phone)
		return this.save()
	}
	remove({ id }: { id: string }) {
		this.saved.phones = this.saved.phones.filter((phone) => phone.id !== id)
		return this.save()
	}
	used({ id, now, count }: { id: string; now: number; count: number }) {
		const phone = this.saved.phones.find((phone) => phone.id === id)
		if (phone == null) return
		phone.usedAt = now
		phone.passkey.count = count
		return this.save()
	}
	/** Clears away the pairings that ran out, and says whether there were any. */
	prune({ now }: { now: number }): boolean {
		const kept = this.list({ now })
		if (kept.length === this.saved.phones.length) return false
		this.saved.phones = kept
		void this.save()
		return true
	}

	private save() {
		const text = JSON.stringify(this.saved, null, '\t')
		this.saving = this.saving
			.then(async () => {
				const draft = `${this.file}.new`
				await writeFile(draft, text, { mode: 0o600 })
				await rename(draft, this.file)
			})
			.catch((e) => log({ msg: `phones: ${(e as Error).name}` }))
		return this.saving
	}

	/** Resolves once every save so far is on disk. */
	isSaved = () => this.saving
}
