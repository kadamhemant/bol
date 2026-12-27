// What Bol changed on this Mac, so it can be put back (see undo.ts). Just before a tool call runs, the files it may
// touch (touched.ts) are looked at and copied; just after, whatever stayed the same is forgotten again. On a Mac's
// normal disk a copy is a clone: instant, and taking no room until the original changes.
//
// It covers the shell and helpers as well as the editing tools, which the SDK's own file history doesn't; that one
// also refuses to work with conversations kept in a store, as all of Bol's are.
//
// The copies are the user's files. They stay in ~/.bol/undo, readable only by them, for a week and up to 2 GB.
// Passwords and keys are never copied, links are never followed, and a call is never held up for long: what
// couldn't be copied is written down instead, for an undo to say.

import { dlopen } from 'bun:ffi'
import { lstatSync, readdirSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, statfs, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { z } from 'zod'
import { BOL_DIR, WORKSPACE_DIR } from './constants'
import { log } from './protocol'
import { MAX_PATHS, touchedBy, walk, type Touched } from './touched'

export const KEEP_MS = 7 * 24 * 60 * 60_000
export const KEEP_BYTES = 2 * 1024 ** 3
/** One file or folder bigger than this isn't copied. */
const MAX_BYTES = 1024 ** 3
const MAX_FILES = 5000
/** How long all copying before one call may take. */
const COPY_MS = 3000
/** Below this much free disk, a copy may only take a small part of what's left, so that small files still get one. */
const SPARE_BYTES = 1024 ** 3
const LAST_PART = 0.02

// MARK: What is where

const StateSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('absent') }),
	z.object({ kind: z.literal('file'), id: z.string(), size: z.number(), mtimeMs: z.number(), mode: z.number() }),
	z.object({ kind: z.literal('link'), id: z.string(), target: z.string() }),
	z.object({
		kind: z.literal('folder'),
		id: z.string(),
		mtimeMs: z.number(),
		mode: z.number(),
		/** What's in it, for one Bol made: null when nobody asked, or there's too much. */
		contents: z.string().nullable(),
	}),
	/** A device, a socket: nothing Bol would touch. */
	z.object({ kind: z.literal('other'), id: z.string() }),
])
export type State = z.infer<typeof StateSchema>

/** What's at a path, itself: a link is a link, whatever it points to. */
export function stateOf({ path, hasContents = false }: { path: string; hasContents?: boolean }): State {
	let stats
	try {
		stats = lstatSync(path)
	} catch {
		return { kind: 'absent' }
	}
	const id = `${stats.dev}:${stats.ino}`
	const mode = stats.mode & 0o7777
	if (stats.isSymbolicLink()) return { kind: 'link', id, target: readlinkSync(path) }
	if (stats.isFile()) return { kind: 'file', id, size: stats.size, mtimeMs: stats.mtimeMs, mode }
	if (!stats.isDirectory()) return { kind: 'other', id }
	return { kind: 'folder', id, mtimeMs: stats.mtimeMs, mode, contents: hasContents ? contentsOf(path) : null }
}

function contentsOf(folder: string): string | null {
	const paths = walk({ folder, limit: MAX_FILES }).filter((path) => basename(path) !== '.DS_Store')
	if (paths.length >= MAX_FILES) return null
	const hash = new Bun.CryptoHasher('sha256')
	for (const path of paths.sort()) {
		const state = stateOf({ path })
		const about = state.kind === 'file' ? [state.size, state.mtimeMs, state.mode] : []
		hash.update(JSON.stringify([path.slice(folder.length), state.kind, ...about]))
	}
	return hash.digest('hex')
}

/** Whether nothing happened to it in between. The id isn't compared: a file put back from a copy has a new one. */
export function isSame(a: State, b: State): boolean {
	if (a.kind === 'file' && b.kind === 'file') return a.size === b.size && a.mtimeMs === b.mtimeMs && a.mode === b.mode
	if (a.kind === 'link' && b.kind === 'link') return a.target === b.target
	if (a.kind === 'folder' && b.kind === 'folder')
		return a.mode === b.mode && (a.contents == null || b.contents == null || a.contents === b.contents)
	return a.kind === b.kind && (a.kind === 'absent' || idOf(a) === idOf(b))
}

export const idOf = (state: State) => (state.kind === 'absent' ? null : state.id)

function real(path: string): string {
	try {
		return realpathSync(path)
	} catch {
		const parent = dirname(path)
		return parent === path ? path : join(real(parent), basename(path))
	}
}

/** The path itself with its folder's links resolved, so nothing that happens to those later leads elsewhere. */
export const placeOf = (path: string) => (dirname(path) === path ? path : join(real(dirname(path)), basename(path)))

const isInside = ({ path, folder }: { path: string; folder: string }) =>
	path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)

// MARK: What is never copied

const SECRET_FOLDERS =
	/^(?:\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.docker|\.password-store|keychains|gcloud|gh|1password|bitwarden)$/i
const SECRET_FILES =
	/^(?:\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.my\.cnf|\.git-credentials|\.htpasswd|\.env(?:\..+)?|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|\.?credentials(?:\.\w+)?|client_secret.*\.json|service[-_]?account.*\.json|secrets?(?:\.\w+)?|login data|cookies|key4\.db|logins\.json|.+\.(?:keychain|keychain-db|pem|key|p12|pfx|p8|ppk|jks|keystore|kdbx?|ovpn|asc|gpg|1pif|agilekeychain|opvault))$/i

/** Keys, passwords and the like: Bol keeps no second copy of those. */
export function isSecret({ path }: { path: string }): boolean {
	const parts = path.split(sep)
	return SECRET_FILES.test(parts.at(-1)!) || parts.some((part) => SECRET_FOLDERS.test(part))
}

export const HOME = real(homedir())
/** Bol's and Claude Code's own records: not the user's files, and not what "undo that" is about. */
function isOwnRecord({ path }: { path: string }): boolean {
	const bol = real(BOL_DIR)
	if (isInside({ path, folder: bol })) return !isInside({ path, folder: real(WORKSPACE_DIR) })
	return ['projects', 'plans', 'todos', 'file-history'].some((name) =>
		isInside({ path, folder: join(HOME, '.claude', name) }),
	)
}

// MARK: Records

export const WHY = {
	secret: 'it may hold a password or key, which Bol never copies',
	big: 'it was too big to copy',
	slow: 'copying it would have taken too long',
	space: 'there was no room for a copy',
	failed: 'it couldn’t be copied',
	link: 'it’s a link, and the file it points to changed',
	forGood: 'you said yes to deleting it for good',
	unseen: 'Bol couldn’t tell beforehand that it would change',
} as const
const WhySchema = z.enum(Object.keys(WHY) as [keyof typeof WHY, ...(keyof typeof WHY)[]])
type Why = z.infer<typeof WhySchema>

const EntrySchema = z.object({
	path: z.string(),
	before: StateSchema,
	/** Null while the call runs. */
	after: StateSchema.nullable(),
	/** The copy's name, taken before the call. */
	copy: z
		.string()
		.regex(/^[0-9a-f-]{36}$/)
		.nullable(),
	bytes: z.number(),
	/** Why there's no copy. */
	why: WhySchema.nullable(),
	/** An earlier step of the same request already holds what it was, so undoing that one is enough. */
	isEarlier: z.boolean(),
})
export type Entry = z.infer<typeof EntrySchema>

const StepSchema = z.object({
	entries: z.array(EntrySchema),
	/** What went where, found by looking for the same file afterwards. */
	moves: z.array(z.object({ from: z.string(), to: z.string() })),
})
export type Step = z.infer<typeof StepSchema>

const ChangeSetSchema = z.object({
	id: z.string().regex(/^[0-9a-f-]{36}$/),
	/** The task that made the changes, or null for the conversation. */
	job: z.string().nullable(),
	/** The task's name. */
	name: z.string().nullable(),
	threadId: z.string().nullable(),
	at: z.number(),
	steps: z.array(StepSchema),
	/** Programs it ran that may have changed files Bol can't tell. */
	programs: z.array(z.string()),
	elsewhere: z.array(z.enum(['apps', 'services'])),
	/** Files that changed while one of those ran, of which there's no copy. */
	uncovered: z.array(z.string()),
	/** Its request is over: what comes next belongs to another. */
	isClosed: z.boolean(),
	/** The undo that put it back. */
	undoneBy: z.string().nullable(),
	/** It is itself an undo, of this one. */
	undoes: z.string().nullable(),
	/** After it, things are as they were before Bol: true for an undo, false again for an undo of that. */
	isPutBack: z.boolean(),
})
export type ChangeSet = z.infer<typeof ChangeSetSchema>

/** A conversation's own name for itself: a task's id, or null. */
type Owner = string | null
type Listing = Map<string, { id: string; size: number; mtimeMs: number; isFile: boolean }>
type Pending = {
	owner: Owner
	set: ChangeSet
	step: Step
	touched: Touched
	listings: Map<string, Listing>
	/** The files links pointed to, to see whether those changed. */
	linked: Map<string, string>
	/** It carries on in the background after the call returned. */
	isLate: boolean
	/** Set once it's being finished. */
	ending: Promise<void> | null
}

function listingOf(folder: string): Listing {
	const listing: Listing = new Map()
	let names: string[] = []
	try {
		names = readdirSync(folder)
	} catch {}
	if (names.length > MAX_FILES) return listing
	for (const name of names) {
		if (name.startsWith('.')) continue
		const state = stateOf({ path: join(folder, name) })
		if (state.kind === 'file')
			listing.set(name, { id: state.id, size: state.size, mtimeMs: state.mtimeMs, isFile: true })
		else if (state.kind === 'folder') listing.set(name, { id: state.id, size: 0, mtimeMs: 0, isFile: false })
	}
	return listing
}

/** What a link leads to, as a fingerprint, without opening it. */
function linkedState(path: string): string {
	try {
		const { ino, size, mtimeMs } = statSync(path)
		return `${ino}:${size}:${mtimeMs}`
	} catch {
		return ''
	}
}

/** Copies one file, or a folder with everything in it. */
export type Copy = (args: { from: string; to: string; isFolder: boolean; timeoutMs: number }) => Promise<void>
export const copyWhole: Copy = async ({ from, to, isFolder, timeoutMs }) => {
	if (!isFolder && clone({ from, to })) return
	// -c clones where it can, -p keeps permissions, dates and attributes, -P copies links as links.
	const timeout = Math.max(1, Math.ceil(timeoutMs))
	const run = Bun.spawn(['/bin/cp', '-cpRP', from, to], { stdout: 'ignore', stderr: 'pipe', timeout })
	const [code, problem] = await Promise.all([run.exited, new Response(run.stderr).text()])
	if (code === 0) return
	if (run.signalCode != null) throw new DOMException('too slow', 'TimeoutError')
	throw Object.assign(new Error('cp failed'), { code: problem.includes('No space left') ? 'ENOSPC' : 'EIO' })
}

/**
 * macOS's own instant copy of a file, dates and permissions included. False where there is none, as on another
 * disk. Bun's copyFile sometimes clones, but copies small files by hand and loses their dates.
 */
let libc: { clonefile: (from: Uint8Array, to: Uint8Array, flags: number) => number } | null | undefined
function clone({ from, to }: { from: string; to: string }): boolean {
	if (libc === undefined)
		try {
			libc = dlopen('/usr/lib/libSystem.B.dylib', {
				clonefile: { args: ['ptr', 'ptr', 'u32'], returns: 'i32' },
			}).symbols as unknown as typeof libc
		} catch (e) {
			libc = null
			log({ msg: `undo: copying without clones: ${(e as Error).name}` })
		}
	const NO_FOLLOW = 1
	return libc?.clonefile(Buffer.from(`${from}\0`), Buffer.from(`${to}\0`), NO_FOLLOW) === 0
}

export class ChangeLog {
	private readonly dir: string
	/** Where the user's Trash is. */
	readonly trash: string
	private readonly copy: Copy
	private readonly freeBytes: (path: string) => Promise<number>
	private readonly keepBytes: number
	private readonly maxBytes: number
	private readonly copyMs: number
	private readonly now: () => number
	/** Oldest first. */
	private sets: ChangeSet[] = []
	private pending = new Map<string, Pending>()
	private saving: Promise<void> = Promise.resolve()
	/** Something about a task's or the conversation's changes is different now. */
	onChange: (args: { set: ChangeSet }) => void = () => {}

	constructor({
		dir,
		trash = join(HOME, '.Trash'),
		copy = copyWhole,
		freeBytes = async (path) => {
			const { bavail, bsize } = await statfs(path)
			return bavail * bsize
		},
		keepBytes = KEEP_BYTES,
		maxBytes = MAX_BYTES,
		copyMs = COPY_MS,
		now = Date.now,
	}: {
		dir: string
		trash?: string
		copy?: Copy
		freeBytes?: (path: string) => Promise<number>
		keepBytes?: number
		maxBytes?: number
		copyMs?: number
		now?: () => number
	}) {
		this.dir = dir
		this.trash = trash
		this.copy = copy
		this.freeBytes = freeBytes
		this.keepBytes = keepBytes
		this.maxBytes = maxBytes
		this.copyMs = copyMs
		this.now = now
	}

	get all(): readonly ChangeSet[] {
		return this.sets
	}

	copyPath({ set, entry }: { set: ChangeSet; entry: Entry }): string | null {
		return entry.copy == null ? null : join(this.dir, set.id, entry.copy)
	}

	// MARK: On disk

	/** What was recorded before Bol last stopped. */
	async load() {
		await mkdir(this.dir, { recursive: true, mode: 0o700 })
		await chmod(this.dir, 0o700)
		const names = await readdir(this.dir)
		for (const name of names.filter((name) => name.endsWith('.json'))) {
			const file = join(this.dir, name)
			try {
				const set = ChangeSetSchema.parse(JSON.parse(await readFile(file, 'utf8')))
				if (`${set.id}.json` !== name) throw new Error('misnamed')
				this.sets.push(set)
			} catch (e) {
				log({ msg: `undo: a record is unreadable: ${(e as Error).name}` })
				await rename(file, `${file}.unreadable`).catch(() => {})
			}
		}
		this.sets.sort((a, b) => a.at - b.at)
		// Bol stopped in the middle of these: as things stand now is as far as they got.
		for (const set of this.sets)
			for (const step of set.steps)
				if (step.entries.some((entry) => entry.after == null)) {
					await this.finish({ set, step, touched: null, listings: new Map(), linked: new Map() })
					this.save({ set })
				}
		const known = new Set(this.sets.map((set) => set.id))
		for (const name of names)
			if (/^[0-9a-f-]{36}$/.test(name) && !known.has(name)) await this.dropCopies({ id: name })
		await this.prune()
	}

	save({ set }: { set: ChangeSet }) {
		const text = JSON.stringify(set)
		const file = join(this.dir, `${set.id}.json`)
		this.saving = this.saving
			.then(async () => {
				if (!this.sets.includes(set)) return
				await writeFile(`${file}.new`, text, { mode: 0o600 })
				await rename(`${file}.new`, file)
			})
			.catch((e) => log({ msg: `undo: ${(e as Error).name}` }))
	}

	/** Resolves once every record so far is on disk. */
	saved() {
		return this.saving
	}

	/** Only ever Bol's own copies, whose time is up. */
	private async dropCopies({ id }: { id: string }) {
		await rm(join(this.dir, id), { recursive: true, force: true }).catch(async () => {
			// A copied folder may be one that can't be changed.
			await Bun.spawn(['/bin/chmod', '-R', '-N', 'u+rwx', join(this.dir, id)], { stderr: 'ignore' }).exited
			await rm(join(this.dir, id), { recursive: true, force: true }).catch(() => {})
		})
	}

	private async drop({ set }: { set: ChangeSet }) {
		this.sets = this.sets.filter((other) => other !== set)
		await this.saving
		await rm(join(this.dir, `${set.id}.json`), { force: true }).catch(() => {})
		await this.dropCopies({ id: set.id })
	}

	/** Lets go of what is over a week old, then of the oldest until the rest fits. */
	async prune() {
		const isIdle = (set: ChangeSet) => ![...this.pending.values()].some((pending) => pending.set === set)
		for (const set of [...this.sets])
			if (isIdle(set) && this.now() - set.at > KEEP_MS) {
				await this.drop({ set })
				this.onChange({ set })
			}
		for (const set of this.sets.slice(0, -1)) {
			if (this.sets.reduce((sum, set) => sum + bytesOf(set), 0) <= this.keepBytes) break
			if (!isIdle(set) || bytesOf(set) === 0) continue
			await this.drop({ set })
			this.onChange({ set })
			log({ msg: 'undo: let go of the oldest copies to make room' })
		}
	}

	// MARK: Whose changes

	/** A new request: what's changed from here on is undone apart from what came before. */
	begin({ owner }: { owner: Owner }) {
		for (const set of this.sets)
			if (set.job === owner && !set.isClosed && ![...this.pending.values()].some((p) => p.set === set)) {
				set.isClosed = true
				this.save({ set })
			}
	}

	/** The conversation got another id. */
	rebind({ from, to }: { from: string | null; to: string }) {
		for (const set of this.sets)
			if (set.threadId === from && from !== to) {
				set.threadId = to
				this.save({ set })
			}
	}

	/** The user deleted that conversation or those tasks. */
	async forget({ threadId, jobs }: { threadId: string; jobs: string[] }) {
		for (const set of [...this.sets])
			if (set.threadId === threadId || (set.job != null && jobs.includes(set.job))) await this.drop({ set })
	}

	/** Now, but always after every other set, so their order holds after a restart. */
	private stamp(): number {
		return Math.max(this.now(), ...this.sets.map(({ at }) => at + 1))
	}

	open(about: { job: Owner; name: string | null; threadId: string | null; undoes?: ChangeSet }): ChangeSet {
		const { undoes, ...rest } = about
		const set: ChangeSet = {
			id: crypto.randomUUID(),
			...rest,
			at: this.stamp(),
			steps: [],
			programs: [],
			elsewhere: [],
			uncovered: [],
			isClosed: undoes != null,
			undoneBy: null,
			undoes: undoes?.id ?? null,
			isPutBack: undoes == null ? false : !undoes.isPutBack,
		}
		this.sets.push(set)
		return set
	}

	// MARK: Around a call

	/** Whether a call reaches into the records and copies themselves, which only Bol does. */
	isAboutRecords({ tool, input, cwd }: { tool: string; input: unknown; cwd: string }): boolean {
		try {
			const { paths, removed, pairs } = touchedBy({ name: tool, input, cwd })
			const dir = real(this.dir)
			const isWithin = [...paths].some(
				(path) => isInside({ path: real(path), folder: dir }) || isInside({ path: placeOf(path), folder: dir }),
			)
			const takesAlong = [...removed, ...pairs.map(({ from }) => from)]
			return isWithin || takesAlong.some((path) => isInside({ path: dir, folder: real(path) }))
		} catch (e) {
			log({ msg: `undo: couldn't read a call: ${(e as Error).name}` })
			return false
		}
	}

	/** Just before a call runs. Never throws: whatever goes wrong, the call is the user's and goes ahead. */
	async before({
		owner,
		name,
		threadId,
		call,
		tool,
		input,
		cwd,
		isForGood = false,
	}: {
		owner: Owner
		name: string | null
		threadId: string | null
		/** Its id, to find it again when it's done. */
		call: string
		tool: string
		input: unknown
		cwd: string
		/** The user said yes to deleting it for good, so no copy may be left. */
		isForGood?: boolean
	}) {
		try {
			const touched = touchedBy({ name: tool, input, cwd })
			if (touched.paths.size + touched.programs.size + touched.elsewhere.size === 0) return
			let set = this.sets.findLast((set) => set.job === owner && !set.isClosed)
			set ??= this.open({ job: owner, name, threadId })
			const step: Step = { entries: [], moves: [] }
			const pending: Pending = {
				owner,
				set,
				step,
				touched,
				listings: new Map(),
				linked: new Map(),
				isLate: (input as { run_in_background?: unknown } | null)?.run_in_background === true,
				ending: null,
			}
			this.pending.set(call, pending)
			for (const folder of [...touched.watched].slice(0, 50)) {
				const place = real(folder)
				if (place !== HOME && !isOwnRecord({ path: place })) pending.listings.set(place, listingOf(place))
			}
			await this.look({ ...pending, isForGood })
			if (step.entries.length > 0) {
				set.steps.push(step)
				this.save({ set })
			}
		} catch (e) {
			log({ msg: `undo: couldn't record a call: ${(e as Error).name}` })
		}
	}

	/** Writes down how the paths are now, with copies. */
	async look({
		set,
		step,
		touched,
		linked,
		isForGood = false,
		copyMs = this.copyMs,
	}: Pick<Pending, 'set' | 'step' | 'touched' | 'linked'> & { isForGood?: boolean; copyMs?: number }) {
		const until = performance.now() + copyMs
		const seen = new Set<string>()
		const add = async (path: string) => {
			if (seen.has(path) || isOwnRecord({ path })) return
			seen.add(path)
			const before = stateOf({ path, hasContents: touched.removed.has(path) })
			if (before.kind === 'other') return
			const entry: Entry = { path, before, after: null, copy: null, bytes: 0, why: null, isEarlier: false }
			step.entries.push(entry)
			if (before.kind === 'link') linked.set(path, linkedState(path))
			if (before.kind === 'absent' || before.kind === 'link') return
			if (isForGood && touched.removed.has(path)) {
				entry.why = 'forGood'
				return
			}
			if (isHeldEarlier({ set, step, entry })) entry.isEarlier = true
			// A folder that's only moved, or written into, needs none.
			else if (before.kind === 'file' || touched.removed.has(path)) await this.take({ set, entry, until })
		}
		for (const path of [...touched.paths].slice(0, MAX_PATHS)) {
			const place = placeOf(path)
			if (touched.removed.has(path)) touched.removed.add(place)
			// Folders it will have to make on the way there.
			const missing: string[] = []
			for (let parent = dirname(place); !isThere(parent); parent = dirname(parent)) missing.unshift(parent)
			for (const parent of missing) await add(parent)
			await add(place)
		}
	}

	private async take({ set, entry, until }: { set: ChangeSet; entry: Entry; until: number }) {
		const { path, before } = entry
		const isFolder = before.kind === 'folder'
		const files = isFolder ? walk({ folder: path, limit: MAX_FILES }) : []
		if (isSecret({ path }) || files.some((file) => isSecret({ path: file }))) {
			entry.why = 'secret'
			return
		}
		let bytes = before.kind === 'file' ? before.size : 0
		for (const file of files) {
			const state = stateOf({ path: file })
			if (state.kind === 'file') bytes += state.size
		}
		if (bytes > this.maxBytes || files.length >= MAX_FILES) {
			entry.why = 'big'
			return
		}
		const timeoutMs = until - performance.now()
		if (timeoutMs <= 0) {
			entry.why = 'slow'
			return
		}
		const copy = crypto.randomUUID()
		const to = join(this.dir, set.id, copy)
		try {
			const free = await this.freeBytes(this.dir)
			const isRoomy = free - bytes >= SPARE_BYTES || (free > 0 && bytes <= free * LAST_PART)
			if (bytesOf(set) + bytes > this.keepBytes || !isRoomy) {
				entry.why = 'space'
				return
			}
			await mkdir(join(this.dir, set.id), { recursive: true, mode: 0o700 })
			await this.copy({ from: path, to, isFolder, timeoutMs })
			// Swapped for something else meanwhile, a link perhaps: that's no copy of this.
			if (!isSame(stateOf({ path }), before) || idOf(stateOf({ path })) !== idOf(before))
				throw new Error('changed')
			entry.copy = copy
			entry.bytes = bytes
		} catch (e) {
			const code = (e as { code?: string }).code
			entry.why = (e as Error).name === 'TimeoutError' ? 'slow' : code === 'ENOSPC' ? 'space' : 'failed'
			if (entry.why !== 'slow') await rm(to, { recursive: true, force: true }).catch(() => {})
		}
	}

	/** Just after a call returned. */
	async after({ call, response = null }: { call: string; response?: unknown }) {
		const pending = this.pending.get(call)
		if (pending == null) return
		pending.isLate ||= (response as { backgroundTaskId?: unknown } | null)?.backgroundTaskId != null
		if (!pending.isLate) await this.end({ call, pending })
	}

	/** This conversation's turn is over. `isLateToo`: so is what it ran in the background. */
	async settle({ owner, isLateToo = true }: { owner: Owner; isLateToo?: boolean }) {
		for (const [call, pending] of [...this.pending])
			if (pending.owner === owner && (isLateToo || !pending.isLate)) await this.end({ call, pending })
	}

	/** Whether a call of this conversation is still running, other than in the background. */
	isRunning({ owner }: { owner: Owner }): boolean {
		return [...this.pending.values()].some((pending) => pending.owner === owner && !pending.isLate)
	}

	private end({ call, pending }: { call: string; pending: Pending }): Promise<void> {
		pending.ending ??= this.complete({ call, pending })
		return pending.ending
	}

	private async complete({ call, pending }: { call: string; pending: Pending }) {
		const { set, touched } = pending
		try {
			await this.finish(pending)
			set.programs = [...new Set([...set.programs, ...touched.programs])].slice(0, 20)
			set.elsewhere = [...new Set([...set.elsewhere, ...touched.elsewhere])]
			set.at = this.stamp()
		} catch (e) {
			log({ msg: `undo: couldn't finish a record: ${(e as Error).name}` })
		}
		this.pending.delete(call)
		if (set.steps.length + set.programs.length + set.elsewhere.length + set.uncovered.length === 0) {
			if (![...this.pending.values()].some((other) => other.set === set)) await this.drop({ set })
			return
		}
		this.sets.sort((a, b) => a.at - b.at)
		this.save({ set })
		await this.prune()
		this.onChange({ set })
	}

	/** Works out what a step did, and lets go of what it left alone. */
	async finish({
		set,
		step,
		touched,
		listings,
		linked,
	}: Pick<Pending, 'set' | 'step' | 'listings' | 'linked'> & { touched: Touched | null }) {
		const entryAt = new Map(step.entries.map((entry) => [entry.path, entry]))
		const add = (path: string, before: State, why: Why | null) => {
			const known = entryAt.get(path)
			if (known != null) return known
			const after = stateOf({ path, hasContents: before.kind === 'absent' })
			const entry: Entry = { path, before, after, copy: null, bytes: 0, why, isEarlier: false }
			entryAt.set(path, entry)
			step.entries.push(entry)
			return entry
		}
		for (const entry of step.entries)
			entry.after = stateOf({ path: entry.path, hasContents: isWatchedWhole(entry) })
		for (const [path, was] of linked) {
			const entry = entryAt.get(path)
			if (entry != null && was !== linkedState(path) && linkedState(path) !== '') entry.why = 'link'
		}

		// The same file under another name was moved. Look where the call named, in the folders it worked in, and in the Trash.
		const places = new Map<string, string>()
		const note = (path: string) => {
			const id = idOf(stateOf({ path }))
			if (id != null && !places.has(id)) places.set(id, path)
		}
		for (const entry of step.entries) note(entry.path)
		const later = new Map([...listings.keys()].map((folder) => [folder, listingOf(folder)]))
		for (const [folder, listing] of later)
			for (const [name, { id }] of listing) if (!places.has(id)) places.set(id, join(folder, name))
		const isGone = (entry: Entry) => entry.before.kind !== 'absent' && idOf(entry.before) !== idOf(entry.after!)
		if (step.entries.some((entry) => isGone(entry) && !places.has(idOf(entry.before)!))) {
			const { trash } = this
			for (const entry of step.entries) if (isGone(entry)) note(join(trash, basename(entry.path)))
			// macOS may not let Bol list it; the names above often do.
			for (const name of await readdir(trash).catch(() => [])) note(join(trash, name))
		}
		for (const [folder, listing] of listings)
			for (const [name, { id, size, mtimeMs, isFile }] of listing) {
				const path = join(folder, name)
				const now = later.get(folder)?.get(name)
				if (now?.id === id || entryAt.has(path)) continue
				const to = places.get(id)
				// Renamed by something that didn't say so.
				if (to != null && now == null)
					add(path, isFile ? { kind: 'file', id, size, mtimeMs, mode: 0o644 } : folderState(id), 'unseen')
			}
		for (const entry of [...step.entries]) {
			if (!isGone(entry)) continue
			const to = places.get(idOf(entry.before)!)
			if (to != null && to !== entry.path) {
				step.moves.push({ from: entry.path, to })
				add(to, { kind: 'absent' }, null)
				continue
			}
			// Moved to another disk: a new file there, the same in every other way.
			const pair = touched?.pairs.find(({ from }) => placeOf(from) === entry.path)
			const there = pair == null ? null : entryAt.get(placeOf(pair.to))
			if (
				entry.after?.kind === 'absent' &&
				there?.before.kind === 'absent' &&
				there.after?.kind === entry.before.kind
			)
				step.moves.push({ from: entry.path, to: there.path })
		}

		// What a program changed that nothing said it would. New files may be the user's own, so they're left alone.
		const isHiding = touched != null && touched.programs.size > 0
		if (isHiding)
			for (const [folder, listing] of listings)
				for (const [name, was] of listing) {
					const path = join(folder, name)
					const now = later.get(folder)?.get(name)
					const isChanged =
						now == null || (was.isFile && (now.size !== was.size || now.mtimeMs !== was.mtimeMs))
					if (isChanged && !entryAt.has(path) && !set.uncovered.includes(path) && set.uncovered.length < 50)
						set.uncovered.push(path)
				}

		const isMoved = new Set(step.moves.flatMap(({ from, to }) => [from, to]))
		const isLeftAlone = (entry: Entry) =>
			!isMoved.has(entry.path) && entry.why !== 'link' && isSame(entry.before, entry.after!)
		for (const entry of step.entries)
			if (entry.copy != null && isLeftAlone(entry))
				await rm(this.copyPath({ set, entry })!, { recursive: true, force: true }).catch(() => {})
		step.entries = step.entries.filter((entry) => !isLeftAlone(entry))
		if (step.entries.length === 0) set.steps = set.steps.filter((other) => other !== step)

		// A folder made earlier in this request, which this step put something in, or took something from.
		const worked = [...(touched?.paths ?? []), ...(touched?.watched ?? [])].map(placeOf)
		for (const other of set.steps)
			for (const entry of other.entries)
				if (
					entry.after?.kind === 'folder' &&
					entry.after.contents != null &&
					worked.some((path) => isInside({ path, folder: entry.path }))
				)
					entry.after = stateOf({ path: entry.path, hasContents: true })
	}
}

/** Whether what's in a folder counts, and not only that it's there. */
const isWatchedWhole = ({ before }: Entry) =>
	before.kind === 'absent' || (before.kind === 'folder' && before.contents != null)

const isThere = (path: string) => dirname(path) === path || stateOf({ path }).kind !== 'absent'
const folderState = (id: string): State => ({ kind: 'folder', id, mtimeMs: 0, mode: 0o755, contents: null })

export const bytesOf = (set: ChangeSet) =>
	set.steps.reduce((sum, step) => sum + step.entries.reduce((sum, { bytes }) => sum + bytes, 0), 0)

/**
 * Whether an earlier step of the same request can already put the path back, and nothing but that request changed it
 * since. A path something was moved to doesn't count: undoing that move takes what's there now along.
 */
function isHeldEarlier({ set, step, entry }: { set: ChangeSet; step: Step; entry: Entry }): boolean {
	const earlier = set.steps.filter((other) => other !== step)
	for (const other of earlier.reverse()) {
		const touches = (path: string) =>
			isInside({ path: entry.path, folder: path }) || isInside({ path, folder: entry.path })
		if (other.moves.some(({ from, to }) => touches(from) || touches(to))) return false
		const held = other.entries.find(({ path }) => path === entry.path)
		if (held == null) continue
		const canPutBack = held.copy != null || held.isEarlier || held.before.kind === 'absent'
		return canPutBack && held.after != null && isSame(held.after, entry.before)
	}
	return false
}
