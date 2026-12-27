import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, Line, pair, type Card, type LineState, type Pairing } from '../../phone/line'
import { serveRelay } from '../../relay/local'
import {
	ChannelError,
	macHandshake,
	phoneHandshake,
	randomBytes,
	readHello,
	secretKey,
	toBase64,
} from '../../src/typescript/phone/channel'
import { pageAddress, readPairingLink, relayAddress } from '../../src/typescript/phone/link'
import type { MacMessage, PhoneCard, PhoneMessage, PhoneTask } from '../../src/typescript/phone/messages'
import { LOCK_MS, PAIRING_MS, PhoneAccess, type PhoneEvent } from '../../src/typescript/phone/phone-access'
import { Phones, UNUSED_MS } from '../../src/typescript/phone/phones'
import { challengeFor } from '../../src/typescript/phone/proof'
import { SoftwarePasskey } from './software-passkey'

// The Mac's end, a real relay on this machine and the phone's end, with only the passkey made in software.

const PAGE = 'http://localhost:8787/'
const ORIGIN = 'http://localhost:8787'

const stops: (() => void)[] = []
afterEach(() => {
	for (const stop of stops.splice(0)) stop()
})

async function until<T>({ what, get }: { what: string; get: () => T | null | undefined | false }): Promise<T> {
	const end = Date.now() + 3000
	for (;;) {
		const value = get()
		if (value) return value
		if (Date.now() > end) throw new Error(`never happened: ${what}`)
		await Bun.sleep(5)
	}
}
/** Long enough for anything that was going to happen here to have happened. */
const settled = () => Bun.sleep(150)

const CARD: PhoneCard = {
	id: 'card-1',
	name: 'Email Priyanka',
	title: 'Send Email',
	reason: 'Sends, posts or pays for something',
	question: 'Shall I send it to Priyanka?',
	isDescribed: false,
	fields: [
		{ label: 'To', value: 'priyanka@example.com' },
		{ label: 'Body', value: 'The secret supper is at eight.' },
	],
}

type Pass = NonNullable<Parameters<typeof serveRelay>[0]['pass']>

async function setUp({ pass }: { pass?: Pass } = {}) {
	const clock = { ahead: 0 }
	const now = () => Date.now() + clock.ahead
	const passed: string[] = []
	const relay = serveRelay({
		port: 0,
		now,
		pass: (args) => {
			passed.push(args.text)
			return pass == null ? [args.text] : pass(args)
		},
	})
	const file = join(await mkdtemp(join(tmpdir(), 'bol-phones-')), 'phones.json')
	const phones = new Phones(file)
	await phones.load()
	const events: PhoneEvent[] = []
	const world = { tasks: [] as PhoneTask[], cards: [] as PhoneCard[] }
	const did: { start?: string; message?: string; job?: string; answer?: string; isApproved?: boolean }[] = []
	const access = new PhoneAccess({
		phones,
		now,
		emit: (event) => events.push(event),
		host: {
			tasks: () => world.tasks,
			cards: () => world.cards,
			start: ({ text }) => void did.push({ start: text }),
			message: ({ job, text }) => {
				did.push({ message: text, job })
				return world.tasks.some((task) => task.job === job)
			},
			answer: ({ id, isApproved }) => {
				did.push({ answer: id, isApproved })
				world.cards = world.cards.filter((card) => card.id !== id)
				access.changed()
			},
		},
	})
	stops.push(() => {
		access.close()
		void relay.server.stop(true)
	})
	const lines = () => events.filter((event) => event.type === 'phones')
	const step = (step: string) => events.filter((event) => event.type === 'phonePairing').find((e) => e.step === step)
	access.configure({ isEnabled: true, relay: relay.address, page: PAGE })
	await until({ what: 'the Mac connects', get: () => lines().at(-1)?.line === 'connected' })

	const scan = async () => {
		events.splice(0)
		await access.pair()
		const scanned = step('scan')
		if (scanned?.step !== 'scan') throw new Error('no code')
		return readPairingLink({ link: scanned.link })!
	}
	/** Pairs a phone the whole way, as its user and the Mac's would. */
	const pairPhone = async ({ passkey = new SoftwarePasskey({ origin: ORIGIN }) } = {}) => {
		const link = await scan()
		let shown = ''
		const pairing = pair({
			link,
			name: 'iPhone',
			onCode: ({ code }) => (shown = code),
			makePasskey: passkey.create,
		})
		pairing.catch(() => {})
		const compare = await until({ what: 'the Mac shows the digits', get: () => step('compare') })
		await until({ what: 'the phone shows the digits', get: () => shown !== '' })
		await access.allow({ isAllowed: true })
		return { passkey, pairing: await pairing, compare, shown }
	}
	const open = ({ pairing, passkey }: { pairing: Pairing; passkey: SoftwarePasskey }) => {
		const states: LineState[] = []
		const got: MacMessage[] = []
		const line = new Line(pairing, passkey.sign, {
			state: (state) => void states.push(state),
			message: (message) => void got.push(message),
		})
		stops.push(() => line.stop())
		line.start()
		const cards = () => got.filter((message) => message.type === 'card')
		return { line, states, got, cards }
	}
	const openUnlocked = async (who: { pairing: Pairing; passkey: SoftwarePasskey }) => {
		const opened = open(who)
		await until({ what: 'locked', get: () => opened.line.state === 'locked' })
		await opened.line.unlock()
		await until({ what: 'unlocked', get: () => opened.line.state === 'open' })
		return opened
	}
	const yes = async ({ line, card }: { line: Line; card: Card }) =>
		line.yes({ card, challenge: await line.challengeOf(card) })
	return {
		clock,
		relay,
		passed,
		file,
		phones,
		events,
		lines,
		step,
		world,
		did,
		access,
		scan,
		pairPhone,
		open,
		openUnlocked,
		yes,
	}
}

// MARK: The encrypted line

async function twoEnds({
	phoneSecret,
	macSecret,
}: { phoneSecret?: Uint8Array<ArrayBuffer>; macSecret?: Uint8Array<ArrayBuffer> } = {}) {
	const shared = randomBytes({ length: 32 })
	const terms = { kind: 'session' as const, room: 'room', phone: 'p1' }
	const phone = await phoneHandshake({ ...terms, secret: await secretKey({ secret: phoneSecret ?? shared }) })
	const { commitment } = readHello({ text: phone.hello })
	const mac = await macHandshake({ ...terms, commitment, secret: await secretKey({ secret: macSecret ?? shared }) })
	const { reply, channel } = await phone.finish({ answer: mac.answer })
	return { phone: channel, mac: await mac.finish({ reply }), reply, terms, commitment }
}

test('both ends read what the other sent, and nothing else opens', async () => {
	const { phone, mac } = await twoEnds()
	expect(await phone.code()).toBe(await mac.code())
	expect(await phone.code()).toMatch(/^\d{6}$/)
	const texts = ['one', '', 'long '.repeat(3000), 'नमस्ते']
	for (const text of texts) {
		expect(await mac.open({ sealed: await phone.seal({ text }) })).toBe(text)
		expect(await phone.open({ sealed: await mac.seal({ text }) })).toBe(text)
	}
	// Padded, so a yes and a no look alike.
	expect((await phone.seal({ text: 'yes' })).length).toBe((await phone.seal({ text: 'no, not that' })).length)
})

test('a changed, repeated, dropped, moved or turned-around message ends the line', async () => {
	const change = (sealed: string) => (sealed[20] === 'A' ? 'B' : 'A') + sealed.slice(1)
	const tries: ((ends: Awaited<ReturnType<typeof twoEnds>>) => Promise<unknown>)[] = [
		async ({ phone, mac }) => mac.open({ sealed: change(await phone.seal({ text: 'hello' })) }),
		async ({ phone, mac }) => {
			const sealed = await phone.seal({ text: 'hello' })
			await mac.open({ sealed })
			return mac.open({ sealed })
		},
		async ({ phone, mac }) => {
			await phone.seal({ text: 'dropped' })
			return mac.open({ sealed: await phone.seal({ text: 'hello' }) })
		},
		async ({ phone, mac }) => {
			const [, second] = [await phone.seal({ text: 'first' }), await phone.seal({ text: 'second' })]
			return mac.open({ sealed: second })
		},
		async ({ phone }) => phone.open({ sealed: await phone.seal({ text: 'back to me' }) }),
		async ({ mac }) => mac.open({ sealed: '' }),
		async ({ mac }) => mac.open({ sealed: 'not base64!' }),
	]
	for (const attempt of tries) {
		const ends = await twoEnds()
		expect(attempt(ends)).rejects.toBeInstanceOf(ChannelError)
		await attempt(ends).catch(() => {})
		// After that, even an honest message is refused.
		const honest = ends.mac.open({ sealed: await ends.phone.seal({ text: 'honest' }) })
		if (attempt !== tries[4]) expect(honest).rejects.toBeInstanceOf(ChannelError)
		await honest.catch(() => {})
	}
})

test('without the secret there is no line, and a key can’t be swapped after the promise', async () => {
	const { phone, mac } = await twoEnds({ phoneSecret: randomBytes({ length: 32 }) })
	expect(mac.open({ sealed: await phone.seal({ text: 'hello' }) })).rejects.toBeInstanceOf(ChannelError)
	expect(await phone.code()).not.toBe(await mac.code())

	const secret = await secretKey({ secret: randomBytes({ length: 32 }) })
	const terms = { kind: 'pair' as const, room: 'room', phone: null, secret }
	const first = await phoneHandshake(terms)
	const other = await phoneHandshake(terms)
	const end = await macHandshake({ ...terms, commitment: readHello({ text: first.hello }).commitment })
	const { reply } = await other.finish({ answer: end.answer })
	expect(end.finish({ reply })).rejects.toBeInstanceOf(ChannelError)
	const notAPoint = toBase64({ bytes: new Uint8Array(65).fill(4) })
	expect(first.finish({ answer: JSON.stringify({ key: notAPoint }) })).rejects.toBeInstanceOf(ChannelError)
})

test('only encrypted addresses count, except on this Mac', () => {
	expect(relayAddress({ text: ' wss://relay.example.com/ ' })).toBe('wss://relay.example.com')
	expect(relayAddress({ text: 'ws://127.0.0.1:8788' })).toBe('ws://127.0.0.1:8788')
	expect(pageAddress({ text: 'https://phone.example.com/bol/' })).toBe('https://phone.example.com/bol/')
	for (const text of [
		'',
		'ws://relay.example.com',
		'https://relay.example.com',
		'wss://a@b.com',
		'wss://b.com/?x=1',
		'relay',
	])
		expect(relayAddress({ text })).toBeNull()
	for (const text of ['http://phone.example.com', 'javascript:alert(1)', 'https://b.com/#x', 'file:///x'])
		expect(pageAddress({ text })).toBeNull()
})

// MARK: Pairing

test('nothing connects while it’s off or has no address', async () => {
	let connections = 0
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => (connections++, new Response('no')) })
	stops.push(() => void server.stop(true))
	const events: PhoneEvent[] = []
	const phones = new Phones(join(await mkdtemp(join(tmpdir(), 'bol-phones-')), 'phones.json'))
	const host = { tasks: () => [], cards: () => [], start() {}, message: () => false, answer() {} }
	const access = new PhoneAccess({ host, phones, emit: (event) => events.push(event) })
	stops.push(() => access.close())
	const relay = `ws://127.0.0.1:${server.port}`
	access.configure({ isEnabled: false, relay, page: PAGE })
	access.configure({ isEnabled: true, relay: '', page: PAGE })
	access.configure({ isEnabled: true, relay, page: '' })
	await access.pair()
	await settled()
	expect(connections).toBe(0)
	expect(events.filter((e) => e.type === 'phones').map((e) => e.line)).toEqual(['off', 'off', 'off'])
	access.configure({ isEnabled: true, relay: 'ws://relay.example.com', page: PAGE })
	expect(events.findLast((e) => e.type === 'phones')?.line).toBe('badAddress')
	access.configure({ isEnabled: true, relay, page: PAGE })
	await until({ what: 'it connects once on', get: () => connections > 0 })
	access.configure({ isEnabled: false, relay, page: PAGE })
	await settled()
	const before = connections
	await Bun.sleep(1600) // past the first retry
	expect(connections).toBe(before)
})

test('a phone pairs once both screens show the same digits, and is kept in a file only the user can read', async () => {
	const { pairPhone, phones, file, step, lines, scan, access } = await setUp()
	const { compare, shown } = await pairPhone()
	expect(compare).toEqual({ type: 'phonePairing', step: 'compare', name: 'iPhone', code: shown })
	await until({ what: 'done', get: () => step('done') })
	expect(
		lines()
			.at(-1)
			?.phones.map(({ name }) => name),
	).toEqual(['iPhone'])
	await phones.isSaved()
	expect((await stat(file)).mode & 0o777).toBe(0o600)
	const again = new Phones(file)
	await again.load()
	expect(again.list({ now: Date.now() })).toEqual(phones.list({ now: Date.now() }))
	expect(again.room).toBe(phones.room)

	// "Don't" leaves nothing behind.
	const link = await scan()
	const refused = pair({
		link,
		name: 'Other',
		onCode() {},
		makePasskey: new SoftwarePasskey({ origin: ORIGIN }).create,
	})
	refused.catch(() => {})
	await until({ what: 'digits', get: () => step('compare') })
	await access.allow({ isAllowed: false })
	expect(refused).rejects.toThrow()
	await refused.catch(() => {})
	expect(phones.list({ now: Date.now() })).toHaveLength(1)
})

test('a pairing code works once, for a few minutes, and only the latest one', async () => {
	const { scan, step, phones, clock, access } = await setUp()
	const passkey = new SoftwarePasskey({ origin: ORIGIN })
	const attempt = (link: Awaited<ReturnType<typeof scan>>) =>
		pair({ link, name: 'Thief', onCode() {}, makePasskey: passkey.create }).then(
			() => 'paired',
			() => 'refused',
		)
	// Used: the first phone to prove it has the code is the only one.
	const used = await scan()
	const first = attempt(used)
	await until({ what: 'digits', get: () => step('compare') })
	expect(await attempt(used)).toBe('refused')
	expect(step('failed')).toBeUndefined()
	await access.allow({ isAllowed: true })
	expect(await first).toBe('paired')
	expect(await attempt(used)).toBe('refused')

	// Too late.
	const late = await scan()
	clock.ahead += PAIRING_MS
	expect(await attempt(late)).toBe('refused')

	// Replaced, and cancelled.
	const replaced = await scan()
	const newer = await scan()
	expect(await attempt(replaced)).toBe('refused')
	access.cancelPairing()
	expect(await attempt(newer)).toBe('refused')
	expect(phones.list({ now: Date.now() })).toHaveLength(1)
})

test('allowing nobody does nothing, and a passkey from another page or without a check isn’t taken', async () => {
	const { scan, access, step, phones } = await setUp()
	await access.allow({ isAllowed: true })
	expect(phones.list({ now: Date.now() })).toHaveLength(0)
	const elsewhere = new SoftwarePasskey({ origin: 'https://evil.example.com' })
	const unchecked = new SoftwarePasskey({ origin: ORIGIN })
	unchecked.isVerified = false
	for (const passkey of [elsewhere, unchecked]) {
		const result = pair({ link: await scan(), name: 'iPhone', onCode() {}, makePasskey: passkey.create })
		result.catch(() => {})
		await until({ what: 'digits', get: () => step('compare') })
		await access.allow({ isAllowed: true })
		expect(result).rejects.toThrow()
		await result.catch(() => {})
		await until({ what: 'the Mac says so', get: () => step('failed') })
	}
	// One sent before anyone pressed Allow.
	const link = await scan()
	const { relayToken } = await import('../../src/typescript/phone/channel')
	const eager = connect({
		...link,
		token: await relayToken({ secret: link.secret }),
		kind: 'pair',
		phone: null,
		secret: await secretKey({ secret: link.secret }),
		first: { type: 'pair', name: 'iPhone' },
		onMessage() {},
		onAway() {},
		onClosed() {},
	})
	await until({ what: 'digits', get: () => step('compare') })
	const registration = await elsewhere.create({ challenge: randomBytes({ length: 32 }) })
	await eager.send({ message: { type: 'passkey', registration } })
	await until({ what: 'refused', get: () => step('failed') })
	expect(phones.list({ now: Date.now() })).toHaveLength(0)
})

// MARK: A paired phone

test('a phone sees and does nothing until its passkey unlocked it, and locks again by itself', async () => {
	const { pairPhone, open, world, did, clock, access } = await setUp()
	world.cards = [CARD]
	world.tasks = [{ job: 't1', name: 'Trip', status: 'running', steps: ['Look', 'Book'], stepsDone: 1, text: '' }]
	const who = await pairPhone()
	const { line, got, cards } = open(who)
	await until({ what: 'locked', get: () => line.state === 'locked' })
	access.changed()
	expect(await line.request({ text: 'Do something' })).toEqual({ isOk: false, text: 'Unlock first.' })
	expect(await line.no({ id: CARD.id })).toMatchObject({ isOk: false })
	await settled()
	expect([got, did]).toEqual([[], []])

	who.passkey.isVerified = false
	await line.unlock()
	await settled()
	expect(line.state).toBe('locked')
	expect(got).toEqual([])
	who.passkey.isVerified = true
	await line.unlock()
	await until({ what: 'the card', get: () => cards().length === 1 })
	expect(got).toContainEqual({ type: 'tasks', tasks: world.tasks })
	expect(JSON.parse(cards()[0]!.card)).toEqual(CARD)

	expect(await line.request({ text: '  Book a table  ' })).toEqual({ isOk: true, text: '' })
	expect(await line.message({ job: 't1', text: 'yes' })).toEqual({ isOk: true, text: '' })
	expect(await line.message({ job: 'gone', text: 'hi' })).toMatchObject({ isOk: false })
	expect(did.slice(0, 2)).toEqual([{ start: 'Book a table' }, { message: 'yes', job: 't1' }])

	clock.ahead += LOCK_MS
	expect(await line.request({ text: 'More' })).toMatchObject({ isOk: false })
	await until({ what: 'locked again', get: () => line.state === 'locked' })
	expect(did).toHaveLength(3)
})

test('a yes goes out once, and a no is a no', async () => {
	const { pairPhone, openUnlocked, world, did, yes, access } = await setUp()
	world.cards = [CARD, { ...CARD, id: 'card-2' }]
	const { line, got, cards } = await openUnlocked(await pairPhone())
	const card = await until({ what: 'cards', get: () => cards().length === 2 && cards()[0] })
	expect(await yes({ line, card })).toEqual({ isOk: true, text: '' })
	expect(did).toEqual([{ answer: 'card-1', isApproved: true }])
	await until({
		what: 'gone',
		get: () => got.some((message) => message.type === 'cardGone' && message.id === 'card-1'),
	})
	expect(await yes({ line, card })).toMatchObject({ isOk: false })
	// Even if the same card came back, the earlier signature is spent.
	world.cards.push(CARD)
	access.changed()
	expect(await yes({ line, card })).toMatchObject({ isOk: false })
	expect(did).toHaveLength(1)
	expect(await line.no({ id: 'card-2' })).toEqual({ isOk: true, text: '' })
	expect(did[1]).toEqual({ answer: 'card-2', isApproved: false })
})

test('a yes for another card, an edited card, another purpose or without a check approves nothing', async () => {
	const { pairPhone, openUnlocked, world, did, access } = await setUp()
	const other = { ...CARD, id: 'card-2', title: 'Pay' }
	world.cards = [CARD, other]
	const who = await pairPhone()
	const { line, cards } = await openUnlocked(who)
	await until({ what: 'cards', get: () => cards().length === 2 })
	const latest = ({ id }: { id: string }) => cards().findLast((card) => card.id === id)!
	const refused = async ({ id, challenge }: { id: string; challenge: Uint8Array<ArrayBuffer> }) => {
		const sent = cards().length
		expect(await line.yes({ card: latest({ id }), challenge })).toMatchObject({ isOk: false })
		expect(did).toEqual([])
		await until({ what: 'the card comes again with a new number', get: () => cards().length > sent })
	}
	// Signed for the other card; for other words in this one; with another number; and for unlocking.
	await refused({ id: 'card-1', challenge: await line.challengeOf(latest({ id: 'card-2' })) })
	const card = latest({ id: 'card-1' })
	const edited = card.card.replace('priyanka@', 'priya@')
	await refused({ id: 'card-1', challenge: await line.challengeOf({ ...card, card: edited }) })
	await refused({ id: 'card-1', challenge: await line.challengeOf(card) })
	const { nonce } = latest({ id: 'card-1' })
	await refused({ id: 'card-1', challenge: await challengeFor({ purpose: 'unlock', channel: '', nonce }) })

	who.passkey.isVerified = false
	await refused({ id: 'card-1', challenge: await line.challengeOf(latest({ id: 'card-1' })) })
	who.passkey.isVerified = true
	who.passkey.origin = 'https://evil.example.com'
	await refused({ id: 'card-1', challenge: await line.challengeOf(latest({ id: 'card-1' })) })
	who.passkey.origin = ORIGIN

	// Another passkey, with the right one's id.
	const { sign } = who.passkey
	const stranger = new SoftwarePasskey({ origin: ORIGIN })
	who.passkey.sign = async (args) => ({ ...(await stranger.sign(args)), id: who.pairing.passkey })
	const strangers = new Line(who.pairing, who.passkey.sign, { state() {}, message() {} })
	stops.push(() => strangers.stop())
	strangers.start()
	await until({ what: 'locked', get: () => strangers.state === 'locked' })
	await strangers.unlock()
	await settled()
	expect(strangers.state).toBe('locked')
	who.passkey.sign = sign

	// The Mac's card changed after the phone showed it: the yes was to something else.
	const old = latest({ id: 'card-1' })
	world.cards = [{ ...CARD, fields: [{ label: 'To', value: 'everyone@example.com' }] }, other]
	expect(await line.yes({ card: old, challenge: await line.challengeOf(old) })).toMatchObject({ isOk: false })
	expect(did).toEqual([])
	// And the honest way still works.
	access.changed()
	const now = await until({
		what: 'the changed card',
		get: () => cards().findLast((c) => c.card.includes('everyone@')),
	})
	expect(await line.yes({ card: now, challenge: await line.challengeOf(now) })).toMatchObject({ isOk: true })
	expect(did).toEqual([{ answer: 'card-1', isApproved: true }])
})

test('a yes signed on one connection is worth nothing on another', async () => {
	const { pairPhone, openUnlocked, world, did } = await setUp()
	world.cards = [CARD]
	const who = await pairPhone()
	const a = await openUnlocked(who)
	const b = await openUnlocked(who)
	const first = await until({ what: 'card', get: () => a.cards()[0] })
	const second = await until({ what: 'card', get: () => b.cards()[0] })
	expect(await b.line.yes({ card: second, challenge: await a.line.challengeOf(first) })).toMatchObject({
		isOk: false,
	})
	expect(await b.line.yes({ card: second, challenge: await a.line.challengeOf(second) })).toMatchObject({
		isOk: false,
	})
	expect(did).toEqual([])
})

test('a card too long to show whole can’t be approved on the phone', async () => {
	const { pairPhone, openUnlocked, world, did } = await setUp()
	world.cards = [{ ...CARD, fields: [{ label: 'Body', value: 'x'.repeat(200_000) }] }]
	const { line, got } = await openUnlocked(await pairPhone())
	await until({ what: 'told', get: () => got.some((message) => message.type === 'longCard') })
	const guess = { id: CARD.id, card: JSON.stringify(world.cards[0]), nonce: '' }
	expect(await line.yes({ card: guess, challenge: await line.challengeOf(guess) })).toMatchObject({ isOk: false })
	expect(did).toEqual([])
})

test('there is no "always", no other wording and no undo to ask for from a phone', async () => {
	const { pairPhone, openUnlocked, world, did, yes } = await setUp()
	world.cards = [CARD]
	const who = await pairPhone()
	const { line, cards, states } = await openUnlocked(who)
	const card = await until({ what: 'card', get: () => cards()[0] })
	const proof = await who.passkey.sign({ challenge: await line.challengeOf(card) })
	const extra = { type: 'yes', id: 9, card: card.id, proof, isAlways: true, edits: { body: 'other' } } as PhoneMessage
	await line['connection']!.send({ message: extra })
	await until({ what: 'answered', get: () => did.length === 1 })
	expect(did).toEqual([{ answer: 'card-1', isApproved: true }]) // the rest is dropped
	await line['connection']!.send({ message: { type: 'undo', id: 10 } as unknown as PhoneMessage })
	await until({ what: 'the connection ends', get: () => states.at(-1) === 'connecting' })
	expect(did).toHaveLength(1)
	expect(yes).toBeFunction()
})

test('a removed phone is out at once, here and at the relay', async () => {
	const { pairPhone, openUnlocked, open, access, phones, relay, world, did, lines } = await setUp()
	world.cards = [CARD]
	const kept = await pairPhone()
	const lost = await pairPhone()
	const { line, cards } = await openUnlocked(lost)
	const card = await until({ what: 'card', get: () => cards()[0] })
	const challenge = await line.challengeOf(card)
	const removing = access.remove({ id: lost.pairing.phone })
	const answers = await Promise.all([
		line.yes({ card, challenge }),
		line.request({ text: 'Quick, before it’s gone' }),
	])
	await removing
	expect(answers.map(({ isOk }) => isOk)).toEqual([false, false])
	await until({ what: 'refused', get: () => line.state === 'refused' })
	expect(did).toEqual([])
	expect(lines().at(-1)?.phones).toHaveLength(1)
	expect([...relay.stored.values()][0]!.allowed.map(({ hash }) => hash)).toEqual(
		phones.list({ now: Date.now() }).map(({ tokenHash }) => tokenHash),
	)
	// A relay that lets it in all the same gets it nowhere: the Mac doesn't know it.
	for (const stored of relay.stored.values()) {
		const { tokenHash } = await import('../../src/typescript/phone/channel')
		stored.allowed.push({ hash: await tokenHash({ token: lost.pairing.token }), until: null })
	}
	const back = open(lost)
	await settled()
	expect(back.states).not.toContain('locked')
	expect(back.got).toEqual([])
	// The other phone carries on.
	const other = await openUnlocked(kept)
	expect(other.line.state).toBe('open')
})

test('a pairing left unused for 30 days ends; one in use doesn’t', async () => {
	const { pairPhone, openUnlocked, open, clock, access, phones, relay } = await setUp()
	const who = await pairPhone()
	clock.ahead += UNUSED_MS - 60_000
	const { line } = await openUnlocked(who) // counts as used
	line.stop()
	clock.ahead += UNUSED_MS - 60_000
	access.tick()
	expect(phones.list({ now: Date.now() + clock.ahead })).toHaveLength(1)
	clock.ahead += 120_000
	const late = open(who)
	await settled()
	expect(late.states).not.toContain('locked') // before anything cleared it away
	access.tick()
	await until({ what: 'refused', get: () => late.states.includes('refused') })
	expect([...relay.stored.values()][0]!.allowed).toEqual([])
	expect(JSON.parse(await phones.isSaved().then(() => readFile(phones['file'], 'utf8'))).phones).toEqual([])
})

// MARK: A hostile relay

test('a relay that changes, repeats, drops or reorders messages gets nothing done', async () => {
	const isData = (text: string) => text.includes('"data"')
	/** Messages of an open connection are long; the ones that open it stay as they are. */
	const isSealed = (text: string) => isData(text) && text.length > 330
	const attacks: Record<string, () => (text: string) => string[]> = {
		change: () => (text) => [
			text.replace(/.{6}"\}$/, (end) => (end.startsWith('AAAA') ? 'BBBB' : 'AAAA') + end.slice(4)),
		],
		repeat: () => (text) => [text, text],
		reorder: () => {
			let held: string | null = null
			return (text) => {
				if (held == null) {
					held = text
					return []
				}
				const both = [text, held]
				held = null
				return both
			}
		},
		drop: () => {
			let count = 0
			return (text) => (count++ === 0 ? [] : [text])
		},
	}
	for (const [name, attack] of Object.entries(attacks)) {
		let tamper: ((text: string) => string[]) | null = null
		const world = await setUp({
			pass: ({ to, text }) => (to === 'mac' && isSealed(text) && tamper ? tamper(text) : [text]),
		})
		world.world.cards = [CARD]
		const { line, cards, states } = await world.openUnlocked(await world.pairPhone())
		const card = await until({ what: 'card', get: () => cards()[0] })
		tamper = attack()
		const asked = [line.request({ text: 'Tidy the desktop' }), world.yes({ line, card }), line.no({ id: card.id })]
		await until({ what: `${name}: the connection ends`, get: () => states.at(-1) === 'connecting' })
		await Promise.all(asked)
		// At most the first, untouched message counted, and only once.
		const expected = name === 'repeat' ? [{ start: 'Tidy the desktop' }] : []
		expect({ name, did: world.did }).toEqual({ name, did: expected })
	}
})

test('what the relay stores, passes on and logs holds nothing readable', async () => {
	const { pairPhone, openUnlocked, world, relay, passed, yes, phones } = await setUp()
	world.cards = [CARD]
	world.tasks = [
		{ job: 't1', name: 'Email Priyanka', status: 'running', steps: [], stepsDone: 0, text: 'Writing it now' },
	]
	const written: string[] = []
	const consoles = ['log', 'info', 'warn', 'error', 'debug'] as const
	const originals = consoles.map((name) => console[name])
	consoles.forEach((name) => (console[name] = (...args: unknown[]) => void written.push(args.join(' '))))
	try {
		const who = await pairPhone()
		const { line, cards } = await openUnlocked(who)
		await line.request({ text: 'Find the cheapest flight to Goa' })
		await yes({ line, card: await until({ what: 'card', get: () => cards()[0] }) })
		const stored = JSON.stringify([...relay.stored])
		const all = [stored, ...passed, ...written].join('\n')
		// What it's sent, unpacked too: nothing is only hidden by its encoding.
		const unpacked = passed.flatMap((text) => {
			const { data } = JSON.parse(text) as { data?: string }
			return data == null || data.startsWith('{') ? [] : [Buffer.from(data, 'base64url').toString('latin1')]
		})
		expect(unpacked.length).toBeGreaterThan(5)
		const [phone] = phones.list({ now: Date.now() })
		const secrets = [phone!.secret, phones.token, who.pairing.token, who.pairing.passkey, phone!.id, 'iPhone']
		const words = [
			'Priyanka',
			'priyanka',
			'supper',
			'Goa',
			'flight',
			'Writing',
			'Send Email',
			'card-1',
			'Yes',
			'unlock',
		]
		// The phone names itself by its pairing's random id when it connects; the relay can see that, and only that.
		for (const word of [...secrets, ...words])
			if (word !== phone!.id)
				expect({ word, isThere: all.includes(word) || unpacked.some((u) => u.includes(word)) }).toEqual({
					word,
					isThere: false,
				})
		expect(stored).toMatch(
			/^\[\["[\w-]{22}",\{"mac":"[\w-]{43}","allowed":\[(\{"hash":"[\w-]{43}","until":(null|\d+)\},?)*\]\}\]\]$/,
		)
		expect(written).toEqual([])
	} finally {
		consoles.forEach((name, i) => (console[name] = originals[i]!))
	}
})

test('a relay that knows the link in between can’t match the digits, and needs the Mac’s user', async () => {
	// Someone with a photo of the code who reaches the Mac first: their digits aren't on the user's phone.
	const { scan, step, access, phones } = await setUp()
	const link = await scan()
	let thiefs = ''
	const passkey = new SoftwarePasskey({ origin: ORIGIN })
	const thief = pair({ link, name: 'iPhone', onCode: ({ code }) => (thiefs = code), makePasskey: passkey.create })
	thief.catch(() => {})
	await until({ what: 'digits', get: () => step('compare') && thiefs })
	let users = ''
	const user = await pair({
		link,
		name: 'iPhone',
		onCode: ({ code }) => (users = code),
		makePasskey: passkey.create,
	}).catch((e) => e)
	expect(user).toBeInstanceOf(Error)
	expect(users).toBe('')
	access.cancelPairing()
	expect(thief).rejects.toThrow()
	await thief.catch(() => {})
	expect(phones.list({ now: Date.now() })).toEqual([])
})
