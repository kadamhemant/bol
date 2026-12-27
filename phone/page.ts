/// <reference lib="dom" />
// The page on the phone: answer cards, follow tasks, type a request. Everything the Mac sends is shown as plain text,
// never as HTML.

import { toBase64 } from '../src/typescript/phone/channel'
import { readPairingLink, type PairingLink } from '../src/typescript/phone/link'
import { MAX_REQUEST, type MacMessage, type PhoneCard, type PhoneTask } from './shared'
import { decode, Line, pair, PairingFailed, type Card, type LineState, type Pairing } from './line'
import { forgetPairing, loadPairing, savePairing } from './store'

const root = document.querySelector('main')!
const status = document.querySelector<HTMLElement>('#status')!

type Child = Node | string | null
function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	props: Partial<HTMLElementTagNameMap[K]> = {},
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const node = Object.assign(document.createElement(tag), props)
	node.append(...children.filter((child) => child != null))
	return node
}
const button = (label: string, onclick: () => void, className = '') =>
	el('button', { type: 'button', className, onclick }, label)

// MARK: Passkeys

const options = { userVerification: 'required' } as const

async function makePasskey({ challenge }: { challenge: Uint8Array<ArrayBuffer> }) {
	const credential = (await navigator.credentials.create({
		publicKey: {
			challenge,
			rp: { id: location.hostname, name: 'Bol' },
			user: {
				id: crypto.getRandomValues(new Uint8Array(16)),
				name: 'Bol on your Mac',
				displayName: 'Bol on your Mac',
			},
			pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
			authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', ...options },
			attestation: 'none',
		},
	})) as PublicKeyCredential
	const response = credential.response as AuthenticatorAttestationResponse
	return {
		id: toBase64({ bytes: credential.rawId }),
		clientData: toBase64({ bytes: response.clientDataJSON }),
		authenticatorData: toBase64({ bytes: response.getAuthenticatorData() }),
		publicKey: toBase64({ bytes: response.getPublicKey()! }),
	}
}

async function sign({ passkey, challenge }: { passkey: string; challenge: Uint8Array<ArrayBuffer> }) {
	const credential = (await navigator.credentials.get({
		publicKey: {
			challenge,
			rpId: location.hostname,
			allowCredentials: [{ type: 'public-key', id: decode(passkey) }],
			...options,
		},
	})) as PublicKeyCredential
	const response = credential.response as AuthenticatorAssertionResponse
	return {
		id: toBase64({ bytes: credential.rawId }),
		clientData: toBase64({ bytes: response.clientDataJSON }),
		authenticatorData: toBase64({ bytes: response.authenticatorData }),
		signature: toBase64({ bytes: response.signature }),
	}
}

// MARK: Pairing

function show(...children: Child[]) {
	root.replaceChildren(...children.filter((child) => child != null))
}

function showUnpaired({ problem = null }: { problem?: string | null } = {}) {
	status.textContent = ''
	const field = el('input', {
		type: 'text',
		placeholder: 'Paste the pairing link',
		autocomplete: 'off',
		ariaLabel: 'Pairing link',
	})
	const open = () => {
		const link = readPairingLink({ link: field.value })
		field.value = ''
		if (link == null) return showUnpaired({ problem: 'That isn’t a pairing link.' })
		showPair({ link })
	}
	show(
		el('h1', {}, 'Pair with your Mac'),
		problem == null ? null : el('p', { className: 'problem', role: 'alert' }, problem),
		el(
			'p',
			{},
			'On your Mac, open Bol’s Settings → Phone, press Pair a Phone, and scan the code with this phone’s camera.',
		),
		el('p', { className: 'quiet' }, 'Or paste the link you copied here:'),
		field,
		button('Continue', open),
	)
}

function showPair({ link, copied = false }: { link: PairingLink; copied?: boolean }) {
	const address = `${location.origin}${location.pathname}#${new URLSearchParams({
		relay: link.relay,
		room: link.room,
		secret: toBase64({ bytes: link.secret }),
	})}`
	const isInstalled = matchMedia('(display-mode: standalone)').matches
	const copy = async () => {
		await navigator.clipboard.writeText(address)
		showPair({ link, copied: true })
	}
	show(
		el('h1', {}, 'Pair with your Mac'),
		el('p', {}, 'Your phone will be able to see Bol’s tasks, start new ones and answer its cards.'),
		button('Pair this phone', () => void startPairing({ link })),
		isInstalled
			? null
			: el(
					'div',
					{ className: 'quiet' },
					el(
						'p',
						{},
						'Want it on your Home Screen? On an iPhone, add it there first (Share → Add to Home Screen), copy the link, and paste it in the app: the two don’t share a pairing.',
					),
					button(copied ? 'Copied' : 'Copy the link', () => void copy(), 'plain'),
				),
	)
}

async function startPairing({ link }: { link: PairingLink }) {
	show(el('h1', {}, 'Connecting…'))
	try {
		const pairing = await pair({
			link,
			name: phoneName(),
			onCode: ({ code }) =>
				show(
					el('h1', {}, 'Same number on your Mac?'),
					el(
						'p',
						{ className: 'code', ariaLabel: [...code].join(' ') },
						`${code.slice(0, 3)} ${code.slice(3)}`,
					),
					el(
						'p',
						{},
						'If your Mac shows this number, press Allow there. If it shows another one, or none, press Don’t Allow.',
					),
				),
			makePasskey: ({ challenge }) =>
				new Promise((resolve, reject) => {
					// The browser wants a press right before it asks for a face or finger.
					const make = () => makePasskey({ challenge }).then(resolve, reject)
					show(
						el('h1', {}, 'One last step'),
						el(
							'p',
							{},
							'Bol asks for Face ID or your fingerprint when you open it, and again for every Yes.',
						),
						button('Set it up', () => void make()),
					)
				}),
		})
		await savePairing({ pairing })
		openLine({ pairing })
	} catch (e) {
		showUnpaired({
			problem: e instanceof PairingFailed ? e.message : 'Pairing didn’t work. Make a new code and try again.',
		})
	}
}

function phoneName(): string {
	const { userAgent } = navigator
	if (userAgent.includes('iPhone')) return 'iPhone'
	if (userAgent.includes('iPad')) return 'iPad'
	return userAgent.includes('Android') ? 'Android phone' : 'Browser'
}

// MARK: Paired

function openLine({ pairing }: { pairing: Pairing }) {
	const problem = el('p', { className: 'problem', role: 'alert', hidden: true })
	const say = (text: string) => {
		problem.textContent = text
		problem.hidden = text === ''
	}
	const cards = el('section', { ariaLabel: 'Waiting for your answer' })
	const tasks = el('section', { ariaLabel: 'Tasks' })
	const cardViews = new Map<string, HTMLElement>()
	const taskViews = new Map<string, TaskView>()

	const line = new Line(pairing, sign, { state: showState, message: queue })

	const request = composer({
		label: 'What should Bol do?',
		action: 'Start',
		send: async ({ text }) => line.request({ text }),
		say,
	})
	const home = el('div', {}, cards, request, tasks)

	function showState(state: LineState) {
		status.textContent = {
			connecting: 'Connecting…',
			away: 'Mac not connected',
			locked: 'Locked',
			open: 'Connected',
			refused: '',
		}[state]
		// Nothing stays on screen that a locked phone shouldn't show.
		if (state !== 'open') {
			cards.replaceChildren()
			tasks.replaceChildren()
			cardViews.clear()
			taskViews.clear()
		}
		const forget = button('Forget this Mac', () => void leave(), 'plain')
		if (state === 'open') show(problem, home, forget)
		else if (state === 'locked')
			show(
				el('h1', {}, 'Bol is locked'),
				problem,
				button('Unlock', () => void unlock()),
				forget,
			)
		else if (state === 'refused')
			show(
				el('h1', {}, 'Not paired any more'),
				el('p', {}, 'This phone was removed on your Mac, or wasn’t used for 30 days.'),
				button('Pair again', () => void leave()),
			)
		else if (state === 'away')
			show(
				el('h1', {}, 'Your Mac isn’t connected'),
				el('p', {}, 'It has to be awake, with Bol open. This page connects by itself once it’s back.'),
				forget,
			)
		else show(el('h1', {}, 'Connecting…'), forget)
	}

	async function unlock() {
		say('')
		await line.unlock().catch(() => say('That wasn’t confirmed. Try again.'))
	}

	async function leave() {
		line.stop()
		await forgetPairing()
		showUnpaired()
	}

	/** One after another: a card that's gone must not come up late. */
	let last: Promise<void> = Promise.resolve()
	function queue(message: MacMessage) {
		last = last.then(() => received(message)).catch(() => say('Something couldn’t be shown.'))
	}

	async function received(message: MacMessage) {
		if (message.type === 'tasks') showTasks({ all: message.tasks })
		else if (message.type === 'card') await showCard({ card: message })
		else if (message.type === 'cardGone') {
			cardViews.get(message.id)?.remove()
			cardViews.delete(message.id)
		} else if (message.type === 'longCard')
			place({
				id: message.id,
				view: el(
					'article',
					{ className: 'card' },
					el('h2', {}, message.title),
					el('p', {}, 'This is too long to show here in full, so it can only be answered on your Mac.'),
				),
			})
	}

	function place({ id, view }: { id: string; view: HTMLElement }) {
		const earlier = cardViews.get(id)
		cardViews.set(id, view)
		if (earlier == null) cards.append(view)
		else earlier.replaceWith(view)
	}

	async function showCard({ card }: { card: Card }) {
		// Signed is exactly the text this view is made from.
		const challenge = await line.challengeOf(card)
		const { name, title, reason, question, isDescribed, fields } = JSON.parse(card.card) as PhoneCard
		const answer = async (isYes: boolean) => {
			say('')
			buttons.forEach((button) => (button.disabled = true))
			const { isOk, text } = await (isYes ? line.yes({ card, challenge }) : line.no(card)).catch(() => ({
				isOk: false,
				text: 'That wasn’t confirmed, so nothing was approved.',
			}))
			if (isOk) return
			say(text)
			buttons.forEach((button) => (button.disabled = false))
		}
		const buttons = [button('No', () => void answer(false), 'no'), button('Yes', () => void answer(true), 'yes')]
		place({
			id: card.id,
			view: el(
				'article',
				{ className: 'card' },
				el('p', { className: 'quiet' }, `${name ?? 'Bol'} · ${reason}`),
				el('h2', {}, title),
				question === title ? null : el('p', {}, question),
				isDescribed
					? el(
							'p',
							{ className: 'warning' },
							'Bol wrote this description itself. It can’t show the exact action.',
						)
					: null,
				el('dl', {}, ...fields.flatMap(({ label, value }) => [el('dt', {}, label), el('dd', {}, value)])),
				el('div', { className: 'answers' }, ...buttons),
			),
		})
	}

	function showTasks({ all }: { all: PhoneTask[] }) {
		for (const task of all) {
			const view = taskViews.get(task.job) ?? makeTaskView({ job: task.job, line, say })
			taskViews.set(task.job, view)
			view.update({ task })
		}
		for (const job of taskViews.keys()) if (!all.some((task) => task.job === job)) taskViews.delete(job)
		// Only moved when the order changed, so what's being typed keeps its place.
		const wanted = all.map(({ job }) => taskViews.get(job)!.view)
		const isSame = wanted.length === tasks.children.length && wanted.every((view, i) => tasks.children[i] === view)
		if (!isSame) tasks.replaceChildren(...wanted)
	}

	document.onvisibilitychange = () => {
		if (document.visibilityState === 'visible' && line.state !== 'open' && line.state !== 'locked') line.start()
	}
	line.start()
}

type TaskView = { view: HTMLElement; update: (args: { task: PhoneTask }) => void }

function makeTaskView({ job, line, say }: { job: string; line: Line; say: (text: string) => void }): TaskView {
	const name = el('strong')
	const state = el('span', { className: 'quiet' })
	const bar = el('progress', { hidden: true })
	const text = el('p')
	const steps = el('ol')
	const reply = composer({
		label: 'Tell it something',
		action: 'Send',
		send: ({ text }) => line.message({ job, text }),
		say,
	})
	const view = el('details', { className: 'task' }, el('summary', {}, name, state, bar), steps, text, reply)
	const words = {
		running: 'Working',
		waiting: 'Waiting for your answer',
		done: 'Done',
		failed: 'Didn’t work out',
		stopped: 'Stopped',
	}
	return {
		view,
		update({ task }) {
			name.textContent = task.name
			const { length } = task.steps
			state.textContent =
				// The page and Bol are updated apart: a word this page doesn't know is left out.
				(words[task.status] ?? '') +
				(task.status === 'running' && length > 0 ? ` · ${task.stepsDone} of ${length}` : '')
			bar.hidden = task.status !== 'running' || length === 0
			bar.max = Math.max(1, length)
			bar.value = task.stepsDone
			text.textContent = task.text
			steps.replaceChildren(
				...task.steps.map((step, i) => el('li', { className: i < task.stepsDone ? 'finished' : '' }, step)),
			)
		},
	}
}

/** A box to type in. What's in it is only cleared once the Mac has it. */
function composer({
	label,
	action,
	send,
	say,
}: {
	label: string
	action: string
	send: (args: { text: string }) => Promise<{ isOk: boolean; text: string }>
	say: (text: string) => void
}): HTMLElement {
	const field = el('textarea', { rows: 2, placeholder: label, ariaLabel: label, maxLength: MAX_REQUEST })
	const submit = async () => {
		const text = field.value.trim()
		if (text === '') return
		say('')
		start.disabled = true
		const answer = await send({ text })
		start.disabled = false
		if (answer.isOk) field.value = ''
		else say(answer.text)
	}
	const start = button(action, () => void submit())
	return el('div', { className: 'composer' }, field, start)
}

// MARK: Start

// A code scanned while the page is open only changes what's after the #.
addEventListener('hashchange', () => location.reload())
const scanned = location.hash
// Out of the address bar and the history at once: it's a secret, if only for a few minutes.
if (scanned !== '') history.replaceState(null, '', location.pathname)
const link = scanned === '' ? null : readPairingLink({ link: scanned })
const saved = await loadPairing()
if (window.top !== window.self) show(el('p', {}, 'Open this page by itself.'))
else if (link != null) showPair({ link })
else if (saved != null) openLine({ pairing: saved })
else showUnpaired({ problem: scanned === '' ? null : 'That code couldn’t be read. Make a new one on your Mac.' })
