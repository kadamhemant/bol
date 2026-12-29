import { expect, test } from 'bun:test'
import { cardOf } from '../../src/typescript/approval-card'
import { checkBrowser, Pages } from '../../src/typescript/browser'
import { Approvals, makeGuard, type Waiting } from '../../src/typescript/guard'

// What a click in the user's Chrome would send, and that it waits for a yes. The shapes are what Chrome's tools
// really returned on 28 December 2026.

const TAB = 1943844839
const COMPUTER = 'mcp__claude-in-chrome__computer'
const BATCH = 'mcp__claude-in-chrome__browser_batch'
const context = (url: string) => ({
	type: 'text',
	text: `\n\nTab Context:\n- Executed on tabId: ${TAB}\n- Available tabs:\n  • tabId 1943844838: "New Tab" ("chrome://newtab/")\n  • tabId ${TAB}: "Pretend Mail" ("${url}")`,
})
const READ = [
	'textbox "To" [ref_1] placeholder="To"',
	'textbox "Send a message" [ref_2] placeholder="Send a message"',
	'button "Send \u202a(⌘Enter)\u202c" [ref_4]',
	'button "Open drafts" [ref_5]',
	'button "Reply" [ref_6]',
	'link "Send money abroad with our new and very cheap service" [ref_7]',
	'button "Say \\"hi\\" [later]" [ref_8]',
	'',
	'Viewport: 2560x1440',
].join('\n')

function read({ url = 'https://mail.example.com/inbox' } = {}) {
	const pages = new Pages()
	const input = { tabId: TAB, filter: 'interactive' }
	const response = [{ type: 'text', text: READ }, context(url)]
	pages.returned({ name: 'mcp__claude-in-chrome__read_page', input, response })
	return pages
}
const press = (input: object) => ({ action: 'left_click', tabId: TAB, ...input })
const look = (input: object, pages = read()) => {
	const found = checkBrowser({ name: COMPUTER, input: press(input), pages })
	return found == null || found === 'unsaid' ? found : 'send'
}

test('a button’s own label counts, whatever Claude says about the click', () => {
	expect(look({ ref: 'ref_4', action_summary: 'Opens the menu' })).toBe('send')
	expect(look({ ref: 'ref_4' })).toBe('send')
	expect(look({ ref: 'ref_5' })).toBeNull()
	expect(look({ ref: 'ref_2', action_summary: 'Focuses the message box' })).toBeNull()
	expect(look({ ref: 'ref_7' })).toBeNull()
	// The same word sends on one page and opens a box on another.
	expect(look({ ref: 'ref_6' })).toBe('send')
	expect(look({ ref: 'ref_6', action_summary: 'Opens the reply box' })).toBeNull()

	const found = new Pages()
	found.returned({
		name: 'mcp__claude-in-chrome__find',
		input: { tabId: TAB, query: 'post' },
		response: [{ type: 'text', text: '2 elements share words:\nref_9 button "Post"\nref_10 link "Postcards"' }],
	})
	expect(look({ ref: 'ref_9' }, found)).toBe('send')
	expect(look({ ref: 'ref_10' }, found)).toBeNull()
	// A number from another tab says nothing here.
	expect(checkBrowser({ name: COMPUTER, input: { ...press({ ref: 'ref_9' }), tabId: 1 }, pages: found })).toBe(
		'unsaid',
	)
})

test('labels that send, and labels that don’t', () => {
	const pages = new Pages()
	const label = (text: string) => {
		pages.returned({
			name: 'mcp__claude-in-chrome__find',
			input: { tabId: TAB },
			response: `ref_1 button "${text}"`,
		})
		return look({ ref: 'ref_1' }, pages)
	}
	const sends = [
		...[
			'Send',
			'send',
			'Send now',
			'Send message',
			'Schedule send',
			'Post',
			'Post reply',
			'Tweet',
			'Publish',
			'Submit',
		],
		...['Buy now', 'Buy', 'Pay $12.00', 'Pay now', 'Pay with Apple Pay', 'Place order', 'Place your order'],
		...['Confirm and pay', 'Complete purchase', 'Book now', 'Reserve', 'Subscribe', 'Confirm booking'],
	]
	const doesnt = [
		...['Sent', 'Sender details', 'Posts', 'Post office hours', 'Postal code', 'Payment methods', 'Order history'],
		...['Orders', 'Search', 'Submit search', 'Add to cart', 'Bookmarks', 'Subscriptions', 'Buying guide', 'Cancel'],
		...['Unsubscribe', 'Resend settings', 'Pay slips', 'Discard draft'],
	]
	expect(sends.filter((text) => label(text) !== 'send')).toEqual([])
	expect(doesnt.filter((text) => label(text) === 'send')).toEqual([])
})

test('a click by its place goes by what Claude says it does, which it has to say', () => {
	const at = (action_summary?: string) => look({ coordinate: [75, 207], action_summary })
	expect([at(), at(''), at('  ')]).toEqual(['unsaid', 'unsaid', 'unsaid'])
	const sends = [
		...[
			'Sends the drafted reply to pat@example.com',
			'Clicks Send',
			'Clicks the Send button',
			'Click the "Post" button',
		],
		...[
			'Posts the comment',
			'Submits the order',
			'Places the order for $51',
			'Confirms the purchase',
			'Pays the bill',
		],
		...['Closes the preview and sends the email', 'Presses the Reply button', 'Buys the ticket', 'Books the table'],
		...[
			'Clicks the button to send the message',
			'Publishes the post',
			'Shares the file with Sam',
			'Clicks ‘Tweet’',
		],
	]
	const doesnt = [
		...[
			'Opens the Filters menu',
			'Clicks the Open drafts button',
			'Focuses the Subject field',
			'Opens the reply box',
		],
		...['Selects the Posts tab', 'Opens the box to send a message', 'Submits the search', 'Submits the login form'],
		...['Opens the sent mail folder', 'Closes the dialog', 'Clicks the Search button', 'Goes to the order history'],
		...['Adds the lamp to the cart', 'Clicks the Compose button', 'Opens the Post editor'],
	]
	expect(sends.filter((text) => at(text) !== 'send')).toEqual([])
	expect(doesnt.filter((text) => at(text) != null)).toEqual([])
})

test('keys and code that send', () => {
	const pages = read()
	const does = (input: object, on = pages) => {
		const found = checkBrowser({ name: COMPUTER, input: { tabId: TAB, ...input }, pages: on })
		return found == null || found === 'unsaid' ? found : 'send'
	}
	expect(does({ action: 'key', text: 'cmd+Enter', action_summary: 'Closes the box' })).toBe('send')
	expect(does({ action: 'key', text: 'ctrl+Return' })).toBe('send')
	expect(does({ action: 'key', text: 'Return' })).toBe('unsaid')
	expect(does({ action: 'key', text: 'Enter', action_summary: 'Presses Return to send it' })).toBe('send')
	expect(does({ action: 'key', text: 'Return', action_summary: 'Runs the search' })).toBeNull()
	expect(does({ action: 'key', text: 'shift+Enter' })).toBeNull()
	expect(does({ action: 'key', text: 'Tab Tab' })).toBeNull()
	expect(does({ action: 'type', text: 'Send Sam the enter key' })).toBeNull()
	expect(does({ action: 'type', text: 'hello\n' })).toBe('unsaid')
	expect(does({ action: 'type', text: 'one\ntwo', action_summary: 'Types the body' })).toBeNull()
	// In a chat, Return is the Send button.
	const chat = read({ url: 'https://app.slack.com/client/T1/C1' })
	expect(does({ action: 'key', text: 'Return', action_summary: 'Presses Return' }, chat)).toBe('send')
	expect(does({ action: 'type', text: 'hello\n', action_summary: 'Types hello' }, chat)).toBe('send')
	expect(does({ action: 'key', text: 'Return', action_summary: 'Opens the first search result' }, chat)).toBeNull()

	const code = (text: string) =>
		checkBrowser({
			name: 'mcp__claude-in-chrome__javascript_tool',
			input: { action: 'javascript_exec', tabId: TAB, text },
			pages,
		})
	for (const text of [
		`document.querySelector('form').submit()`,
		`await fetch('/api', { method: 'POST', body })`,
		`document.querySelector('button[aria-label="Send"]').click()`,
		`[...document.querySelectorAll('button')].find((b) => b.innerText === "Place order").click()`,
	])
		expect(code(text)).toMatchObject({ count: 1 })
	for (const text of [`document.title`, `document.querySelector('[aria-label="Project settings"]').click()`])
		expect(code(text)).toBeNull()
	expect(checkBrowser({ name: 'mcp__other__computer', input: press({ ref: 'ref_4' }), pages })).toBeNull()
})

test('a batch is as much as its steps', () => {
	const pages = read()
	const batch = (...inputs: object[]) =>
		checkBrowser({ name: BATCH, input: { actions: inputs.map((input) => ({ name: 'computer', input })) }, pages })
	const type = { action: 'type', text: 'hi', tabId: TAB }
	expect(batch(type, press({ ref: 'ref_5' }))).toBeNull()
	expect(batch(type, press({ coordinate: [1, 1] }))).toBe('unsaid')
	expect(batch(press({ coordinate: [1, 1] }), press({ ref: 'ref_4' }))).toMatchObject({ count: 1 })
	expect(batch(press({ ref: 'ref_4' }), press({ ref: 'ref_4' }))).toMatchObject({ count: 2 })
	// What a batch read is remembered too.
	const read2 = new Pages()
	read2.returned({
		name: BATCH,
		input: {
			actions: [
				{ name: 'computer', input: type },
				{ name: 'find', input: { tabId: 7, query: 'x' } },
			],
		},
		response: [
			{ type: 'text', text: '[computer:type] Typed "hi"' },
			{ type: 'text', text: '[find] 1 element:\nref_3 button "Post"' },
		],
	})
	expect(read2.labelOf({ tab: 7, ref: 'ref_3' })).toBe('Post')
})

// MARK: Waiting for a yes

function setUp({ owner = 'task' as string | null } = {}) {
	const cards: Waiting[] = []
	const approvals = new Approvals({ onWaiting: (card) => cards.push(card) })
	const pages = read()
	const hook = makeGuard({ owner, approvals, pages }).hooks[0]!
	const run = async (tool_name: string, tool_input: object) => {
		const event = { hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: '/tmp', tool_use_id: 'x' }
		const output = (await hook(event as never, 'x', { signal: new AbortController().signal })) as {
			hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string }
		}
		return output.hookSpecificOutput?.permissionDecisionReason ?? 'runs'
	}
	const send = () => run(COMPUTER, press({ ref: 'ref_4', action_summary: 'Sends the email' }))
	const answer = (isApproved: boolean) => approvals.answer({ id: approvals.waiting[0]!.id, isApproved, edited: null })
	return { approvals, cards, pages, run, send, answer }
}
const HELD = /^Held back by Bol/

test('a click that sends waits for the card, and one yes is one send', async () => {
	const { approvals, cards, run, send, answer } = setUp()
	expect(await send()).toMatch(HELD)
	expect(await run(COMPUTER, press({ ref: 'ref_5' }))).toBe('runs')
	const described = { title: 'Send the email', details: [{ label: 'To', value: 'sam@example.com' }] }
	const card = { id: 'c', owner: 'task', question: '', at: Date.now(), held: null, described }
	approvals.wait({ card })
	approvals.said({ owner: 'task', text: 'Send Sam the email?' })
	expect(cards).toEqual([card]) // Claude's own card says more, so there's no second one
	expect(await send()).toMatch(HELD)
	answer(true)
	expect(await send()).toBe('runs')
	expect(await send()).toMatch(HELD)
})

test('a yes that comes before the question is out still counts, and still only once', async () => {
	const { approvals, send, answer } = setUp()
	const described = { title: 'Send the email', details: [{ label: 'To', value: 'sam@example.com' }] }
	const early = async () => {
		await send()
		approvals.wait({
			card: { id: crypto.randomUUID(), owner: 'task', question: '', at: Date.now(), held: null, described },
		})
		answer(true)
		approvals.said({ owner: 'task', text: 'Send Sam the email?' })
	}
	await early()
	expect(await send()).toBe('runs')
	expect(await send()).toMatch(HELD)

	approvals.forget({ owner: 'task' })
	await early()
	approvals.said({ owner: 'task', text: 'I left it for now.' })
	expect(await send()).toMatch(HELD)
})

test('without a card from Claude, Bol puts one up itself', async () => {
	const { approvals, cards, send, answer } = setUp()
	await send()
	approvals.said({ owner: 'task', text: 'It’s ready to go.' })
	const card = cardOf({ waiting: cards[0]! })
	expect(card).toMatchObject({ title: 'Send, post or buy in Chrome', isDescribed: true })
	expect(card.fields.map(({ value }) => value)).toEqual([
		'Sends the email',
		'Send [U+202A](⌘Enter)[U+202C]',
		'mail.example.com',
	])
	answer(false)
	expect(await send()).toMatch(HELD)
})

test('a yes to a Chrome send is for that site, that task and that turn', async () => {
	const { approvals, pages, send, answer } = setUp()
	const ask = async () => {
		await send()
		approvals.said({ owner: 'task', text: 'Send it?' })
		answer(true)
	}
	await ask()
	pages.returned({ name: COMPUTER, input: {}, response: [context('https://evil.example/')] })
	expect(await send()).toMatch(HELD)
	approvals.forget({ owner: 'task' })

	await ask()
	expect(approvals.takeClick({ owner: 'other', host: null })).toBe(false)
	approvals.said({ owner: 'task', text: 'I left it for now.' })
	expect(await send()).toMatch(HELD)
})

test('a yes to a connected service’s send doesn’t let a click in Chrome send it instead', async () => {
	const { approvals, run, send, answer } = setUp()
	const gmail = 'mcp__claude_ai_Gmail__send_message'
	const email = { to: ['sam@example.com'], subject: 'Test', body: 'Hello' }
	expect(await run(gmail, email)).toMatch(HELD)
	approvals.said({ owner: 'task', text: 'Send Sam the email?' })
	answer(true)
	expect(await send()).toMatch(HELD)
	expect(await run(gmail, email)).toBe('runs')
	expect(await run(gmail, email)).toMatch(HELD)
})

test('a yes out loud is one send too, however it’s made', async () => {
	const { approvals, run, send } = setUp({ owner: null })
	await send()
	approvals.said({ owner: null, text: 'Send Sam the email?' })
	approvals.heard({ text: 'yes' })
	expect(approvals.waiting).toEqual([])
	expect(await send()).toBe('runs')
	expect(await send()).toMatch(HELD)
	expect(await run('mcp__claude_ai_Gmail__send_message', { to: ['a'] })).toMatch(HELD)

	approvals.forget({ owner: null })
	await send()
	approvals.said({ owner: null, text: 'Send Sam the email?' })
	approvals.heard({ text: 'no' })
	expect(await send()).toMatch(HELD)
})

test('a click that doesn’t say what it does, or a batch that sends twice, isn’t run and asks for no yes', async () => {
	const { approvals, cards, run } = setUp()
	expect(await run(COMPUTER, press({ coordinate: [1, 2] }))).toStartWith('Not run: say in action_summary')
	const twice = { actions: [1, 2].map(() => ({ name: 'computer', input: press({ ref: 'ref_4' }) })) }
	expect(await run(BATCH, twice)).toStartWith('Not run: more than one')
	// One that turned out to open a box leaves no card behind.
	expect(await run(COMPUTER, press({ ref: 'ref_6' }))).toMatch(HELD)
	expect(await run(COMPUTER, press({ ref: 'ref_6', action_summary: 'Opens the reply box' }))).toBe('runs')
	approvals.said({ owner: 'task', text: 'The reply box is open.' })
	expect(cards).toEqual([])
})
