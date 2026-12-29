// What a click or a key press in the user's Chrome would send, post or buy. The call itself only says where it
// lands, so this goes by two things: the button's own label, remembered from when the page was read, and the few
// words each click has to come with (`action_summary`). A label that sends is held whatever those words say.
//
// It can't see everything: a click by its place on the screen has only Claude's words for it, a button can do more
// than its label says, and labels are recognized in English only. SAFETY_PROMPT asks for the same everywhere.

const CHROME = /^mcp__claude-in-chrome__(.+)$/

/** What Chrome's tools said about its tabs. They all belong to one Chrome, so one of these serves every conversation. */
export class Pages {
	private labels = new Map<string, string>()
	private hosts = new Map<number, string>()

	/** After a call: what reading a page said its buttons are, and which page each tab is on. */
	returned({ name, input, response }: { name: string; input: unknown; response: unknown }) {
		const tool = CHROME.exec(name)?.[1]
		if (tool == null) return
		const texts = textsIn({ response })
		for (const text of texts)
			for (const [, tab, url] of text.matchAll(/tabId (\d+): ".*" \("([^"\s]+)"\)$/gm)) {
				const host = hostOf({ url: url! })
				if (host == null) this.hosts.delete(Number(tab))
				else this.hosts.set(Number(tab), host)
			}
		const readings = stepsOf({ tool, input }).filter((step) => /^(?:find|read_page)$/.test(step.tool))
		const answers = tool === 'browser_batch' ? texts.filter((text) => /^\[(?:find|read_page)\]/.test(text)) : texts
		for (const [i, text] of answers.entries()) {
			const tab = (readings[i] ?? readings.at(-1))?.input.tabId
			if (typeof tab !== 'number') continue
			if (this.labels.size > 20_000) this.labels.clear()
			for (const line of text.split('\n')) {
				const found =
					/^\s*(?:\[\w+\] )?(?<role>\w+) "(?<label>.*)" \[(?<ref>ref_\d+)\]/.exec(line) ??
					/^\s*(?<ref>ref_\d+) (?<role>\w+) "(?<label>.*)"/.exec(line)
				if (found?.groups == null) continue
				const { role, label, ref } = found.groups
				this.labels.set(`${tab} ${ref}`, /^(?:textbox|searchbox|combobox)$/.test(role!) ? '' : label!)
			}
		}
	}

	/** What the page calls this, '' for a text field, or undefined when it wasn't read. */
	labelOf({ tab, ref }: { tab: unknown; ref: unknown }): string | undefined {
		return this.labels.get(`${tab} ${ref}`)
	}

	hostOf({ tab }: { tab: unknown }): string | null {
		return this.hosts.get(Number(tab)) ?? null
	}
}

function hostOf({ url }: { url: string }): string | null {
	return URL.canParse(url) ? new URL(url).host || null : null
}

function textsIn({ response }: { response: unknown }): string[] {
	if (typeof response === 'string') return [response]
	const blocks = Array.isArray(response) ? response : (response as { content?: unknown } | null)?.content
	if (!Array.isArray(blocks)) return []
	return blocks.flatMap((block: { text?: unknown } | null) => (typeof block?.text === 'string' ? [block.text] : []))
}

type Step = { tool: string; input: Record<string, unknown> }

/** The call, or each of a batch's. */
function stepsOf({ tool, input }: { tool: string; input: unknown }): Step[] {
	const fields = (input ?? {}) as Record<string, unknown>
	if (tool !== 'browser_batch') return [{ tool, input: fields }]
	if (!Array.isArray(fields.actions)) return []
	return fields.actions.map((action: { name?: unknown; input?: unknown } | null) => ({
		tool: String(action?.name ?? '').replace(CHROME, '$1'),
		input: (action?.input ?? {}) as Record<string, unknown>,
	}))
}

// MARK: Words

/** A button that sends, posts or pays when it's pressed, by its label. */
const SENDS_LABEL = new RegExp(
	[
		'(?:schedule )?send\\b',
		'post(?: (?:all|now|it|reply|comment|tweet|update|review))?$',
		'(?:tweet|repost|retweet|publish|submit|subscribe|donate|bid)\\b',
		'(?:buy|order|pay|book|reserve|rent|transfer)(?: (?:it )?(?:now|with|together|money|funds)\\b.*|\\s*[^\\w\\s].*)?$',
		'place (?:your |my |an? )?(?:order|bid)\\b',
		'(?:confirm|complete|finish|make|authori[sz]e|accept) (?:and|&) \\w+',
		'(?:confirm|complete|finish|make|authori[sz]e) (?:your |my |the |a )?(?:order|purchase|payment|booking|reservation|transfer|donation)\\b',
		'(?:reply|comment|share|invite) (?:now|all and send)$',
	].join('|'),
	'i',
)
/** A button that sends on one page and only opens something on another. */
const MAY_SEND_LABEL = /^(?:reply(?: all)?|comment|forward|share|invite|respond|confirm|request)$/i
/** What "submit" sends to nobody. */
const HARMLESS = /\b(?:search|sign[- ]?in|log[- ]?in|filters?|quer(?:y|ies)|captcha)\b/i

const VERBS =
	'(?:sends?|posts?|repl(?:y|ies)|comments?|publish(?:es)?|submits?|tweets?|retweets?|reposts?|forwards?|shares?|invites?|buys?|purchases?|orders?|pays?|donates?|subscribes?|transfers?|books?|reserves?|rents?|bids?)'
const DOES = new RegExp(
	`^(?:\\w+ly |then |also )?${VERBS}\\b(?!\\s+(?:tab|menu|page|list|view|filter|section)\\b)`,
	'i',
)
const CONCLUDES =
	/^(?:places?|confirms?|completes?|finish(?:es)?|makes?|authori[sz]es?|finali[sz]es?|checks? out)\b.*\b(?:orders?|purchases?|payments?|bookings?|reservations?|transfers?|donations?|bids?|send(?:ing)?|post(?:ing)?)\b/i
const PRESSES =
	/^(?:clicks?|press(?:es)?|hits?|taps?|activates?|triggers?|uses?)\b\s*(?:on )?(?:the |its )?(?:(?:cmd|command|ctrl|control|⌘)\W*)?(?:return|enter|button|link)?\s*["“'‘]?(.*)$/i
const OPENS =
	/^(?:opens?|shows?|brings? up|expands?|reveals?|starts?|begins?|goes to|switches|focus(?:es)?|selects?)\b/i

function sendsByLabel({ label }: { label: string }): boolean {
	const words = label.trim()
	if (words.split(/\s+/).length > 7 || HARMLESS.test(words)) return false
	return new RegExp(`^(?:${SENDS_LABEL.source})`, 'i').test(words)
}

function sendsByWords({ summary }: { summary: string }): boolean {
	const isPressing = /^\W*(?:clicks?|press(?:es)?|hits?|taps?|activates?|triggers?|uses?)\b/i.test(summary)
	// "Presses Return to send it" sends; "Opens the box to send a message" doesn't yet.
	const clauses = summary.split(
		isPressing ? /[,;:.]\s|\band\b|\bthen\b|\bto\b|\bwhich\b/i : /[,;.]\s|\band\b|\bthen\b/i,
	)
	return clauses.some((clause) => {
		const words = clause.trim()
		if (HARMLESS.test(words)) return false
		if (DOES.test(words) || CONCLUDES.test(words)) return true
		const pressed = PRESSES.exec(words)?.[1]?.replace(/["”'’]?\s*(?:button|link|icon|key)?\W*$/i, '')
		return pressed != null && pressed !== '' && (sendsByLabel({ label: pressed }) || MAY_SEND_LABEL.test(pressed))
	})
}

/** Where Return sends what was typed. */
const CHATS =
	/(?:^|\.)(?:slack\.com|web\.whatsapp\.com|messenger\.com|discord\.com|web\.telegram\.org|teams\.microsoft\.com|teams\.live\.com|chat\.google\.com|messages\.google\.com|instagram\.com)$/i
const NOT_A_MESSAGE = /\b(?:search|find|open|select|pick|choose|filter|jump|switch|new line|log ?in|sign ?in)/i
const SENDS_CODE =
	/\.(?:submit|requestSubmit)\s*\(|\bsendBeacon\s*\(|\bmethod['"]?\s*:\s*['"`](?:post|put|patch|delete)\b|\.open\s*\(\s*['"`](?:post|put|patch|delete)\b|\baxios\.(?:post|put|patch|delete)\b/i
const CLICKS_CODE = /\.click\s*\(|\bdispatchEvent\s*\(/

// MARK: A call

/** Something in Chrome that waits for a yes. */
export type BrowserSend = {
	/** What it does, as Claude put it or the button says. */
	what: string
	/** What the page calls it, where that's known. */
	button: string | null
	host: string | null
	/** The same label only opens something on other pages, so Claude may say that it does here. */
	mayOnlyOpen: boolean
	/** How many of a batch's steps send: one yes is for one. */
	count: number
}

const PRESS = /^(?:left_click|double_click|triple_click|left_click_drag)$/

/** What a call to Chrome would send, 'unsaid' when it doesn't say what a click does, or null. */
export function checkBrowser({
	name,
	input,
	pages,
}: {
	name: string
	input: unknown
	pages: Pages
}): BrowserSend | 'unsaid' | null {
	const tool = CHROME.exec(name)?.[1]
	if (tool == null) return null
	const found = stepsOf({ tool, input }).map((step) => checkStep({ step, pages }))
	const sends = found.filter((one) => one != null && one !== 'unsaid')
	if (sends[0] != null) return { ...sends[0], count: sends.length }
	return found.includes('unsaid') ? 'unsaid' : null
}

function checkStep({ step, pages }: { step: Step; pages: Pages }): BrowserSend | 'unsaid' | null {
	const { tool, input } = step
	const { action, text, ref, tabId } = input
	const summary = typeof input.action_summary === 'string' ? input.action_summary.trim() : ''
	const host = pages.hostOf({ tab: tabId })
	const held = (button: string | null = null, mayOnlyOpen = false): BrowserSend => ({
		what: summary || button || 'Sends it',
		button,
		host,
		mayOnlyOpen,
		count: 1,
	})

	if (tool === 'javascript_tool' && typeof text === 'string') {
		const labels = [...text.matchAll(/(['"`])((?:(?!\1).){2,60})\1/g)].map((match) => match[2]!)
		const isSend = CLICKS_CODE.test(text) && labels.some((label) => sendsByLabel({ label: wordsIn({ label }) }))
		return SENDS_CODE.test(text) || isSend ? held() : null
	}
	if (tool !== 'computer' || typeof action !== 'string') return null
	if (PRESS.test(action)) {
		const label = ref == null ? undefined : pages.labelOf({ tab: tabId, ref })
		if (label != null && sendsByLabel({ label })) return held(label)
		if (summary !== '' && sendsByWords({ summary })) return held(label ?? null)
		if (label != null && MAY_SEND_LABEL.test(label.trim()) && !OPENS.test(summary)) return held(label, true)
		return summary === '' && label == null ? 'unsaid' : null
	}
	const isReturn =
		action === 'type' ? /[\r\n]/.test(String(text)) : /(?:^|[\s+])(?:return|enter)\b/i.test(String(text))
	if ((action !== 'key' && action !== 'type') || !isReturn) return null
	if (action === 'key' && /\b(?:cmd|meta|command|ctrl|control)\+(?:\w+\+)*(?:return|enter)\b/i.test(String(text)))
		return held()
	// A new line, not the end of a message.
	if (action === 'key' && !/(?:^|\s)(?:return|enter)\b/i.test(String(text))) return null
	if (summary === '') return 'unsaid'
	if (sendsByWords({ summary })) return held()
	return host != null && CHATS.test(host) && !NOT_A_MESSAGE.test(summary) ? held() : null
}

/** "button[aria-label=Send" as "Send". */
function wordsIn({ label }: { label: string }): string {
	return label.replace(/^.*[=^*~$|]["']?/, '').replace(/["'\]]+$/, '')
}
