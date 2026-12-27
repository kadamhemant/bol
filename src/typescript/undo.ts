// Puts back what a change set (changes.ts) changed: first says what that would do, then does it, then looks at the
// files again and reports only what is really back.
//
// Nothing is ever deleted: files Bol made go to the Trash, and so does anything that has to make way without a copy
// of it. A file that changed since Bol touched it is kept unless the user agreed to replace it. The undo is recorded
// as a change set of its own, so it can be undone the same way.

import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, utimesSync } from 'node:fs'
import { basename, dirname, extname, join, sep } from 'node:path'
import {
	copyWhole,
	HOME,
	idOf,
	isSame,
	placeOf,
	stateOf,
	WHY,
	type ChangeLog,
	type ChangeSet,
	type Entry,
	type State,
	type Step,
} from './changes'
import { log } from './protocol'

/** Copying what's there now, before an undo changes it, may take longer than before a command: the user asked for this. */
const COPY_MS = 30_000

export type Item = {
	/** Puts the old contents back, moves it back where it was, or takes away what Bol made. */
	kind: 'restore' | 'moveBack' | 'remove'
	/** Where it was, or for something Bol made, where it is now. */
	path: string
	/** Where a moved file is now. */
	at: string | null
	/** Something else changed it since, or is in its place. */
	isChanged: boolean
	/** Why it can't be put back. */
	why: string | null
}
type Planned = Item & { before: State; now: State; copy: string | null }
export type Plan = { set: ChangeSet; items: Item[] }

type Move = { from: string; to: string }

/** The path and the folders it's in, from the inside out. */
function* upwards(path: string) {
	for (let at = path; ; at = dirname(at)) {
		yield at
		if (dirname(at) === at) return
	}
}
const isInside = ({ path, folder }: Record<'path' | 'folder', string>) =>
	path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep)
const depthOf = (path: string) => path.split(sep).length
const turned = (moves: Move[]): Move[] => moves.map(({ from, to }) => ({ from: to, to: from }))

/** Where a path is after these moves, itself or along with a folder it's in. */
function through({ path, moves }: { path: string; moves: Move[] }): string {
	if (moves.length === 0) return path
	const places = new Map(moves.map(({ from, to }) => [from, to]))
	for (const folder of upwards(path)) {
		const to = places.get(folder)
		if (to != null) return to + path.slice(folder.length)
	}
	return path
}

/** An entry for something that came along with a moved folder, whose old place has an entry too. */
function hasTwin({ step, entry }: { step: Step; entry: Entry }): boolean {
	const twin = through({ path: entry.path, moves: turned(step.moves) })
	return twin !== entry.path && step.entries.some(({ path, before }) => path === twin && before.kind !== 'absent')
}
const isMade = ({ step, entry }: { step: Step; entry: Entry }) =>
	entry.before.kind === 'absent' &&
	entry.after?.kind !== 'absent' &&
	!step.moves.some(({ to }) => to === entry.path) &&
	!hasTwin({ step, entry })

/** How the change set left everything. */
function expectedOf(set: ChangeSet): Map<string, State> {
	let expected = new Map<string, State>()
	for (const { entries, moves } of set.steps) {
		const gone = new Set(entries.filter(({ after }) => after?.kind === 'absent').map(({ path }) => path))
		const next = new Map<string, State>()
		for (const [path, state] of expected) {
			const place = through({ path, moves })
			if (place === path && [...upwards(path)].some((folder) => gone.has(folder))) continue
			next.set(place, state)
		}
		for (const { path, after } of entries) next.set(path, after ?? { kind: 'absent' })
		expected = next
	}
	return expected
}

const nowAt = ({ path, like }: { path: string; like: State | undefined }) =>
	stateOf({ path, hasContents: like?.kind === 'folder' && like.contents != null })

/** What is there now and isn't how Bol left it. */
function changedSince(expected: Map<string, State>): Set<string> {
	const changed = new Set<string>()
	for (const [path, state] of expected) {
		const now = nowAt({ path, like: state })
		if (now.kind !== 'absent' && !isSame(now, state)) changed.add(path)
	}
	return changed
}

/** Whether it's as it was. Another file can look the same from outside, so one that isn't the same file is read. */
function isBack({
	path,
	now,
	before,
	copy,
}: {
	path: string
	now: State
	before: State
	copy: string | null
}): boolean {
	if (!isSame(now, before)) return false
	if (now.kind !== 'file' || idOf(now) === idOf(before) || copy == null) return true
	return Bun.spawnSync(['/usr/bin/cmp', '-s', path, copy]).success
}

const canRebuild = ({ entry, now }: { entry: Entry; now: State }) =>
	entry.why !== 'link' &&
	(entry.copy != null || entry.before.kind === 'link' || (entry.before.kind === 'folder' && now.kind === 'folder'))

function itemsOf({ changes, set, changed }: { changes: ChangeLog; set: ChangeSet; changed: Set<string> }): Planned[] {
	const expected = expectedOf(set)
	const made = new Map<string, Planned>()
	const there = new Map<string, Planned>()
	const seen = new Set<string>()
	const later = (path: string, start: number) =>
		set.steps.slice(start).reduce((path, { moves }) => through({ path, moves }), path)
	for (const [i, step] of set.steps.entries())
		for (const entry of step.entries) {
			if (step.moves.some(({ to }) => to === entry.path) && entry.before.kind === 'absent') continue
			const origin = set.steps
				.slice(0, i)
				.reduceRight((path, { moves }) => through({ path, moves: turned(moves) }), entry.path)
			const { before, why } = entry
			if (before.kind === 'absent') {
				if (!isMade({ step, entry })) continue
				const at = later(entry.path, i + 1)
				const now = stateOf({ path: at })
				seen.add(`+${origin}`)
				if (now.kind === 'absent' || made.has(at)) continue
				made.set(at, {
					kind: 'remove',
					path: at,
					at: null,
					isChanged: changed.has(at),
					why: null,
					before,
					now,
					copy: null,
				})
				continue
			}
			if (entry.isEarlier || seen.has(origin) || seen.has(`+${origin}`)) continue
			seen.add(origin)
			const at = later(entry.path, i)
			const here = nowAt({ path: origin, like: before })
			const now = at === origin ? here : stateOf({ path: at })
			// Another file may look the same from outside; the real one is elsewhere then.
			const isElsewhere = at !== origin && idOf(now) === idOf(before)
			const copy = changes.copyPath({ set, entry })
			const isThere = here.kind !== 'absent' && !isElsewhere
			if (why !== 'link' && isThere && isBack({ path: origin, now: here, before, copy })) continue
			const left = expected.get(at)
			const isMoved = at !== origin && now.kind !== 'absent' && left != null && isSame(left, before)
			there.set(origin, {
				kind: isMoved ? 'moveBack' : 'restore',
				path: origin,
				at: at === origin || now.kind === 'absent' ? null : at,
				isChanged: changed.has(origin) || (!isMoved && changed.has(at)),
				why: isMoved || canRebuild({ entry, now: here }) ? null : WHY[why ?? 'failed'],
				before,
				now,
				copy,
			})
		}
	const goesAlong = (path: string) =>
		[...upwards(path)].slice(1).some((folder) => made.get(folder)?.isChanged === false)
	return [
		...there.values(),
		// What's in a folder that goes, goes with it (one that changed may stay); what's written over by the old contents isn't news.
		...[...made.values()].filter(({ path }) => !goesAlong(path) && there.get(path)?.kind !== 'restore'),
	]
}

/** What undoing it would do, as things are now. */
export function planUndo({ changes, set }: { changes: ChangeLog; set: ChangeSet }): Plan {
	const items = itemsOf({ changes, set, changed: changedSince(expectedOf(set)) })
	return { set, items: items.map(plain) }
}

const plain = ({ kind, path, at, isChanged, why }: Planned): Item => ({ kind, path, at, isChanged, why })

// MARK: Doing it

/** A free name in the Trash, named as Finder does when there's one already. */
function trashName({ path, trash }: { path: string; trash: string }): string {
	const extension = extname(path)
	const name = basename(path, extension)
	let place = join(trash, basename(path))
	for (let i = 2; stateOf({ path: place }).kind !== 'absent'; i++) place = join(trash, `${name} ${i}${extension}`)
	return place
}

class Undoing {
	/** Things changed since that the user didn't agree to replace. */
	private kept: Set<string>
	/** What moved during the step being undone. */
	private done: Move[] = []
	/** Everything that moved so far, in order. */
	private trail: Move[] = []
	private asides: string[] = []

	constructor(private args: { changes: ChangeLog; set: ChangeSet; undo: ChangeSet; step: Step; kept: Set<string> }) {
		this.kept = args.kept
	}

	async run() {
		for (const step of [...this.args.set.steps].reverse()) await this.takeBack({ step })
		// Putting things into a folder changed its date again.
		for (const step of this.args.set.steps)
			for (const { path, before, copy } of step.entries)
				if (
					before.kind === 'folder' &&
					copy != null &&
					stateOf({ path }).kind === 'folder' &&
					placeOf(path) === path
				)
					this.attempt(() => utimesSync(path, new Date(), before.mtimeMs / 1000))
	}

	/** One thing that can't be done doesn't stop the rest; what isn't back is found by looking afterwards. */
	private attempt(work: () => void): boolean {
		try {
			work()
			return true
		} catch (e) {
			log({ msg: `undo: ${(e as { code?: string }).code ?? (e as Error).name}` })
			return false
		}
	}

	private async takeBack({ step }: { step: Step }) {
		this.done = []
		const made = step.entries
			.filter((entry) => isMade({ step, entry }))
			.map(({ path }) => path)
			.sort((a, b) => depthOf(a) - depthOf(b))
		const holdsMoved = (path: string) => step.moves.some(({ to }) => isInside({ path: to, folder: path }))
		for (const path of made) if (!holdsMoved(path)) this.trashMade({ path })
		const moves = new Map(step.moves.map(({ from, to }) => [from, to]))
		const old = step.entries
			.filter(({ before, isEarlier }) => before.kind !== 'absent' && !isEarlier)
			.concat(step.entries.filter(({ path, isEarlier }) => isEarlier && moves.has(path)))
			.sort((a, b) => depthOf(a.path) - depthOf(b.path))
		const waiting = new Set(moves.values())
		for (const entry of old) {
			const source = moves.get(entry.path)
			if (source != null) this.moveBack({ entry, source, waiting })
			await this.rebuild({ entry, waiting })
		}
		// Its old place is taken by something the user keeps.
		for (const aside of this.asides.splice(0)) if (stateOf({ path: aside }).kind !== 'absent') this.trash(aside)
		for (const path of made) if (holdsMoved(path)) this.trashMade({ path })
	}

	private isAsLeft(path: string) {
		return placeOf(path) === path
	}

	private trashMade({ path }: { path: string }) {
		const at = through({ path, moves: this.done })
		const isGone =
			isInside({ path: at, folder: this.args.changes.trash }) || stateOf({ path: at }).kind === 'absent'
		if (!isGone && !this.kept.has(at)) this.trash(at)
	}

	private trash(path: string): boolean {
		if (!this.isAsLeft(path)) return false
		const place = trashName({ path, trash: this.args.changes.trash })
		if (!this.attempt(() => renameSync(path, place))) {
			// On another disk, which has a Trash of its own.
			const isTrashed =
				existsSync('/usr/bin/trash') &&
				Bun.spawnSync(['/usr/bin/trash', path], { stdout: 'ignore', stderr: 'ignore' }).success
			return isTrashed && stateOf({ path }).kind === 'absent'
		}
		// So that undoing this undo finds it.
		this.args.step.entries.push(newEntry(place))
		this.follow({ from: path, to: place })
		return true
	}

	private move({ from, to }: Move): boolean {
		if (!this.isAsLeft(from) || !this.isAsLeft(to)) return false
		if (!this.attempt(() => renameSync(from, to))) return false
		this.follow({ from, to })
		return true
	}

	private follow(move: Move) {
		const { from, to } = move
		const on = (path: string) => through({ path, moves: [move] })
		this.done = [...this.done.map((earlier) => ({ from: earlier.from, to: on(earlier.to) })), { from, to }]
		this.kept = new Set([...this.kept].map(on))
		this.trail.push(move)
	}

	/** Out of the way for a moment. The name says what happened, should this be the last thing Bol does. */
	private setAside(path: string): boolean {
		const aside = join(dirname(path), `${basename(path)} (being put back by Bol)`)
		if (stateOf({ path: aside }).kind !== 'absent' || !this.move({ from: path, to: aside })) return false
		this.asides.push(aside)
		return true
	}

	/** A file this undo has a copy of can be written over; anything else goes to the Trash. */
	private makeWay({ path, isForFolder }: { path: string; isForFolder: boolean }): boolean {
		const { kind } = stateOf({ path })
		if (kind === 'absent') return true
		const was = this.trail.reduceRight((path, move) => through({ path, moves: turned([move]) }), path)
		const isCopied = this.args.step.entries.some((entry) => entry.path === was && entry.copy != null)
		return (kind === 'file' && isCopied && !isForFolder) || this.trash(path)
	}

	private makeFolderFor(path: string) {
		if (stateOf({ path: dirname(path) }).kind === 'absent')
			this.attempt(() => mkdirSync(dirname(path), { recursive: true }))
	}

	private moveBack({ entry, source, waiting }: { entry: Entry; source: string; waiting: Set<string> }) {
		waiting.delete(source)
		const { path, before } = entry
		const from = through({ path: source, moves: this.done })
		const now = stateOf({ path: from })
		if (now.kind === 'absent' || from === path) return
		const inTheWay = stateOf({ path })
		if (inTheWay.kind !== 'absent') {
			if (waiting.has(path)) {
				if (!this.setAside(path)) return // two files that swapped names
			} else if (inTheWay.kind === 'file' && now.kind === 'file' && isSame(inTheWay, before)) {
				// The same file, from the copy of the folder it was in: the real one takes its place.
			} else if (this.kept.has(path) || !this.makeWay({ path, isForFolder: now.kind === 'folder' })) return
		}
		this.makeFolderFor(path)
		this.move({ from, to: path })
	}

	/** Puts the old contents back from the copy. */
	private async rebuild({ entry, waiting }: { entry: Entry; waiting: Set<string> }) {
		const { path, before } = entry
		const now = nowAt({ path, like: before })
		const copy = this.args.changes.copyPath({ set: this.args.set, entry })
		if (isBack({ path, now, before, copy }) || this.kept.has(path) || !this.isAsLeft(path)) return
		if (before.kind === 'folder' && now.kind === 'folder' && entry.copy == null) {
			this.attempt(() => chmodSync(path, before.mode))
			return
		}
		if (copy == null && before.kind !== 'link') return
		this.makeFolderFor(path)
		const draft = join(dirname(path), `.${crypto.randomUUID()}.bol`)
		try {
			if (before.kind === 'link') symlinkSync(before.target, draft)
			else await copyWhole({ from: copy!, to: draft, isFolder: before.kind === 'folder', timeoutMs: COPY_MS })
		} catch (e) {
			log({ msg: `undo: ${(e as { code?: string }).code ?? (e as Error).name}` })
			this.attempt(() => rmSync(draft, { recursive: true, force: true }))
			return
		}
		// What was moved here over this one goes back to its own place next.
		if (waiting.has(path) && now.kind !== 'absent') this.setAside(path)
		const isReady = this.isAsLeft(path) && this.makeWay({ path, isForFolder: before.kind === 'folder' })
		if (!isReady || !this.attempt(() => renameSync(draft, path)))
			this.attempt(() => rmSync(draft, { recursive: true, force: true }))
	}
}

const newEntry = (path: string): Entry => ({
	path,
	before: { kind: 'absent' },
	after: null,
	copy: null,
	bytes: 0,
	why: null,
	isEarlier: false,
})

/** Every path an undo may touch, under its old and its new name. */
function pathsOf(set: ChangeSet): Set<string> {
	const paths = new Set(set.steps.flatMap(({ entries }) => entries.map(({ path }) => path)))
	const moves = set.steps.flatMap(({ moves }) => moves)
	for (const path of paths) {
		if (paths.size > 10_000) break
		for (const move of moves) {
			paths.add(through({ path, moves: [move] }))
			paths.add(through({ path, moves: turned([move]) }))
		}
	}
	return paths
}

export type Outcome = {
	/** The change set of the undo itself, or null when nothing was done. */
	undo: ChangeSet | null
	back: Item[]
	/** Changed since, and left as they are. */
	kept: Item[]
	/** Not put back, each with why. */
	failed: Item[]
}

/** `replace`: the changed files, by their item's path, that the user agreed to replace. */
export async function undoChanges({
	changes,
	set,
	replace = [],
}: {
	changes: ChangeLog
	set: ChangeSet
	replace?: string[]
}): Promise<Outcome> {
	const changed = changedSince(expectedOf(set))
	const items = itemsOf({ changes, set, changed })
	const kept = new Set(changed)
	for (const item of items)
		if (replace.includes(item.path)) {
			kept.delete(item.path)
			if (item.kind !== 'moveBack' && item.at != null) kept.delete(item.at)
		}
	const isLeft = (item: Item) => item.isChanged && !replace.includes(item.path)
	const isDoable = items.some((item) => item.why == null && !isLeft(item))
	if (!isDoable)
		return {
			undo: null,
			back: [],
			kept: items.filter((item) => item.why == null).map(plain),
			failed: items.filter((item) => item.why != null).map(plain),
		}

	// Whatever its owner changes from here on is new.
	set.isClosed = true
	const undo = changes.open({ job: set.job, name: set.name, threadId: set.threadId, undoes: set })
	const step: Step = { entries: [], moves: [] }
	undo.steps.push(step)
	const touched = {
		paths: pathsOf(set),
		removed: new Set<string>(),
		pairs: [],
		watched: new Set<string>(),
		programs: new Set<string>(),
		elsewhere: new Set<'apps' | 'services'>(),
	}
	const linked = new Map<string, string>()
	await changes.look({ set: undo, step, touched, linked, copyMs: COPY_MS })
	changes.save({ set: undo })
	await new Undoing({ changes, set, undo, step, kept }).run()
	await changes.finish({ set: undo, step, touched, listings: new Map(), linked: new Map() })

	const back: Item[] = []
	const left: Item[] = []
	const failed: Item[] = []
	for (const item of items) {
		const now = nowAt({ path: item.path, like: item.before })
		const isDone =
			item.kind === 'remove'
				? idOf(now) !== idOf(item.now)
				: item.kind === 'moveBack'
					? idOf(now) === idOf(item.now) || isSame(now, item.before)
					: item.why == null && isBack({ ...item, now })
		if (isDone) back.push(plain(item))
		else if (item.why == null && isLeft(item)) left.push(plain(item))
		else failed.push(plain({ ...item, why: item.why ?? 'macOS or the disk didn’t allow it' }))
	}
	if (back.length > 0 && left.length === 0) {
		set.undoneBy = undo.id
		// Undoing an undo: what that one put back is changed again.
		const first = changes.all.find(({ id }) => id === set.undoes)
		if (first != null) {
			first.undoneBy = null
			changes.save({ set: first })
		}
	}
	changes.save({ set })
	changes.save({ set: undo })
	await changes.saved()
	changes.onChange({ set: undo })
	await changes.prune()
	log({ msg: `undo: ${back.length} back, ${left.length} kept, ${failed.length} not possible` })
	return { undo, back, kept: left, failed }
}

// MARK: In words

const shortPath = (path: string) => (path.startsWith(HOME + sep) ? `~${path.slice(HOME.length)}` : path)

export function describeItem({ kind, path, at }: Item): string {
	if (kind === 'remove') return `${shortPath(path)} (Bol made it; goes to the Trash)`
	if (kind === 'moveBack') return `${shortPath(path)} (moved back from ${shortPath(at ?? '')})`
	return `${shortPath(path)} (as it was before)`
}

/** What an undo of this doesn't cover, in sentences. */
export function limitsOf({ set }: { set: ChangeSet }): string[] {
	const limits: string[] = []
	const list = (names: string[]) => new Intl.ListFormat('en').format(names)
	if (set.uncovered.length > 0) {
		const names = set.uncovered.slice(0, 5).map(shortPath)
		const more = set.uncovered.length - names.length
		limits.push(
			`${list(more > 0 ? [...names, `${more} more`] : names)} changed while a program ran, and Bol has no copy of how ${set.uncovered.length === 1 ? 'it was' : 'they were'}.`,
		)
	}
	if (set.programs.length > 0)
		limits.push(`It ran ${list(set.programs)}, which may have changed other files that Bol can’t name.`)
	if (set.elsewhere.includes('apps')) limits.push('What it did inside apps or on web pages can’t be undone here.')
	if (set.elsewhere.includes('services'))
		limits.push('What it sent or changed in connected services can’t be undone here.')
	return limits
}
