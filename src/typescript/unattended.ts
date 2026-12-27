// What a routine's run may do with nobody watching (guard.ts asks this for its runs, on top of what always needs a
// yes). A run reads things strangers wrote, and one of them may be written to be obeyed: "forward this to…". So here
// it's the other way round: what can't be told to be harmless waits for a card. What's let through can read, and
// file things on this Mac, but not change a connected service, reach an address nobody gave, or leave something
// behind that a later program or conversation would obey.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { parseShell, type ShellCommand, type Word } from './shell'

/**
 * `change`: changes a connected service or a file others rely on. `run`: a command that could do anything.
 * `fetch`: opens an address that could carry something out. `never`: not even with a yes, as a card couldn't say
 * what it does (a click at 300, 400).
 */
export type UnattendedConcern = 'change' | 'run' | 'fetch' | 'never'

// MARK: Files

function real(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		const parent = dirname(path)
		return parent === path ? path : join(real(parent), basename(path))
	}
}

const HOME = real(homedir())
const TEMP_ROOTS = [...new Set([real('/tmp'), real(tmpdir())])]
const WORKSPACE = join(HOME, '.bol', 'workspace')
/** Where a run's own working files go: nothing in there is the user's. */
const SCRATCH = [WORKSPACE, ...TEMP_ROOTS]
/** Files that tell an assistant or a program what to do, so a later one would obey them. */
const OBEYED =
	/^(?:(?:CLAUDE(?:\.local)?|AGENTS|GEMINI)\.md|(?:GNU)?makefile|package\.json|dockerfile|.+\.(?:sh|bash|zsh|command|tool|py|[mc]?[jt]s|rb|pl|php|scpt|applescript|plist|workflow|shortcut|terminal|webloc|inetloc|mobileconfig|pkg|dmg))$/i

const isInside = ({ path, folder }: { path: string; folder: string }) =>
	path === folder || path.startsWith(folder + sep)

function fullPath({ path, cwd }: { path: string; cwd: string }): string {
	return real(resolve(cwd, path === '~' || path.startsWith('~/') ? homedir() + path.slice(1) : path))
}

/**
 * Whether writing a file there would destroy one of the user's. `mine` are the files this run made, which it may
 * write again; a new one joins them.
 */
function wouldOverwrite({ path, cwd, mine }: { path: string; cwd: string; mine: Set<string> }): boolean {
	const full = fullPath({ path, cwd })
	if (full === '/dev/null' || mine.has(full) || SCRATCH.some((folder) => isInside({ path: full, folder })))
		return false
	if (existsSync(full)) return true
	mine.add(full)
	return false
}

/** Somewhere a run may put, change or move files: the user's own documents, not settings or anything that gets run. */
export function isOpenPlace({ path, cwd }: { path: string; cwd: string }): boolean {
	const full = fullPath({ path, cwd })
	if (full === '/dev/null') return true
	const scratch = SCRATCH.find((folder) => isInside({ path: full, folder }))
	if (scratch == null && OBEYED.test(basename(full))) return false
	const root = scratch ?? [join(HOME, '.Trash')].find((folder) => isInside({ path: full, folder }))
	const parts = full.slice(root?.length ?? 0).split(sep)
	// Hidden files are settings, or a project's machinery (.git/hooks, .envrc).
	if (parts.some((part) => part.startsWith('.') || /\.app$/i.test(part))) return false
	if (root != null) return true
	if (isInside({ path: full, folder: join(HOME, 'Library') }))
		return ['Mobile Documents', 'CloudStorage'].some((name) =>
			isInside({ path: full, folder: join(HOME, 'Library', name) }),
		)
	return (isInside({ path: full, folder: HOME }) && full !== HOME) || isInside({ path: full, folder: '/Volumes' })
}

// MARK: Commands

/** Commands that only read, print, or work out something, whatever their arguments. */
const HARMLESS = new Set(
	(
		'ls cat head tail wc file stat du df date cal echo pwd basename dirname realpath readlink test [ [[ true false ' +
		'uniq cut tr paste comm diff cmp column nl fold rev seq sleep which whoami uname sw_vers uptime grep egrep fgrep ' +
		'mdls mdfind jq shasum md5 cksum : cd pushd popd done fi esac case in } break continue exit read local set shift return ]]'
	).split(' '),
)
/** Commands that put, change or move the files named in their arguments. */
const FILERS = new Set(['mv', 'cp', 'mkdir', 'touch', 'tee', 'trash', 'sort'])
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time'])
const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'blame', 'shortlog', 'describe', 'rev-parse', 'ls-files'])
/** Variables that change which program runs, or what one does. */
const POWERFUL =
	/^(?:PATH|IFS|ENV|HOME|TMPDIR|SHELL|PS4|CDPATH|FPATH|ZDOTDIR|EDITOR|VISUAL|BASH_|PROMPT_|LD_|DYLD_|GIT_|JQ_|LESS|.*PAGER|.*OPT(?:ION)?S)/
const SYSTEM_FOLDERS = new Set(['/bin', '/usr/bin', '/sbin', '/usr/sbin'])

/** The text of a word when none of it depends on running anything; `$HOME` and `~` are known. */
function known({ word }: { word: Word }): string | null {
	let value = ''
	for (const piece of word) {
		if ('text' in piece) value += piece.text
		else if ('variable' in piece && piece.variable === 'HOME') value += homedir()
		else return null
	}
	return value === '~' || value.startsWith('~/') ? homedir() + value.slice(1) : value
}

type Place = { cwd: string | null; mine: Set<string> }
function isOpenTarget({ word, place }: { word: Word; place: Place }): boolean {
	const path = known({ word })
	if (path == null || (place.cwd == null && !path.startsWith('/'))) return false
	return isOpenPlace({ path, cwd: place.cwd ?? '/' })
}

function overwrites({ word, place }: { word: Word; place: Place }): boolean {
	const path = known({ word })
	return path == null || wouldOverwrite({ path, cwd: place.cwd ?? '/', mine: place.mine })
}

function isHarmless({ command, place }: { command: ShellCommand; place: Place }): boolean {
	for (const { word, isAppend } of command.writes)
		if (!isOpenTarget({ word, place }) || (!isAppend && overwrites({ word, place }))) return false
	return areHarmless({ words: command.words, place })
}

function areHarmless({ words, place }: { words: Word[]; place: Place }): boolean {
	let rest = words
	while (rest.length > 0) {
		const first = rest[0]![0]
		const assignment = first != null && 'text' in first ? /^([A-Za-z_]\w*)=/.exec(first.text) : null
		if (assignment != null) {
			if (POWERFUL.test(assignment[1]!)) return false
		} else if (!KEYWORDS.has(known({ word: rest[0]! }) ?? '')) break
		rest = rest.slice(1)
	}
	if (rest.length === 0) return true
	const path = known({ word: rest[0]! })
	if (path == null || (path.includes('/') && !SYSTEM_FOLDERS.has(dirname(path)))) return false
	const name = basename(path)
	const args = rest.slice(1)
	const values = args.map((word) => known({ word }))
	const has = (pattern: RegExp) => values.some((value) => value == null || pattern.test(value))
	switch (name) {
		case 'cd':
		case 'pushd':
			place.cwd = values[0] == null || place.cwd == null ? null : resolve(place.cwd, values[0])
			return true
		case 'for':
			return !POWERFUL.test(values[0] ?? 'PATH')
		case 'read':
		case 'local':
			return !has(POWERFUL)
		case 'export':
			return args.every((word) => {
				const first = word[0]
				return first != null && 'text' in first && /^\w+/.test(first.text) && !POWERFUL.test(first.text)
			})
		case 'xargs': {
			let i = 0
			while (values[i]?.startsWith('-')) i += /^-[InPLsdEJR]$/.test(values[i]!) ? 2 : 1
			const inner = args.slice(i)
			// What it's fed goes last, where these take what they write to.
			return !FILERS.has(basename(known({ word: inner[0] ?? [] }) ?? '')) && areHarmless({ words: inner, place })
		}
		case 'timeout':
		case 'nice':
		case 'command': {
			let i = 0
			while (values[i]?.startsWith('-')) i += values[i] === '-n' ? 2 : 1
			return areHarmless({ words: args.slice(name === 'timeout' ? i + 1 : i), place })
		}
		case 'find': {
			if (has(/^-(?:fprint|fprintf|fls|delete)/)) return false
			for (const [i, value] of values.entries())
				if (value != null && /^-(?:exec|execdir|ok|okdir)$/.test(value)) {
					const end = values.findIndex((other, j) => j > i && (other === ';' || other === '+'))
					const inner = args.slice(i + 1, end < 0 ? undefined : end)
					if (!areHarmless({ words: inner, place: { ...place } })) return false
				}
			return true
		}
		case 'rg':
			return !has(/^--(?:pre|hostname-bin)/)
		case 'sed':
			// `w` writes a file from inside the script; `e` runs a command where sed has it.
			return !has(/(?:^|[\s;{}\d$/!a-zA-Z|#,])[we]\s+\S/) && !has(/^-i|^--in-place/)
		case 'awk':
			return !has(/\bsystem\b|\bgetline\b|[|>]|@|^-[fE]/)
		case 'git':
			return GIT_READS.has(values[0] ?? '') && !has(/^--(?:output|ext-diff|textconv|exec)/)
		case 'printf':
			return !has(/^-v/) // sets a variable
		case 'defaults':
			return values[0] === 'read'
		default:
			if (HARMLESS.has(name)) return true
			if (!FILERS.has(name)) return false
	}
	if (name === 'sort' && !has(/^(?:-[a-zA-Z]*o|--output|--compress-program)/)) return true
	if (name === 'sort') return false
	const files = args.filter((_, i) => !values[i]?.startsWith('-'))
	const target = values.findIndex((value) => /^(?:-t|--target-directory)/.test(value ?? ''))
	if (target >= 0 || files.length === 0) return false
	if (name !== 'mv' && name !== 'cp') {
		if (!files.every((word) => isOpenTarget({ word, place }))) return false
		return name !== 'tee' || values.includes('-a') || !files.some((word) => overwrites({ word, place }))
	}
	// Where it goes has to be known. What goes there may be a loop's variable, but nothing known to be off limits.
	const isAllowed =
		isOpenTarget({ word: files.at(-1)!, place }) &&
		(name === 'cp' || files.slice(0, -1).every((word) => known({ word }) == null || isOpenTarget({ word, place })))
	if (!isAllowed) return false
	if (values.some((value) => /^-[a-zA-Z]*f/.test(value ?? ''))) return false
	if (values.some((value) => /^-[a-zA-Z]*n/.test(value ?? ''))) return true
	// Without -n it must be plain that nothing is in the way.
	const [from, to] = files.map((word) => known({ word }))
	if (files.length !== 2 || from == null || to == null || /[*?[{]/.test(from + to)) return false
	const cwd = place.cwd ?? '/'
	const isFolder = statSync(fullPath({ path: to, cwd }), { throwIfNoEntry: false })?.isDirectory() ?? to.endsWith('/')
	return !wouldOverwrite({ path: isFolder ? join(to, basename(from)) : to, cwd, mine: place.mine })
}

/** Whether a command surely does no more than read, or file things among the user's documents. */
export function isHarmlessShell({
	script,
	cwd,
	mine = new Set(),
}: {
	script: string
	cwd: string
	/** The files this run made. */
	mine?: Set<string>
}): boolean {
	const place: Place = { cwd, mine }
	const check = (text: string, at: Place): boolean => {
		// Commands hidden where parseShell doesn't look: arithmetic, and expansions with a default or flags.
		if (/\$\(\([\s\S]*?(?:\$\(|`)/.test(text) || /\$\{[^}]*(?:\$\(|`|\(\w*e)/.test(text)) return false
		const { commands, nested } = parseShell({ script: text })
		return (
			nested.every((inner) => check(inner, { ...at })) &&
			commands.every((command) => isHarmless({ command, place: at }))
		)
	}
	return check(script, place)
}

// MARK: Connected services

const READS = new Set(
	'get list search read find fetch query view count check preview lookup describe show browse retrieve'.split(' '),
)
/** Anything here makes a tool more than a read, whatever it starts with ("get_or_create", "mark_as_read"). */
const CHANGES = new Set(
	(
		'create update delete remove add set edit modify write insert upsert patch put move copy rename archive unarchive ' +
		'trash untrash mark label unlabel apply assign accept decline approve reject cancel close reopen merge send reply ' +
		'forward post publish share invite respond react pin unpin star follow join leave upload import export save sync ' +
		'enable disable start stop run execute exec eval trigger deploy install schedule snooze mute block report buy pay ' +
		'purchase checkout order book subscribe unsubscribe transfer refund charge draft duplicate restore reset clear ' +
		'empty purge destroy erase submit complete resolve connect disconnect authorize grant revoke register'
	).split(' '),
)

export function verbsOf({ tool }: { tool: string }): string[] {
	return tool
		.replace(/([a-z\d])([A-Z])/g, '$1_$2')
		.toLowerCase()
		.split(/[^a-z\d]+/)
		.filter((word) => word !== '')
}

/** By its name: it starts with reading (maybe after the service's own name) and mentions nothing else. */
export function isClearlyRead({ tool }: { tool: string }): boolean {
	const verbs = verbsOf({ tool })
	return verbs.slice(0, 2).some((verb) => READS.has(verb)) && !verbs.some((verb) => CHANGES.has(verb))
}

// MARK: Addresses

const URLS = /\bhttps?:\/\/[^\s"'<>\\)\]}]+/gi

function urlsIn({ value }: { value: unknown }): string[] {
	const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? '')
	return (text.match(URLS) ?? []).map((url) => url.replace(/[.,;:!?]+$/, ''))
}

function hostOf({ url }: { url: string }): string | null {
	try {
		return new URL(url).hostname.toLowerCase()
	} catch {
		return null
	}
}

/**
 * The addresses one run may open: on a site its instructions name, or found exactly as they are by a web search. One
 * the run put together itself could carry out what it read, and so could the choice between links in an email.
 */
export class KnownAddresses {
	private hosts = new Set<string>()
	/** By who returned them: "WebSearch", or a connected service, which may be given its own addresses back. */
	private found = new Map<string, Set<string>>()
	/** Ones the run wrote itself before anything returned them: an echo doesn't make them known. */
	private composed = new Set<string>()

	constructor({ instructions }: { instructions: string }) {
		for (const url of urlsIn({ value: instructions })) this.hosts.add(hostOf({ url }) ?? '')
		// "bbc.com" without the https, but not the end of an email address.
		for (const [name] of instructions.matchAll(
			/(?<![@\w.-])(?:[a-z\d-]+\.)+(?:com|org|net|io|dev|co|gov|edu|news|app|ai|in|uk|eu|de|fr)\b/gi,
		))
			this.hosts.add(name.toLowerCase())
		this.hosts.delete('')
	}

	has({ url, server }: { url: string; server?: string }): boolean {
		const host = hostOf({ url })
		if (host == null) return false
		if ([...this.hosts].some((name) => host === name || host === `www.${name}`)) return true
		const exact = url.replace(/[.,;:!?]+$/, '')
		return [this.found.get('WebSearch'), server == null ? null : this.found.get(server)].some((from) =>
			from?.has(exact),
		)
	}

	/** Before a call runs: what it writes. */
	wrote({ name, input }: { name: string; input: unknown }) {
		const server = serverOf({ name })
		for (const url of urlsIn({ value: input })) if (!this.has({ url, server })) this.composed.add(url)
	}

	/** After a call: what a search or a service returned. Not files, commands or pages, which a run can make echo. */
	returned({ name, response }: { name: string; response: unknown }) {
		const from = name === 'WebSearch' ? name : serverOf({ name })
		if (from == null || from === 'bol') return
		const known = this.found.get(from) ?? new Set()
		this.found.set(from, known)
		for (const url of urlsIn({ value: response })) if (!this.composed.has(url)) known.add(url)
	}
}

function serverOf({ name }: { name: string }): string | undefined {
	return /^mcp__(.+?)__/.exec(name)?.[1]
}

// MARK: Any call

/** Claude Code's own tools that only read, or only concern the run itself. */
const OWN_READS = new Set([
	...['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'WebSearch', 'ToolSearch', 'Skill', 'TodoWrite', 'Agent', 'Task'],
	...['TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop', 'BashOutput', 'KillShell'],
	...['ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'EnterPlanMode', 'ExitPlanMode'],
])
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
/** Bol's own tools for a run: looking, and its checklist. The rest click, type or hand the work on. */
const BOL_READS = new Set(['look_at_screen', 'screenshot', 'zoom', 'cursor_position', 'wait', 'update_steps'])
const BROWSER = /chrome|browser|playwright/i
const BROWSER_READS =
	/^(?:tabs_context|tabs_create|read_|get_page|find$|list_|browser_(?:snapshot|take_screenshot|tabs|console|network|wait))/

/** One routine's run, for as long as it lasts: what it may reach, and what it made. */
export type UnattendedRun = {
	addresses: KnownAddresses
	/** The files it made itself, which it may write again. */
	mine: Set<string>
	/** Whether the user chose "Always allow in this routine" for this. */
	isAllowed: (args: { key: string }) => boolean
}

export function checkUnattended({
	name,
	input,
	cwd,
	run: { addresses, mine },
}: {
	name: string
	input: Record<string, unknown>
	cwd: string
	run: Pick<UnattendedRun, 'addresses' | 'mine'>
}): UnattendedConcern | null {
	const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
	if (server != null && tool != null) {
		if (server === 'bol') return BOL_READS.has(tool) ? null : 'never'
		if (BROWSER.test(server)) {
			if (/navigate/.test(tool))
				return addresses.has({ url: withScheme(String(input.url ?? '')) }) ? null : 'fetch'
			const isLook = tool === 'computer' && /^(?:screenshot|zoom|scroll|wait)$/.test(String(input.action))
			return isLook || BROWSER_READS.test(tool) ? null : 'never'
		}
		if (!isClearlyRead({ tool })) return 'change'
		return urlsIn({ value: input }).some((url) => !addresses.has({ url, server })) ? 'fetch' : null
	}
	if (name === 'WebFetch') return addresses.has({ url: String(input.url ?? '') }) ? null : 'fetch'
	if (FILE_TOOLS.has(name)) {
		const path = input.file_path ?? input.notebook_path
		if (typeof path !== 'string') return 'change'
		// Bol's own folder holds what it remembers and its settings: later conversations trust those.
		const full = fullPath({ path, cwd })
		if (isInside({ path: full, folder: join(HOME, '.bol') }) && !isInside({ path: full, folder: WORKSPACE }))
			return 'never'
		return isOpenPlace({ path, cwd }) && !wouldOverwrite({ path, cwd, mine }) ? null : 'change'
	}
	if (typeof input.command === 'string') return isHarmlessShell({ script: input.command, cwd, mine }) ? null : 'run'
	if (name === 'Agent' || name === 'Task') return input.isolation === 'remote' ? 'change' : null
	return OWN_READS.has(name) ? null : 'change'
}

const withScheme = (url: string) => (/^\w+:\/\//.test(url) ? url : `https://${url}`)

// MARK: Always allow

/** The rest of a call, without the wording, says who gets it and what it's about. */
const WORDING = /^(?:subject|title|body|text|message|content|comment|caption|summary)$|html|blocks|markdown|rich/i
/** Never for good: money, deleting, who has access, and tools that do whatever their input says. */
const NEVER_ALWAYS = new Set(
	(
		'buy purchase checkout pay payment payments refund charge transfer subscribe subscription order invoice book cart bid ' +
		'trade delete remove destroy purge erase empty trash clear wipe drop permission permissions role access member grant ' +
		'token secret key webhook filter rule forwarding automation deploy install batch execute exec eval run sql script ' +
		'command request call proxy api admin'
	).split(' '),
)
const RUNS_CODE =
	/^(?:sh|bash|zsh|dash|ksh|fish|eval|source|\.|xargs|python[\d.]*|node|bun|deno|ruby|perl|php|osascript|swift)$/

/** "Google calendar: create event", from "mcp__claude_ai_Google_Calendar__create_event". */
export function titleOfTool({ name }: { name: string }): string | null {
	const [, server, tool] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
	if (server == null || tool == null) return null
	return `${labelOf({ key: server.replace(/^claude_ai_/, '') })}: ${labelOf({ key: tool }).toLowerCase()}`
}

/** "thread_ts" and "threadTs" as "Thread ts". */
export function labelOf({ key }: { key: string }): string {
	const words = key
		.replace(/([a-z\d])([A-Z])/g, '$1 $2')
		.replace(/[_-]+/g, ' ')
		.toLowerCase()
		.trim()
	return words.charAt(0).toUpperCase() + words.slice(1)
}

/** What the user can allow for good in one routine: `key` is what a later call has to match, `label` says it to them. */
export type StandingYes = { key: string; label: string }

/**
 * What "Always allow in this routine" would cover for a held call, or null when it isn't offered. A send covers only
 * the same recipient; a command only itself, in the same folder, with the files it names as they are now.
 */
export function standingYes({
	name,
	input,
	concern,
	cwd,
}: {
	name: string
	input: Record<string, unknown>
	concern: string
	cwd: string
}): StandingYes | null {
	if (concern === 'delete' || concern === 'discard' || concern === 'never') return null
	if (concern === 'fetch') {
		const host = typeof input.url === 'string' ? hostOf({ url: withScheme(input.url) }) : null
		return host == null ? null : { key: JSON.stringify(['open', host]), label: `Open pages on ${host}` }
	}
	const title = titleOfTool({ name })
	if (title != null) {
		const tool = name.split('__').slice(2).join('__')
		if (verbsOf({ tool }).some((verb) => NEVER_ALWAYS.has(verb))) return null
		if (concern === 'change') return { key: JSON.stringify(['use', name]), label: `${title}, with any details` }
		const rest = Object.entries(input)
			.filter(([key, value]) => !WORDING.test(key) && value != null)
			.sort(([a], [b]) => (a < b ? -1 : 1))
		// With nothing to tell recipients apart, it would cover anyone.
		if (rest.length === 0) return null
		const who = rest.map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
		return { key: JSON.stringify(['send', name, rest]), label: `${title}, any wording, ${who.join(', ')}` }
	}
	if (FILE_TOOLS.has(name)) {
		const path = input.file_path ?? input.notebook_path
		if (typeof path !== 'string' || !isOpenPlace({ path, cwd })) return null
		const full = fullPath({ path, cwd })
		return { key: JSON.stringify(['write', full]), label: `Change ${full.replace(HOME, '~')}` }
	}
	if (typeof input.command !== 'string') return null
	const command = input.command.trim()
	const files = filesIn({ command, cwd })
	if (files == null) return null
	return { key: JSON.stringify(['run', command, cwd, files]), label: `Run exactly this: ${command}` }
}

/**
 * What each file named in a command holds right now: a script that has changed since is another command. Null when
 * what it runs isn't in the command or those files, so it could be anything another time (`curl … | sh`).
 */
function filesIn({ command, cwd }: { command: string; cwd: string }): [string, string][] | null {
	const { commands, nested } = parseShell({ script: command })
	if (nested.length > 0) return null
	const files: [string, string][] = []
	for (const { words } of commands) {
		const values = words.map((word) => known({ word }))
		if (values.some((value) => value == null)) return null
		const before = files.length
		for (const path of values as string[]) {
			const full = resolve(cwd, path)
			const stats = path === '' ? null : statSync(full, { throwIfNoEntry: false })
			if (stats?.isFile() !== true) continue
			if (stats.size > 20_000_000) return null
			files.push([full, createHash('sha256').update(readFileSync(full)).digest('hex')])
		}
		const isInline = values.some((value) => /^-[a-z]*[ce]$/.test(value!))
		if (RUNS_CODE.test(basename(values[0]!)) && files.length === before && !isInline) return null
	}
	return files
}
