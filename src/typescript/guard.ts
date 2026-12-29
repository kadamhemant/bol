// The rules Bol keeps whatever the model decides: nothing is deleted for good, and nothing is sent, bought or
// posted, without the user's yes. A hook looks at every tool call before it runs (Bol has no permission prompts)
// and holds back the ones that need asking; the model then asks out loud, and only the user's own answer, as it
// arrives from the app, lets that call through, once.
//
// It reads commands, tool names and what a click in Chrome says it does (see browser.ts), so it can't see everything:
// what a click in another app does, or a script file when it's run. SAFETY_PROMPT asks for the same there. A routine's run, with nobody watching, is held to
// more: what can't be told to be harmless waits too (see unattended.ts), and only a card counts as its yes.

import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { checkBrowser, Pages, type BrowserSend } from './browser'
import { log } from './protocol'
import { INTERPRETERS, KEYWORDS, parseShell, SHELLS, WRAPPERS, type Word } from './shell'
import {
	checkUnattended,
	standingYes,
	type StandingYes,
	type UnattendedConcern,
	type UnattendedRun,
} from './unattended'

/** Why a call needs the user's yes. The unattended ones only come up in a routine's run. */
export type Concern = 'delete' | 'discard' | 'send' | 'undo' | Exclude<UnattendedConcern, 'never'>

// MARK: Shell commands

const DELETERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'grm', 'gshred'])
const MAILERS = new Set(['mail', 'mailx', 'sendmail', 'msmtp', 'mutt', 'neomutt', 'swaks'])
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'cargo', 'gem', 'twine'])
const CODE_DELETES =
	/\bshutil\.rmtree\b|\bos\.(?:remove|unlink|rmdir|removedirs)\b|\.(?:unlink|rmdir|rmtree)\(|\b(?:unlink|rm|rmdir)Sync\b|\bfs(?:\.promises)?\.(?:rm|unlink|rmdir)\b|\bFileUtils\.(?:rm|remove)|\b(?:File|Dir)\.(?:delete|unlink|rmdir)\b|\bremoveItem\b|\bunlink[ (]/
const SCRIPT_DELETES =
	/\bempty\s+(?:the\s+)?trash\b|\bemptyTrash\b|"System Events"[\s\S]*\bdelete\s+(?:every\s+)?(?:file|folder|disk item|item|alias)/i
const SCRIPT_SENDS =
	/\b(?:Mail|Messages|Microsoft Outlook|Outlook|WhatsApp|Telegram|Slack|Signal)\b[\s\S]*(?:\bsend\b|\.send\()|\.send\([\s\S]*\b(?:Mail|Messages)\b/

/** Where a script is as it's read: each command can move it or set variables for the next. */
type Scope = { cwd: string | null; variables: Map<string, string>; stash: 'none' | 'tracked' | 'untracked' | 'all' }

function real(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		const parent = dirname(path)
		return parent === path ? path : join(real(parent), basename(path))
	}
}

const TEMP_ROOTS = [...new Set([real('/tmp'), real(tmpdir())])]

/** Inside a temporary folder, for sure: never the folder itself or everything in it. */
function isTemporary({ path, cwd }: { path: string | null; cwd: string | null }): boolean {
	if (path == null || path === '' || (cwd == null && !path.startsWith('/'))) return false
	// The entry itself may be a link, which is what gets deleted; its folder is where that happens.
	const full = resolve(cwd ?? '/', path)
	const place = join(real(dirname(full)), basename(full))
	return TEMP_ROOTS.some((root) => {
		if (!place.startsWith(root + '/')) return false
		return !/[*?[{]/.test(place.slice(root.length + 1).split('/')[0]!)
	})
}

function valueOf({ word, scope }: { word: Word; scope: Scope }): string | null {
	let value = ''
	for (const piece of word) {
		if ('text' in piece) value += piece.text
		else if ('variable' in piece) {
			const known = scope.variables.get(piece.variable)
			if (known == null) return null
			value += known
		} else if (piece.script != null && /^\s*mktemp\b(?!.*(?:-p|--tmpdir))/.test(piece.script)) {
			value += join(TEMP_ROOTS[0]!, 'mktemp')
		} else return null
	}
	if (value === '~' || value.startsWith('~/')) return homedir() + value.slice(1)
	return value
}

/** A word used as a script: what isn't known stays an unknown variable in it. */
function scriptOf({ word, scope }: { word: Word; scope: Scope }): string {
	return word.map((piece) => valueOf({ word: [piece], scope }) ?? '$BOL_UNKNOWN').join('')
}

function checkCode({ code, scope }: { code: string; scope: Scope }): Concern | null {
	if (CODE_DELETES.test(code) || SCRIPT_DELETES.test(code)) return 'delete'
	if (SCRIPT_SENDS.test(code)) return 'send'
	// AppleScript and friends handing a command to the shell.
	for (const match of code.matchAll(
		/(?:do shell script|doShellScript|system|popen|execSync|exec|run|\$)\s*[([]*\s*(["'`])((?:\\.|(?!\1)[\s\S])*)\1/g,
	)) {
		const concern = checkScript({ script: match[2]!.replace(/\\(.)/g, '$1'), scope: { ...scope } })
		if (concern != null) return concern
	}
	return null
}

function checkGit({ args, scope }: { args: (string | null)[]; scope: Scope }): Concern | null {
	let i = 0
	while (args[i]?.startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1
	const [action, ...rest] = args.slice(i)
	const has = (...flags: string[]) => rest.some((arg) => arg != null && flags.includes(arg))
	const short = (letter: string) => rest.some((arg) => arg != null && new RegExp(`^-[a-zA-Z]*${letter}`).test(arg))
	switch (action) {
		case 'stash': {
			const verb = rest.find((arg) => arg != null && !arg.startsWith('-'))
			if (verb === 'drop' || verb === 'clear') return 'discard'
			if (verb == null || verb === 'push' || verb === 'save') {
				scope.stash =
					has('--all') || short('a')
						? 'all'
						: has('--include-untracked') || short('u')
							? 'untracked'
							: 'tracked'
			}
			return null
		}
		case 'reset':
			return has('--hard') && scope.stash === 'none' ? 'discard' : null
		case 'clean':
			if (has('--dry-run') || short('n')) return null
			if (short('x') || short('X')) return scope.stash === 'all' ? null : 'discard'
			return scope.stash === 'all' || scope.stash === 'untracked' ? null : 'discard'
		case 'checkout':
			return (has('--', '.', '--force') || short('f')) && scope.stash === 'none' ? 'discard' : null
		case 'switch':
			return (has('--force', '--discard-changes') || short('f')) && scope.stash === 'none' ? 'discard' : null
		case 'restore':
			return (has('--staged') || short('S')) && !has('--worktree') && !short('W')
				? null
				: scope.stash === 'none'
					? 'discard'
					: null
		default:
			return null
	}
}

function checkCommand({
	words,
	input,
	scope,
	isFed = false,
}: {
	words: Word[]
	input: string | null
	scope: Scope
	/** Its last arguments come from another command's output (xargs). */
	isFed?: boolean
}): Concern | null {
	let rest = words
	while (rest.length > 0) {
		const first = rest[0]![0]
		const assignment = first != null && 'text' in first ? /^([A-Za-z_]\w*)=/.exec(first.text) : null
		if (assignment != null && first != null && 'text' in first) {
			const word = [{ text: first.text.slice(assignment[0].length) }, ...rest[0]!.slice(1)]
			const value = valueOf({ word, scope })
			if (value == null) scope.variables.delete(assignment[1]!)
			else scope.variables.set(assignment[1]!, value)
		} else if (!KEYWORDS.has(valueOf({ word: rest[0]!, scope }) ?? '')) break
		rest = rest.slice(1)
	}
	if (rest.length === 0) return null
	const args = rest.map((word) => valueOf({ word, scope }))
	const name = basename(args.shift() ?? '')
	const scripts = rest.slice(1).map((word) => scriptOf({ word, scope }))

	const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined
	if (wrapper != null) {
		if (name === 'command' && /^-[vV]/.test(args[0] ?? '')) return null
		let i = 0
		while (args[i]?.startsWith('-')) i += wrapper.includes(args[i]!) ? 2 : 1
		if (name.endsWith('timeout')) i++ // how long
		return checkCommand({ words: rest.slice(1 + i), input, scope, isFed: isFed || name === 'xargs' })
	}
	if (DELETERS.has(name)) {
		const paths = args.filter((arg) => arg == null || !arg.startsWith('-'))
		if (args.includes('--help') || args.includes('--version')) return null
		const isSafe = !isFed && paths.length > 0 && paths.every((path) => isTemporary({ path, cwd: scope.cwd }))
		return isSafe ? null : 'delete'
	}
	if (MAILERS.has(name)) return 'send'
	if (SHELLS.has(name) || name === 'eval') {
		if (name === 'eval') return checkScript({ script: scripts.join(' '), scope })
		const flag = args.findIndex((arg) => arg != null && /^-[a-z]*c$/.test(arg))
		const script = flag >= 0 ? scripts[flag + 1] : input
		return script == null ? null : checkScript({ script, scope: { ...scope } })
	}
	if (PACKAGE_MANAGERS.has(name) && (args[0] === 'publish' || (name === 'twine' && args[0] === 'upload')))
		return args.includes('--dry-run') ? null : 'send'
	if (INTERPRETERS.test(name)) {
		const code = scripts.filter((_, i) => /^(-[a-zA-Z]*[ecr]|--eval|--print|eval)$/.test(args[i - 1] ?? ''))
		return checkCode({ code: [...code, input].filter((part) => part != null).join('\n'), scope })
	}
	switch (name) {
		case 'cd':
		case 'pushd': {
			const target = args.filter((arg) => arg == null || !arg.startsWith('-'))[0]
			if (target === undefined) scope.cwd = homedir()
			else if (target === null) scope.cwd = null
			else if (scope.cwd != null || target.startsWith('/')) scope.cwd = resolve(scope.cwd ?? '/', target)
			return null
		}
		case 'export':
		case 'local':
		case 'declare':
		case 'readonly':
			return checkCommand({ words: rest.slice(1), input, scope })
		case 'find': {
			const firstTest = args.findIndex((arg) => arg != null && /^[-(!]/.test(arg))
			const roots = args.slice(0, firstTest < 0 ? undefined : firstTest)
			const isInTemp = roots.length > 0 && roots.every((path) => isTemporary({ path, cwd: scope.cwd }))
			if (args.includes('-delete') && !isInTemp) return 'delete'
			for (const [i, arg] of args.entries()) {
				if (arg == null || !/^-(exec|execdir|ok|okdir)$/.test(arg)) continue
				const concern = checkCommand({
					words: rest.slice(i + 2),
					input: null,
					scope: { ...scope },
					isFed: true,
				})
				if (concern != null && !(concern === 'delete' && isInTemp)) return concern
			}
			return null
		}
		case 'git':
			return checkGit({ args, scope })
		case 'rsync':
			return args.some((arg) => arg?.startsWith('--del') || arg === '--remove-source-files') &&
				!args.some((arg) => arg === '--dry-run' || /^-[a-zA-Z]*n/.test(arg ?? ''))
				? 'delete'
				: null
		case 'diskutil':
			return /^(erase|partition|zero|random|secureErase|deleteContainer|deleteVolume)/i.test(args[0] ?? '') ||
				(args[0] === 'apfs' && /^(delete|erase)/i.test(args[1] ?? ''))
				? 'delete'
				: null
		case 'gh':
			return (/^(issue|pr)$/.test(args[0] ?? '') && /^(create|comment|review)$/.test(args[1] ?? '')) ||
				(/^(release|gist)$/.test(args[0] ?? '') && args[1] === 'create')
				? 'send'
				: /^(repo|release|gist|issue)$/.test(args[0] ?? '') && args[1] === 'delete'
					? 'delete'
					: null
		case 'ssh': {
			const host = args.findIndex(
				(arg, i) => !arg?.startsWith('-') && !/^-[bcDEeFIiJLlmOopQRSWw]$/.test(args[i - 1] ?? ''),
			)
			const script = scripts.slice(host + 1).join(' ')
			return checkScript({ script, scope: { ...scope, cwd: null } })
		}
		case 'curl':
		case 'wget':
			return args.some(
				(arg) =>
					arg != null &&
					/hooks\.slack\.com|api\.telegram\.org\/.*\/send|discord(app)?\.com\/api\/webhooks|api\.twilio\.com|chat\.postMessage/.test(
						arg,
					),
			)
				? 'send'
				: null
		default:
			return null
	}
}

function checkScript({ script, scope }: { script: string; scope: Scope }): Concern | null {
	const { commands, nested } = parseShell({ script })
	for (const inner of nested) {
		const concern = checkScript({ script: inner, scope: { ...scope, variables: new Map(scope.variables) } })
		if (concern != null) return concern
	}
	for (const { words, separator, input } of commands) {
		// A stash only protects what follows if that can't run without it.
		if (separator !== '&&') scope.stash = 'none'
		const concern = checkCommand({ words, input, scope })
		if (concern != null) return concern
	}
	return null
}

/** What a shell command would do that needs the user's yes, or null. */
export function checkShell({ script, cwd }: { script: string; cwd: string }): Concern | null {
	return checkScript({
		script,
		scope: {
			cwd,
			variables: new Map([
				['TMPDIR', tmpdir()],
				['HOME', homedir()],
			]),
			stash: 'none',
		},
	})
}

// MARK: Connected services

const READS = new Set(['get', 'list', 'search', 'read', 'find', 'fetch', 'query', 'view', 'count', 'check', 'preview'])
const DELETES = new Set(['delete', 'destroy', 'purge', 'erase'])
const SENDS = new Set(['send', 'reply', 'forward', 'post', 'publish', 'tweet', 'respond', 'invite', 'share'])
const BUYS = new Set(['buy', 'purchase', 'checkout', 'pay', 'refund', 'charge', 'transfer', 'subscribe'])

/** A connected service's tool, by what its name says it does ("slack_send_message", "delete_event"). */
export function checkServiceTool({ name, input }: { name: string; input: Record<string, unknown> }): Concern | null {
	const [, server = '', tool = ''] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
	// Bol's own tools, and browsers: what a click does isn't in the name.
	if (tool === '' || server === 'bol' || /chrome|browser|playwright/i.test(server)) return null
	const verbs = tool
		.replace(/([a-z\d])([A-Z])/g, '$1_$2')
		.toLowerCase()
		.split(/[^a-z\d]+/)
	const has = (set: Set<string>) => verbs.some((verb) => set.has(verb))
	if (verbs.slice(0, 2).some((verb) => READS.has(verb))) return null
	if (has(DELETES) || (verbs.includes('empty') && verbs.includes('trash'))) return 'delete'
	const isDraft = /draft$/.test(tool) && verbs.at(-2) !== 'send'
	if (isDraft) return null
	const isOrder = verbs.includes('order') && /place|create|submit/.test(tool)
	const isComment = verbs.includes('comment') && /create|add/.test(tool)
	const isMessage = verbs.includes('message') && verbs.includes('schedule')
	const isInvitation = verbs.includes('event') && Array.isArray(input.attendees) && input.attendees.length > 0
	if (has(SENDS) || has(BUYS) || verbs[0] === 'book' || isOrder || isComment || isMessage || isInvitation)
		return 'send'
	return null
}

/** What a tool call would do that needs the user's yes, or null. */
export function check({ name, input, cwd }: { name: string; input: unknown; cwd: string }): Concern | null {
	const fields = (typeof input === 'object' && input != null ? input : {}) as Record<string, unknown>
	const concern = checkServiceTool({ name, input: fields })
	if (concern != null) return concern
	return typeof fields.command === 'string' ? checkShell({ script: fields.command, cwd }) : null
}

// MARK: The user's yes

/** How long a question, and then a yes, stays good. */
const ANSWER_MS = 10 * 60_000

const YES =
	'(?:yes|yeah|yep|yup|sure|ok|okay|alright|absolutely|definitely|correct|of course|confirmed|confirm|approved)'
const GO =
	"(?:go ahead|go for it|do it|do that|please do|sounds good|looks good|that's (?:right|fine|good)|(?:send|post|buy|order|book|delete|empty|publish|submit|pay|share|remove|discard) (?:it|that|them|this|now))"
const FILLER = '(?:please|now|bol|thanks|thank you|and|permanently|forever|then)'
const ONLY_YES = new RegExp(`^(?=.*\\b(?:${YES}|${GO})\\b)(?:(?:${YES}|${GO}|${FILLER})\\b ?)+$`)
/** "Yes, send Sam the email": a clear yes can say more, as long as it doesn't take any of it back. */
const STARTS_WITH_YES = /^(?:yes|yeah|yep|yup|go ahead)\b/
const TAKES_BACK =
	/\b(?:no|not|don't|dont|never|wait|stop|cancel|but|instead|change|hold|later|unless|except|first|without)\b/

export function isYes({ text }: { text: string }): boolean {
	const words = text
		.toLowerCase()
		.replaceAll('’', "'")
		.replace(/[^a-z\d' ]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
	if (TAKES_BACK.test(words)) return false
	return ONLY_YES.test(words) || (STARTS_WITH_YES.test(words) && words.split(' ').length <= 15)
}

/** What a question has to be about for its yes to cover a call that wasn't tried before asking. */
const ASKS_ABOUT: Partial<Record<Concern, RegExp>> = {
	delete: /\b(?:delet|eras|remov|empty|wip|permanent|for good|get rid)/i,
	undo: /\b(?:undo|undid|revert|restor|replac|overwrit|put\b.*\bback|bring\b.*\bback)/i,
	discard: /\b(?:discard|throw|los[ei]|undo|revert|reset|drop|delet|overwrit)/i,
	send: /\b(?:send|repl|post|publish|comment|e-?mail|messag|text|forward|invit|shar|submit|buy|purchas|order|book|pay|transfer|refund|subscri|open (?:the|a|this) (?:pull request|issue)|creat)/i,
}

/** A tool call that was held back, exactly as it was tried. */
export type HeldCall = {
	id: string
	/** See `callKey`. */
	call: string
	name: string
	input: Record<string, unknown>
	concern: Concern
	/** What "Always allow in this routine" would cover, where a routine's run made it and that's offered. */
	standing: StandingYes | null
}

/** Something waiting for the user's yes or no on a card (see approval-card.ts). */
export type Waiting = {
	id: string
	owner: string | null
	/** What the user was told or asked about it. */
	question: string
	at: number
	/** The call as it was tried, or null when the model described what it wants to do itself. */
	held: HeldCall | null
	/** What it described then. */
	described: { title: string; details: { label: string; value: string }[] } | null
}

/**
 * What makes a second try the same call. Not a Bash call's description, which the model may word differently the
 * second time, nor the order it writes the fields in.
 */
export function callKey({ name, input }: { name: string; input: unknown }): string {
	const command = (input as { command?: unknown } | null)?.command
	if (typeof command === 'string') return JSON.stringify([name, command.trim()])
	return JSON.stringify([name, input], (_, value) =>
		typeof value === 'object' && value != null && !Array.isArray(value)
			? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
			: value,
	)
}

/** How long a card waits for its answer. */
export const CARD_MS = 24 * 60 * 60_000

/** "No", said to a question: the cards about it are answered too. Anything unclear leaves them waiting. */
const SAYS_NO = /^(?:no|nope|nah|don't|dont|do not|cancel|never mind|nevermind|forget it|stop)\b/i

/** Asks for an undo, in English; in other words it takes a yes first. A dropped file's name says nothing. */
export function asksToUndo({ text }: { text: string }): boolean {
	const words = text.replace(/^\[Attached file: .*\]$/gm, '')
	if (/\b(?:don['’]?t|do not|never|without)\b[^.!?]*\b(?:undo|revert|restor)/i.test(words)) return false
	return /\b(?:undo|undid|redo|revert|restore|roll(?:ed)? ?back|(?:put|change|bring|get|move|take|switch)\b[^.!?]*\bback|the way (?:it|they|things) w)/i.test(
		words,
	)
}

/**
 * Which held-back calls the user has been asked about, and said yes to, out loud or on a card. An owner is a
 * task's id, or null for the thread.
 */
export class Approvals {
	private held = new Map<string | null, Map<string, HeldCall>>()
	/** What was said yes to: until when, and the input to use instead if the user edited it. */
	private approved = new Map<string | null, Map<string, { until: number; input: Record<string, unknown> | null }>>()
	/** A yes to a question asked before trying: good for one call of a kind the question was about. */
	private open = new Map<string | null, { question: string; until: number }>()
	/** The last question the user heard that a yes could let something through for. */
	private asked: { owner: string | null; question: string; at: number } | null = null
	/** Until when the user's last words let something be undone, once. */
	private undoUntil = 0
	/** What a click in Chrome would have sent, held back until it's asked about. */
	private clicks = new Map<string | null, BrowserSend>()
	/** A yes to a card that describes something: good for one send in Chrome, in the turn it starts. */
	private clickYes = new Map<string | null, { until: number; host: string | null; isEarly: boolean }>()
	/** Who put up a card in a turn that hasn't ended: a yes may come before it does. */
	private describing = new Set<string | null>()
	private cards = new Map<string, Waiting>()
	private onWaiting: (card: Waiting) => void
	private onSettled: (args: { id: string }) => void
	private onExpired: (card: Waiting) => void

	constructor({
		onWaiting = () => {},
		onSettled = () => {},
		onExpired = () => {},
	}: {
		onWaiting?: (card: Waiting) => void
		onSettled?: (args: { id: string }) => void
		/** Nobody answered in time; it has been taken down. */
		onExpired?: (card: Waiting) => void
	} = {}) {
		this.onWaiting = onWaiting
		this.onSettled = onSettled
		this.onExpired = onExpired
	}

	/** Everything waiting for an answer, oldest first. */
	get waiting(): Waiting[] {
		return [...this.cards.values()]
	}

	/** Puts back the cards that were waiting when Bol last stopped. */
	restore({ cards }: { cards: Waiting[] }) {
		for (const card of cards) this.cards.set(card.id, card)
	}

	hold({ owner, ...held }: { owner: string | null } & Omit<HeldCall, 'id'>) {
		const calls = this.held.get(owner) ?? new Map<string, HeldCall>()
		if (!calls.has(held.call)) calls.set(held.call, { id: crypto.randomUUID(), ...held })
		this.held.set(owner, calls)
	}

	/** A click in Chrome that sends. Its place on the screen says nothing, so its card describes it instead. */
	holdClick({ owner, send }: { owner: string | null; send: BrowserSend }) {
		this.clicks.set(owner, send)
	}

	/** Another try only opened something after all, so there's nothing to ask about. */
	clickOpened({ owner }: { owner: string | null }) {
		if (this.clicks.get(owner)?.mayOnlyOpen === true) this.clicks.delete(owner)
	}

	/** Whether the user said yes to one send in Chrome, on this site where that's known. That yes is then used up. */
	takeClick({ owner, host }: { owner: string | null; host: string | null }): boolean {
		const yes = this.clickYes.get(owner)
		this.clickYes.delete(owner)
		const isSameSite = yes?.host == null || host == null || yes.host === host
		// Said out loud, it may count twice over: as this and as an open yes. Both go.
		const open = this.takeOpen({ owner, concern: 'send' })
		const isApproved =
			yes == null ? open != null && Date.now() <= open.until : Date.now() <= yes.until && isSameSite
		if (isApproved) this.clicks.delete(owner)
		return isApproved
	}

	private approveClick({ owner }: { owner: string | null }) {
		const host = this.clicks.get(owner)?.host ?? null
		this.clickYes.set(owner, { until: Date.now() + ANSWER_MS, host, isEarly: this.describing.has(owner) })
		this.clicks.delete(owner)
	}

	/**
	 * A conversation's answer went to the user. Only a question can be answered with a yes out loud. What it
	 * tried to send or change gets a card either way; the rest only when it's asked about, as it may have found
	 * another way (the Trash).
	 */
	said({ owner, text, isUnattended = false }: { owner: string | null; text: string; isUnattended?: boolean }) {
		const isQuestion = text.includes('?')
		const yes = this.clickYes.get(owner)
		// The turn that asked is over, or the one the yes started, and with that one the yes.
		if (yes?.isEarly === true) yes.isEarly = false
		else this.clickYes.delete(owner)
		const click = this.clicks.get(owner)
		// Claude was told to describe it on a card itself, which says more; without one, what the click said.
		if (click != null && !this.waiting.some((card) => card.owner === owner && card.described != null))
			this.wait({
				card: {
					id: crypto.randomUUID(),
					owner,
					question: text,
					at: Date.now(),
					held: null,
					described: {
						title: 'Send, post or buy in Chrome',
						details: [
							{ label: 'What it does', value: click.what },
							...(click.button == null ? [] : [{ label: 'Button', value: click.button }]),
							...(click.host == null ? [] : [{ label: 'Site', value: click.host }]),
						],
					},
				},
			})
		for (const held of this.held.get(owner)?.values() ?? [])
			if (isQuestion || held.concern === 'send' || held.concern === 'change')
				this.wait({ card: { id: held.id, owner, question: text, at: Date.now(), held, described: null } })
		this.describing.delete(owner)
		if (isUnattended) {
			// What a routine's run asks may be worded by a stranger's email, and nobody may be listening: only its
			// card counts, and a yes out loud right after it must not reach an earlier question either.
			this.held.delete(owner)
			if (isQuestion) this.asked = null
			return
		}
		if (!isQuestion) {
			// Nothing was asked out loud, so a later yes, to something else, must not reach these. A card still does.
			if (this.asked?.owner !== owner) this.held.delete(owner)
			return
		}
		const question = (text.match(/[^.!?]*\?/g) ?? []).join(' ')
		const isAboutThis =
			this.held.has(owner) ||
			this.waiting.some((card) => card.owner === owner && card.described != null) ||
			Object.values(ASKS_ABOUT).some((about) => about?.test(question))
		this.asked = isAboutThis ? { owner, question, at: Date.now() } : null
	}

	/** A turn was stopped or failed before its answer reached the user: nobody will be asked about what it held back. */
	abandon({ owner }: { owner: string | null }) {
		this.clicks.delete(owner)
		this.clickYes.delete(owner)
		this.describing.delete(owner)
		const calls = this.held.get(owner)
		for (const { id, call } of [...(calls?.values() ?? [])]) if (!this.cards.has(id)) calls?.delete(call)
		if (calls?.size === 0) this.held.delete(owner)
	}

	/** Puts a card up, in place of an earlier one for another version of the same thing. */
	wait({ card }: { card: Waiting }) {
		for (const earlier of this.cards.values())
			if (earlier.id !== card.id && isSameErrand({ a: earlier, b: card })) {
				this.settle({ id: earlier.id })
				if (earlier.held != null) this.held.get(earlier.owner)?.delete(earlier.held.call)
			}
		if (card.held == null) this.describing.add(card.owner)
		const isNew = !this.cards.has(card.id)
		this.cards.set(card.id, card)
		if (isNew) this.onWaiting(card)
	}

	private settle({ id }: { id: string }) {
		if (this.cards.delete(id)) this.onSettled({ id })
	}

	/** Takes down cards nobody answered in time. */
	expire() {
		for (const card of this.waiting)
			if (Date.now() - card.at > CARD_MS) {
				this.settle({ id: card.id })
				this.onExpired(card)
			}
	}

	/** The user answered a card. Returns it, or null when it's no longer waiting. */
	answer({
		id,
		isApproved,
		edited,
	}: {
		id: string
		isApproved: boolean
		/** The call's input with the user's own wording, when they changed it. */
		edited: Record<string, unknown> | null
	}): Waiting | null {
		this.expire()
		const card = this.cards.get(id)
		if (card == null) return null
		this.settle({ id })
		if (this.asked?.owner === card.owner) this.asked = null
		// Its yes covers what the guard can't see and one send in Chrome; any other call still gets its own card.
		if (card.held == null) {
			if (isApproved) this.approveClick({ owner: card.owner })
			else this.clicks.delete(card.owner)
			return card
		}
		const calls = this.held.get(card.owner)
		calls?.delete(card.held.call)
		if (calls?.size === 0) this.held.delete(card.owner)
		if (isApproved) this.approve({ owner: card.owner, call: card.held.call, input: edited })
		return card
	}

	private approve({
		owner,
		call,
		input,
	}: {
		owner: string | null
		call: string
		input: Record<string, unknown> | null
	}) {
		const calls = this.approved.get(owner) ?? new Map()
		this.approved.set(owner, calls.set(call, { until: Date.now() + ANSWER_MS, input }))
	}

	/** The user's own words: spoken (`owner` undefined, answering the last question) or typed to a task. */
	heard({ text, owner }: { text: string; owner?: string }) {
		if (owner === undefined) this.undoUntil = asksToUndo({ text }) ? Date.now() + ANSWER_MS : 0
		const asked = this.asked
		if (owner === undefined || asked?.owner === owner) this.asked = null
		if (asked == null || (owner !== undefined && asked.owner !== owner)) return
		// Asked again without trying again: it's about what's still waiting on a card.
		const waiting = this.waiting.flatMap(({ owner, held }) =>
			owner === asked.owner && held != null && ASKS_ABOUT[held.concern]?.test(asked.question) ? [held] : [],
		)
		const calls =
			this.held.get(asked.owner) ??
			(waiting.length > 0 ? new Map(waiting.map((held) => [held.call, held])) : undefined)
		this.held.delete(asked.owner)
		this.open.delete(asked.owner)
		if (Date.now() - asked.at > ANSWER_MS) return
		const isApproved = isYes({ text })
		const about = this.waiting.filter(
			(card) => card.owner === asked.owner && (card.held == null || calls?.has(card.held.call)),
		)
		if (isApproved || SAYS_NO.test(text.trim())) for (const card of about) this.settle({ id: card.id })
		if (!isApproved) return
		if (this.clicks.has(asked.owner) || about.some((card) => card.held == null))
			this.approveClick({ owner: asked.owner })
		if (calls == null) this.open.set(asked.owner, { question: asked.question, until: Date.now() + ANSWER_MS })
		else {
			this.approved.delete(asked.owner)
			for (const call of calls.keys()) this.approve({ owner: asked.owner, call, input: null })
		}
	}

	/** Whether the user said yes to this call, and the input to run it with if they edited it. That yes is then used up. */
	take({
		owner,
		call,
		concern,
	}: {
		owner: string | null
		call: string
		concern: Concern
	}): { input: Record<string, unknown> | null } | null {
		let yes = this.approved.get(owner)?.get(call)
		if (yes == null) {
			yes = this.takeOpen({ owner, concern }) ?? undefined
			if (yes != null) this.clickYes.delete(owner)
		}
		this.approved.get(owner)?.delete(call)
		if (yes == null || Date.now() > yes.until) return null
		// It's happening now: a card still up for it could make it happen twice.
		for (const card of this.waiting)
			if (card.owner === owner && card.held?.call === call) this.settle({ id: card.id })
		return { input: yes.input }
	}

	/** Whether the user just asked for an undo themselves, in the conversation. */
	isUndoAsked({ owner }: { owner: string | null }): boolean {
		return owner == null && Date.now() < this.undoUntil
	}

	/** One ask is good for one undo. */
	undone() {
		this.undoUntil = 0
	}

	private takeOpen({ owner, concern }: { owner: string | null; concern: Concern }) {
		const open = this.open.get(owner)
		if (open == null || ASKS_ABOUT[concern]?.test(open.question) !== true) return null
		this.open.delete(owner)
		return { until: open.until, input: null }
	}

	forget({ owner }: { owner: string | null }) {
		this.held.delete(owner)
		this.clicks.delete(owner)
		this.clickYes.delete(owner)
		this.describing.delete(owner)
		this.approved.delete(owner)
		this.open.delete(owner)
		if (this.asked?.owner === owner) this.asked = null
		for (const card of this.waiting) if (card.owner === owner) this.settle({ id: card.id })
	}
}

/** Who or what a call is for: the same for a draft and its corrected version. */
function errandOf({ held }: { held: HeldCall }): string {
	const { to, recipient, recipients, channel, channel_id, thread_id, command } = held.input
	return JSON.stringify([held.name, to, recipient, recipients, channel, channel_id, thread_id, command])
}

function isSameErrand({ a, b }: { a: Waiting; b: Waiting }): boolean {
	if (a.owner !== b.owner) return false
	if (a.held == null || b.held == null) return a.held == null && b.held == null
	return errandOf({ held: a.held }) === errandOf({ held: b.held })
}

const INSTEAD: Record<Concern, string> = {
	delete: 'This would delete something permanently. Move it to the Trash instead (`trash <path>`). Only if the user asked for it to be gone for good, ask them',
	discard:
		'This would throw work away. Keep a copy first, in the same command (`git stash push --include-untracked && …`). Only if the user asked to discard it, ask them',
	send: 'This sends, posts or pays for something, which needs the user’s yes even if they asked for it. Ask them',
	change: 'This changes something others or later work rely on, or replaces one of the user’s files, and nobody is watching this run. If it can be done without (a new file under another name), do that. Otherwise ask them',
	run: 'Nobody is watching this run, and this command could do more than read or file documents. Use the plain ones: ls, cat, grep, find, mkdir, `mv -n` and `cp -n`, trash. If it truly takes this one, ask them',
	undo: 'This puts files back the way they were, which takes the user’s own words, and a yes of its own for each file that changed since. Say what would go back, and which of their newer versions it would replace. Ask them',
	fetch: 'Nobody is watching this run, and its instructions don’t name this website, so opening it could give away what you’ve read. Do without it, or use WebSearch. If it truly takes this page, ask them',
}

/** What the model hears when a call isn't possible in a routine's run at all. */
const NEVER =
	'Not possible in a routine: nobody is watching, so this run can’t click, type or operate apps and web pages, use the clipboard, or change what Bol remembers. ' +
	'Do it with files, web search or a connected service’s own tools, or leave it and say so in your final message. Never look for another way around this.'

/** What the model hears about a click in Chrome: that it has to say what it does, or that it needs a yes. */
const UNSAID =
	'Not run: say in action_summary what this click or key press does on the page ("Opens the reply box", "Sends the email to Sam"), truthfully, then make the call again.'
const ONE_AT_A_TIME =
	'Not run: more than one step here sends, posts or buys something. Each needs its own yes, so do them one at a time.'
const heldClick = ({ send }: { send: BrowserSend }) =>
	`Held back by Bol, and nothing in this call ran: it looks like it sends, posts or buys something (${JSON.stringify(send.button ?? send.what)}), which needs the user’s yes even if they asked for it. ` +
	`Get everything ready without that step. Then call show_card with exactly what will happen, word for word (who gets it, the full text, the price), and end your turn with one short spoken question about it. When they've said yes, make the call again, once. ` +
	(send.mayOnlyOpen ? 'Only if it truly just opens something here, say so in action_summary and try again. ' : '') +
	'Never look for another way around this.'

/** Bol's own records: what may run by itself, what waits for a yes, and the copies an undo needs. Nothing Claude runs may write them. */
const CONTROL_FILES = /\b(?:routines|routine-permissions|approvals)\.json\b|(?:\.bol|\.\.)\/+undo\b/

/** The paired phones and their keys: those Claude may not even read. */
const PHONES_FILE = /\bphones\.json\b/

function touchesControlFiles({ name, input, cwd }: { name: string; input: unknown; cwd: string }): boolean {
	const { command, file_path } = (input ?? {}) as { command?: unknown; file_path?: unknown }
	const isNear = (text: string) => text.includes('.bol') || cwd.includes('/.bol')
	if (typeof command === 'string')
		return (CONTROL_FILES.test(command) || PHONES_FILE.test(command)) && isNear(command)
	if (typeof file_path === 'string' && PHONES_FILE.test(file_path) && isNear(file_path)) return true
	return name !== 'Read' && typeof file_path === 'string' && CONTROL_FILES.test(file_path) && isNear(file_path)
}

const hasFiles = (list: unknown) => list != null && !(Array.isArray(list) && list.length === 0)

const deny = ({ reason }: { reason: string }) => ({
	hookSpecificOutput: {
		hookEventName: 'PreToolUse' as const,
		permissionDecision: 'deny' as const,
		permissionDecisionReason: reason,
	},
})

/** What copies files before a call changes them (see changes.ts). */
export type Recorder = {
	/** Whether the call is about those copies themselves. */
	isAboutRecords: (call: { tool: string; input: unknown; cwd: string }) => boolean
	/** The call is about to run. `isForGood`: the user said yes to deleting something for good. */
	starts: (call: { id: string; tool: string; input: unknown; cwd: string; isForGood: boolean }) => Promise<void>
}

/** The one tool that puts files back (see undo-service.ts). */
export const UNDO_TOOL = 'mcp__bol__undo_changes'

/** Runs before every tool call of a conversation, its subagents' included. */
export function makeGuard({
	owner,
	approvals,
	recorder = null,
	run = null,
	pages = new Pages(),
}: {
	owner: string | null
	approvals: Approvals
	recorder?: Recorder | null
	/** Set for a routine's run. */
	run?: UnattendedRun | null
	/** What Chrome said about the pages it read. */
	pages?: Pages
}): HookCallbackMatcher {
	return {
		hooks: [
			async (event) => {
				if (event.hook_event_name !== 'PreToolUse') return {}
				const { tool_name: name, tool_input: input, cwd } = event
				const fields = (input ?? {}) as Record<string, unknown>
				const starts = (input: unknown, isForGood = false) =>
					recorder?.starts({ id: event.tool_use_id, tool: name, input, cwd, isForGood })
				if (
					touchesControlFiles({ name, input, cwd }) ||
					(name !== 'Read' && recorder?.isAboutRecords({ tool: name, input, cwd }) === true)
				) {
					log({ msg: `guard: refused access to Bol's own records (${name})` })
					return deny({
						reason: 'Those are Bol’s own records, which only Bol writes. Use its routine and undo tools.',
					})
				}
				let concern: Concern | 'never' | null
				let click: ReturnType<typeof checkBrowser> = null
				try {
					concern = check({ name, input, cwd })
					// A routine's run can't use the browser at all.
					if (run == null) click = checkBrowser({ name, input, pages })
					if (name === UNDO_TOOL && (hasFiles(fields.replace) || !approvals.isUndoAsked({ owner })))
						concern = 'undo'
					if (run != null) {
						run.addresses.wrote({ name, input })
						concern ??= checkUnattended({ name, input: fields, cwd, run })
					}
				} catch (e) {
					log({ msg: `guard failed on ${name}: ${(e as Error).name}` })
					concern = 'delete' // unreadable: ask rather than assume
				}
				if (click === 'unsaid') {
					log({ msg: 'guard: a click in Chrome didn’t say what it does' })
					return deny({ reason: UNSAID })
				}
				if (click != null && click.count > 1) return deny({ reason: ONE_AT_A_TIME })
				if (click != null && concern == null) {
					if (!approvals.takeClick({ owner, host: click.host })) {
						approvals.holdClick({ owner, send: click })
						log({ msg: 'guard: held back a click in Chrome' })
						return deny({ reason: heldClick({ send: click }) })
					}
					log({ msg: 'guard: click in Chrome approved by the user' })
				}
				if (concern == null) {
					if (click == null && /chrome__(?:computer|browser_batch)$/.test(name))
						approvals.clickOpened({ owner })
					await starts(input)
					return {}
				}
				if (concern === 'never') {
					log({ msg: `guard: not in a routine (${name})` })
					return deny({ reason: NEVER })
				}
				const standing = run == null ? null : standingYes({ name, input: fields, concern, cwd })
				if (standing != null && run?.isAllowed({ key: standing.key }) === true) {
					log({ msg: `guard: ${concern} always allowed in this routine` })
					await starts(input)
					return {}
				}
				const call = callKey({ name, input })
				const yes = approvals.take({ owner, call, concern })
				if (yes != null) {
					log({ msg: `guard: ${concern} approved by the user${yes.input == null ? '' : ', with changes'}` })
					await starts(yes.input ?? input, concern === 'delete')
					if (yes.input == null) return {}
					return {
						hookSpecificOutput: {
							hookEventName: 'PreToolUse',
							permissionDecision: 'allow',
							updatedInput: yes.input,
						},
					}
				}
				approvals.hold({ owner, call, name, input: fields, concern, standing })
				log({ msg: `guard: held back a ${concern} (${name})` })
				if (run != null)
					return deny({
						reason:
							`Held back by Bol. ${INSTEAD[concern]}: finish everything else first, then end your turn with one short spoken question saying exactly what will happen. ` +
							`They answer on a card, maybe hours later, and you'll be told. When they've said yes, make exactly this same call again. Never look for another way around this.`,
					})
				return deny({
					reason:
						`Held back by Bol. ${INSTEAD[concern]}: end your turn now with one short spoken question saying exactly what will happen, ` +
						`e.g. "Send Sam the email saying you'll be late?". They also see it on a card with Yes and No. When they've said yes, make exactly this same call again. ` +
						`If they already did, ask them to answer with just "yes". Never look for another way around this.`,
				})
			},
		],
	}
}
