// Routines: things Bol does by itself, on days of the week, once, or when a file lands in a folder. This decides
// when each runs, within limits that protect the user's Claude plan, and remembers how it went; session.ts runs one
// as a task. What a run may do with nobody watching is up to guard.ts.
//
// The clock, the folders and the runs come from outside (`Deps`), so tests don't wait for them. Times are wall-clock
// times on this Mac: after a sleep, `tick` works out what became due meanwhile.

import { z } from 'zod'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** A run this late still happens; later, it would be a surprise. */
export const LATE_MS = 2 * HOUR
/** Between two runs of one routine. */
export const SPACING_MS = 15 * MINUTE
export const RUNS_A_DAY = 24
const MAX_FAILURES = 3
/** A file that hasn't changed for this long has finished arriving. */
export const SETTLE_MS = 15_000
/** An empty one may be a download's placeholder. */
const EMPTY_SETTLE_MS = 2 * MINUTE
/** Files that keep arriving don't hold up the ones that are ready for longer than this. */
const GROUP_MS = 5 * MINUTE
const MAX_FILES = 50
export const MAX_ROUTINES = 50

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type Day = (typeof DAYS)[number]

const TriggerSchema = z.discriminatedUnion('kind', [
	/** `time` is "HH:MM". */
	z.object({ kind: z.literal('weekly'), days: z.array(z.enum(DAYS)).min(1), time: z.string() }),
	/** `date` is "YYYY-MM-DD". */
	z.object({ kind: z.literal('once'), date: z.string(), time: z.string() }),
	/** Without `types`, any file. */
	z.object({ kind: z.literal('folder'), folder: z.string(), types: z.array(z.string()) }),
])
export type Trigger = z.infer<typeof TriggerSchema>

const RoutineSchema = z.object({
	id: z.string(),
	name: z.string(),
	instructions: z.string(),
	trigger: TriggerSchema,
	isEnabled: z.boolean(),
	/** Only tells the user when something matters. */
	isQuiet: z.boolean(),
	/** Everything due up to here has been dealt with. */
	checkedAt: z.number(),
	/** When it became due, until it starts. */
	dueAt: z.number().nullable(),
	/** When it started, over the last day. */
	starts: z.array(z.number()),
	failures: z.number(),
	/** Why Bol paused it by itself. */
	pausedBecause: z.string().nullable(),
	last: z
		.object({
			at: z.number(),
			/** `waiting` for the user's yes; `unanswered` when that never came; `missed` when it never started. */
			status: z.enum(['running', 'waiting', 'done', 'failed', 'stopped', 'missed', 'unanswered']),
			text: z.string(),
			job: z.string().nullable(),
		})
		.nullable(),
	/** The files already in its folder, by name, with what identifies each: a new one is any other. */
	known: z.record(z.string(), z.number()),
})
export type Routine = z.infer<typeof RoutineSchema>

export const SavedRoutines = z.object({
	routines: z.array(RoutineSchema),
	/** Paused for the plan's sake; kept so a restart doesn't announce it again. */
	isPlanPaused: z.boolean(),
})
export type SavedRoutines = z.infer<typeof SavedRoutines>

export type FolderEntry = { name: string; id: number; size: number; modifiedAt: number; isFile: boolean }

export type Deps = {
	now: () => number
	/** What's directly in a folder, or null if it can't be read. */
	list: (args: { folder: string }) => Promise<FolderEntry[] | null>
	/** Starts a run as a task, and returns the task's id. */
	run: (args: { routine: Routine; files: string[]; isByRequest: boolean }) => string
	/** Something the user should hear about. */
	tell: (args: { id: string | null; title: string; text: string }) => void
	/** Something changed that's shown or saved. */
	changed: () => void
}

// MARK: When

/** The wall-clock time on a day. One that daylight saving skips moves on by the hour; one it repeats is the first. */
function timeOn({ year, month, day, time }: { year: number; month: number; day: number; time: string }): Date {
	const [hours, minutes] = time.split(':').map(Number) as [number, number]
	return new Date(year, month, day, hours, minutes)
}

/** Every time it's due after `after`, up to `until`, latest first. Looks back a week, which finds the latest. */
function dueBetween({ trigger, after, until }: { trigger: Trigger; after: number; until: number }): number[] {
	if (trigger.kind === 'folder') return []
	if (trigger.kind === 'once') {
		const at = onceAt(trigger)
		return at > after && at <= until ? [at] : []
	}
	const from = new Date(until)
	return [0, 1, 2, 3, 4, 5, 6, 7].flatMap((back) => {
		const date = new Date(from.getFullYear(), from.getMonth(), from.getDate() - back, 12)
		if (!trigger.days.includes(DAYS[date.getDay()]!)) return []
		const at = timeOn({
			year: date.getFullYear(),
			month: date.getMonth(),
			day: date.getDate(),
			time: trigger.time,
		}).getTime()
		return at > after && at <= until ? [at] : []
	})
}

function onceAt({ date, time }: { date: string; time: string }): number {
	const [year, month, day] = date.split('-').map(Number) as [number, number, number]
	return timeOn({ year, month: month - 1, day, time }).getTime()
}

/** The next time it's due, or null when nothing more is scheduled (or a file has to come first). */
export function nextDue({ trigger, after }: { trigger: Trigger; after: number }): number | null {
	if (trigger.kind === 'folder') return null
	if (trigger.kind === 'once') {
		const at = onceAt(trigger)
		return at > after ? at : null
	}
	const from = new Date(after)
	for (let ahead = 0; ahead <= 8; ahead++) {
		const date = new Date(from.getFullYear(), from.getMonth(), from.getDate() + ahead, 12)
		if (!trigger.days.includes(DAYS[date.getDay()]!)) continue
		const at = timeOn({
			year: date.getFullYear(),
			month: date.getMonth(),
			day: date.getDate(),
			time: trigger.time,
		}).getTime()
		if (at > after) return at
	}
	return null
}

export function clockTime({ at }: { at: number }): string {
	return new Date(at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\u202f/g, ' ')
}

/** "Mon, Dec 28 at 8:00 AM". */
export function dayAndTime({ at }: { at: number }): string {
	const day = new Date(at).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })
	return `${day} at ${clockTime({ at })}`
}

const DAY_NAMES: Record<Day, string> = {
	mon: 'Monday',
	tue: 'Tuesday',
	wed: 'Wednesday',
	thu: 'Thursday',
	fri: 'Friday',
	sat: 'Saturday',
	sun: 'Sunday',
}

/** "Weekdays at 8:00 AM", for the user. */
export function describeTrigger({ trigger }: { trigger: Trigger }): string {
	if (trigger.kind === 'once') return `Once, ${dayAndTime({ at: onceAt(trigger) })}`
	if (trigger.kind === 'folder') {
		const types = trigger.types.map((type) => type.toUpperCase()).join(' or ')
		const folder = trigger.folder.split('/').findLast((part) => part !== '') ?? trigger.folder
		return `When a new ${types === '' ? '' : types + ' '}file lands in ${folder}`
	}
	const days = Object.keys(DAY_NAMES).filter((day) => trigger.days.includes(day as Day)) as Day[]
	const time = clockTime({ at: timeOn({ year: 2026, month: 0, day: 15, time: trigger.time }).getTime() })
	const set = days.join()
	const when =
		days.length === 7
			? 'Every day'
			: set === 'mon,tue,wed,thu,fri'
				? 'Weekdays'
				: set === 'sat,sun'
					? 'Weekends'
					: `Every ${days
							.map((day) => DAY_NAMES[day])
							.join(', ')
							.replace(/, ([^,]+)$/, ' and $1')}`
	return `${when} at ${time}`
}

/** What's wrong with a trigger, in words for the model, or null. */
export function problemWith({ trigger, now }: { trigger: Trigger; now: number }): string | null {
	if (trigger.kind === 'folder')
		return trigger.folder.startsWith('/') ? null : 'The folder has to be a full path, starting with / or ~.'
	const time = /^(\d\d):(\d\d)$/.exec(trigger.time)
	if (time == null || Number(time[1]) > 23 || Number(time[2]) > 59)
		return 'The time has to look like "08:00" (24-hour).'
	if (trigger.kind === 'weekly') return null
	const date = /^(\d{4})-(\d\d)-(\d\d)$/.exec(trigger.date)
	const at = date == null ? NaN : onceAt(trigger)
	if (date == null || Number.isNaN(at) || new Date(at).getMonth() + 1 !== Number(date[2]))
		return 'The date has to be a real one that looks like "2026-12-31".'
	return at > now ? null : `That time has passed: it's ${dayAndTime({ at: now })} now.`
}

// MARK: Files

/** Still being downloaded or written, by its name. */
const isPartial = ({ name }: { name: string }) =>
	name.startsWith('.') ||
	name.startsWith('~$') ||
	/\.(?:download|crdownload|part|partial|opdownload|tmp|icloud)$/i.test(name)

/** What a folder routine is watching, forgotten when Bol stops: files still waiting are new again after a restart. */
type Watch = {
	arriving: Map<string, { entry: FolderEntry; since: number }>
	/** The folder before the run's calls that are under way, to tell what they add from what arrives by itself. */
	before: Map<number, string> | null
	calls: Set<string>
	isUnreadable: boolean
}

// MARK: The routines

type Blocked = 'running' | 'waiting' | 'plan' | 'spacing' | 'daily'

export type Draft = Pick<Routine, 'name' | 'instructions' | 'trigger' | 'isQuiet'>

export class Routines {
	private all: Routine[]
	private watches = new Map<string, Watch>()
	/** Why a routine that's due hasn't started yet. */
	private blocked = new Map<string, Blocked>()
	/** Told that its day's runs are used up, until they aren't. */
	private toldDaily = new Set<string>()
	private deps: Deps
	private ticking: Promise<void> | null = null
	isPlanPaused: boolean

	constructor({ deps, saved }: { deps: Deps; saved: SavedRoutines }) {
		this.deps = deps
		this.all = saved.routines
		this.isPlanPaused = saved.isPlanPaused
	}

	get list(): readonly Routine[] {
		return this.all
	}
	get saved(): SavedRoutines {
		return { routines: this.all, isPlanPaused: this.isPlanPaused }
	}
	find({ id }: { id: string }): Routine | null {
		return this.all.find((routine) => routine.id === id) ?? null
	}
	named({ name }: { name: string }): Routine | null {
		const key = name.trim().toLowerCase()
		return this.all.find((routine) => routine.name.toLowerCase() === key) ?? null
	}
	private runOf({ job }: { job: string }): Routine | null {
		return this.all.find((routine) => routine.last?.job === job) ?? null
	}

	/** When it runs next, as far as anyone can tell. */
	nextAt({ routine }: { routine: Routine }): number | null {
		if (!routine.isEnabled) return null
		return routine.dueAt ?? nextDue({ trigger: routine.trigger, after: this.deps.now() })
	}

	// MARK: Changes the user asks for

	async create({ draft }: { draft: Draft }): Promise<Routine | string> {
		if (this.named({ name: draft.name }) != null) return `There's already a routine named "${draft.name}".`
		if (this.all.length >= MAX_ROUTINES)
			return `There can't be more than ${MAX_ROUTINES} routines. Delete one first.`
		const problem = problemWith({ trigger: draft.trigger, now: this.deps.now() })
		if (problem != null) return problem
		const routine: Routine = {
			...draft,
			name: draft.name.trim(),
			id: 'r' + crypto.randomUUID().slice(0, 8),
			isEnabled: true,
			checkedAt: this.deps.now(),
			dueAt: null,
			starts: [],
			failures: 0,
			pausedBecause: null,
			last: null,
			known: {},
		}
		if (!(await this.startWatching({ routine })))
			return "That folder doesn't exist, or macOS won't let Bol read it."
		this.all.push(routine)
		this.deps.changed()
		return routine
	}

	async change({ id, changes }: { id: string; changes: Partial<Draft> }): Promise<Routine | string> {
		const routine = this.find({ id })
		if (routine == null) return 'That routine is gone.'
		const other = changes.name == null ? null : this.named({ name: changes.name })
		if (other != null && other !== routine) return `There's already a routine named "${changes.name}".`
		if (changes.trigger != null) {
			const problem = problemWith({ trigger: changes.trigger, now: this.deps.now() })
			if (problem != null) return problem
			const isWatched = await this.startWatching({
				routine: { ...routine, trigger: changes.trigger },
				into: routine,
			})
			if (!isWatched) return "That folder doesn't exist, or macOS won't let Bol read it."
			routine.trigger = changes.trigger
			routine.checkedAt = this.deps.now()
			routine.dueAt = null
		}
		if (changes.name != null) routine.name = changes.name.trim()
		if (changes.instructions != null) routine.instructions = changes.instructions
		if (changes.isQuiet != null) routine.isQuiet = changes.isQuiet
		this.deps.changed()
		return routine
	}

	/** Turned on again, it carries on from now: nothing it missed meanwhile is made up for. */
	async setEnabled({ id, isEnabled }: { id: string; isEnabled: boolean }): Promise<string | null> {
		const routine = this.find({ id })
		if (routine == null) return 'That routine is gone.'
		if (isEnabled && !routine.isEnabled) {
			const problem = problemWith({ trigger: routine.trigger, now: this.deps.now() })
			if (problem != null) return problem
			if (!(await this.startWatching({ routine })))
				return "Its folder doesn't exist, or macOS won't let Bol read it."
			routine.failures = 0
			routine.pausedBecause = null
			routine.checkedAt = this.deps.now()
		}
		routine.isEnabled = isEnabled
		routine.dueAt = null
		this.deps.changed()
		return null
	}

	remove({ id }: { id: string }) {
		this.all = this.all.filter((routine) => routine.id !== id)
		this.watches.delete(id)
		this.blocked.delete(id)
		this.deps.changed()
	}

	/** Runs it now, whenever it's due next. Returns why it can't, or null once it's going. */
	async runNow({ id }: { id: string }): Promise<string | null> {
		const routine = this.find({ id })
		if (routine == null) return 'That routine is gone.'
		const blocked = this.blockedBy({ routine })
		if (blocked != null) return this.explain({ routine, blocked })
		const files = routine.trigger.kind === 'folder' ? await this.settled({ routine }) : []
		if (this.blockedBy({ routine }) != null) return 'It has just started.'
		this.start({ routine, files, isByRequest: true })
		return null
	}

	private explain({ routine, blocked }: { routine: Routine; blocked: Blocked }): string {
		const last = routine.starts.at(-1) ?? 0
		switch (blocked) {
			case 'running':
				return "It's running right now."
			case 'waiting':
				return 'Its last run is still waiting for an answer on its card.'
			case 'plan':
				return 'Routines are paused because the Claude plan is nearly used up. The limit is in Settings, under Routines.'
			case 'spacing':
				return `It ran at ${clockTime({ at: last })}, and runs have to be 15 minutes apart: it can run again at ${clockTime({ at: last + SPACING_MS })}.`
			case 'daily':
				return `It has already run ${RUNS_A_DAY} times in the last day, which is the most a routine can.`
		}
	}

	// MARK: Time passing

	/** What the plan is used up to. Null when that isn't known, which doesn't stop anything. */
	planUsed({ percent, limit }: { percent: number | null; limit: number }) {
		const isOver = percent != null && percent >= limit
		if (isOver === this.isPlanPaused) return
		this.isPlanPaused = isOver
		if (isOver && this.all.some((routine) => routine.isEnabled))
			this.deps.tell({
				id: null,
				title: 'Routines paused',
				text: `Your Claude plan is ${Math.floor(percent!)}% used, so routines are paused until it's back under ${limit}%.`,
			})
		this.deps.changed()
	}

	/** Looks at the clock and the folders, and starts what's due. Call it often: every ten seconds or so. */
	tick(): Promise<void> {
		// A slow folder must not have two of these going over the same files.
		this.ticking ??= this.look().finally(() => (this.ticking = null))
		return this.ticking
	}

	private async look() {
		const missed: { routine: Routine; at: number; blocked: Blocked | undefined }[] = []
		let hasChanged = false
		for (const routine of [...this.all]) {
			if (!routine.isEnabled) continue
			let files: string[] = []
			if (routine.trigger.kind === 'folder') {
				files = await this.settled({ routine })
				if (this.find({ id: routine.id }) == null || !routine.isEnabled) continue // changed while looking
				if (files.length === 0) continue
			} else {
				const now = this.deps.now()
				// The clock was wrong, and far ahead: without this nothing would be due until it caught up.
				if (routine.checkedAt > now + HOUR) routine.checkedAt = now
				const due = dueBetween({ trigger: routine.trigger, after: routine.checkedAt, until: now })[0]
				routine.checkedAt = Math.max(routine.checkedAt, now)
				if (due != null) {
					if (routine.dueAt != null)
						missed.push({ routine, at: routine.dueAt, blocked: this.blocked.get(routine.id) })
					this.blocked.delete(routine.id)
					routine.dueAt = due
					hasChanged = true
				}
				if (routine.dueAt == null) continue
				if (now - routine.dueAt >= LATE_MS) {
					missed.push({ routine, at: routine.dueAt, blocked: this.blocked.get(routine.id) })
					routine.dueAt = null
					if (routine.trigger.kind === 'once') routine.isEnabled = false
					continue
				}
			}
			const blocked = this.blockedBy({ routine })
			if (blocked == null) this.start({ routine, files, isByRequest: false })
			else this.wait({ routine, blocked })
		}
		if (missed.length > 0) this.miss({ missed })
		if (hasChanged || missed.length > 0) this.deps.changed()
	}

	private blockedBy({ routine }: { routine: Routine }): Blocked | null {
		const now = this.deps.now()
		routine.starts = routine.starts.filter((at) => now - at < 24 * HOUR)
		if (routine.starts.length < RUNS_A_DAY) this.toldDaily.delete(routine.id)
		if (routine.last?.status === 'running') return 'running'
		if (routine.last?.status === 'waiting') return 'waiting'
		if (this.isPlanPaused) return 'plan'
		// A clock set back must not hold it up for longer than the spacing.
		if (routine.starts.some((at) => Math.abs(now - at) < SPACING_MS)) return 'spacing'
		return routine.starts.length >= RUNS_A_DAY ? 'daily' : null
	}

	private wait({ routine, blocked }: { routine: Routine; blocked: Blocked }) {
		this.blocked.set(routine.id, blocked)
		if (blocked !== 'daily' || this.toldDaily.has(routine.id)) return
		this.toldDaily.add(routine.id)
		this.deps.tell({
			id: routine.id,
			title: routine.name,
			text: `"${routine.name}" has run ${RUNS_A_DAY} times in a day, which is the most a routine can. It carries on when that's no longer so.`,
		})
	}

	private miss({ missed }: { missed: { routine: Routine; at: number; blocked: Blocked | undefined }[] }) {
		const why = ({ blocked }: { blocked: Blocked | undefined }) => {
			switch (blocked) {
				case 'running':
				case 'spacing':
					return 'its last run was still going'
				case 'waiting':
					return 'its last run is still waiting for your answer'
				case 'plan':
					return 'your Claude plan is nearly used up'
				case 'daily':
					return 'it had run as often as it can in a day'
				case undefined:
					return 'Bol was closed or your Mac was asleep'
			}
		}
		const said = missed.map(({ routine, at, blocked }) => {
			const text = `Skipped, due ${dayAndTime({ at })}: ${why({ blocked })}.`
			// A later run may be going already; its own result comes.
			if (routine.last?.status !== 'running' && routine.last?.status !== 'waiting')
				routine.last = { at, status: 'missed', text, job: null }
			return { routine, line: `"${routine.name}", due ${dayAndTime({ at })}, because ${why({ blocked })}` }
		})
		const only = said.length === 1 ? said[0]! : null
		this.deps.tell({
			id: only?.routine.id ?? null,
			title: only == null ? `${said.length} routines skipped` : `${only.routine.name} skipped`,
			text: `I skipped ${said.map(({ line }) => line).join('; ')}.`,
		})
	}

	private start({ routine, files, isByRequest }: { routine: Routine; files: string[]; isByRequest: boolean }) {
		const now = this.deps.now()
		this.blocked.delete(routine.id)
		const watch = this.watches.get(routine.id)
		for (const path of files) {
			const name = path.split('/').at(-1)!
			const entry = watch?.arriving.get(name)?.entry
			watch?.arriving.delete(name)
			if (entry != null) routine.known[name] = entry.id
		}
		routine.dueAt = null
		routine.starts.push(now)
		if (routine.trigger.kind === 'once' && !isByRequest) routine.isEnabled = false
		const job = this.deps.run({ routine, files, isByRequest })
		routine.last = { at: now, status: 'running', text: '', job }
		this.deps.changed()
	}

	// MARK: How a run goes

	/** Its task was told something and is working (again). */
	jobStarted({ job }: { job: string }) {
		const routine = this.runOf({ job })
		if (routine?.last == null || routine.last.status === 'running') return
		routine.last.status = 'running'
		this.deps.changed()
	}

	jobEnded({ job, status, text }: { job: string; status: 'done' | 'waiting' | 'failed' | 'stopped'; text: string }) {
		const routine = this.runOf({ job })
		if (routine?.last == null) return
		const watch = this.watches.get(routine.id)
		if (watch != null) {
			watch.calls.clear()
			watch.before = null
		}
		// A follow-up to a run that had already ended counts too: it's how the last run stands.
		routine.last = { ...routine.last, status, text: text.slice(0, 500) }
		if (status === 'done') routine.failures = 0
		if (status === 'failed' && ++routine.failures >= MAX_FAILURES && routine.isEnabled) {
			routine.isEnabled = false
			routine.dueAt = null
			routine.pausedBecause = 'It failed three times in a row'
			this.deps.tell({
				id: routine.id,
				title: `${routine.name} paused`,
				text: `I've paused "${routine.name}" because it failed three times in a row.`,
			})
		}
		this.deps.changed()
	}

	/** Its thread was deleted, and a card it was waiting on with it. */
	runForgotten({ job }: { job: string }) {
		if (this.runOf({ job })?.last?.status === 'waiting')
			this.jobEnded({ job, status: 'stopped', text: 'You deleted it.' })
	}

	/** Nobody answered its card in a day: the run is over, and what it asked for didn't happen. */
	cardExpired({ job, title }: { job: string; title: string }) {
		const routine = this.runOf({ job })
		if (routine?.last?.status !== 'waiting') return
		const text = `Nobody answered in a day, so this didn't happen: ${title}`
		routine.last = { ...routine.last, status: 'unanswered', text }
		this.deps.tell({
			id: routine.id,
			title: routine.name,
			text: `"${routine.name}" waited a day for your answer, so this didn't happen: ${title}.`,
		})
		this.deps.changed()
	}

	/** After a restart: a run that isn't being carried on with has ended, however it was left. */
	settleRuns({ isLive }: { isLive: (args: { job: string }) => 'running' | 'waiting' | null }) {
		for (const { last } of this.all) {
			if (last == null || (last.status !== 'running' && last.status !== 'waiting')) continue
			const live = last.job == null ? null : isLive({ job: last.job })
			if (live != null) last.status = live
			else {
				last.text = last.status === 'waiting' ? 'Its card is no longer waiting.' : 'Cut off when Bol stopped.'
				last.status = last.status === 'waiting' ? 'unanswered' : 'stopped'
			}
		}
	}

	// MARK: Folders

	/** Takes what's in the folder now as already seen. False if it can't be read. */
	private async startWatching({ routine, into = routine }: { routine: Routine; into?: Routine }): Promise<boolean> {
		this.watches.delete(into.id)
		if (routine.trigger.kind !== 'folder') {
			into.known = {}
			return true
		}
		const entries = await this.deps.list({ folder: routine.trigger.folder })
		if (entries == null) return false
		into.known = Object.fromEntries(
			entries.filter((entry) => entry.isFile && !isPartial(entry)).map(({ name, id }) => [name, id]),
		)
		return true
	}

	private watchOf({ routine }: { routine: Routine }): Watch {
		const watch = this.watches.get(routine.id) ?? {
			arriving: new Map(),
			before: null,
			calls: new Set(),
			isUnreadable: false,
		}
		this.watches.set(routine.id, watch)
		return watch
	}

	/** The new files in its folder that are ready, once nothing else is still arriving with them. */
	private async settled({ routine }: { routine: Routine }): Promise<string[]> {
		if (routine.trigger.kind !== 'folder') return []
		const { folder, types } = routine.trigger
		const watch = this.watchOf({ routine })
		const entries = await this.deps.list({ folder })
		if (entries == null) {
			if (!watch.isUnreadable)
				this.deps.tell({
					id: routine.id,
					title: routine.name,
					text: `"${routine.name}" can't read its folder any more, so it's waiting until it can.`,
				})
			watch.isUnreadable = true
			return []
		}
		watch.isUnreadable = false
		this.sort({ routine, watch, entries })
		const now = this.deps.now()
		const names = new Set(entries.map(({ name }) => name))
		const waiting = [...watch.arriving.values()].filter(
			({ entry }) => types.length === 0 || types.some((type) => entry.name.toLowerCase().endsWith(`.${type}`)),
		)
		const isReady = ({ entry, since }: { entry: FolderEntry; since: number }) =>
			now - since >= (entry.size === 0 ? EMPTY_SETTLE_MS : SETTLE_MS) && !names.has(`${entry.name}.part`)
		const ready = waiting.filter(isReady)
		if (ready.length === 0) return []
		const isGroupComplete = ready.length === waiting.length
		if (!isGroupComplete && !ready.some(({ since }) => now - since >= GROUP_MS)) return []
		return ready.slice(0, MAX_FILES).map(({ entry }) => `${folder.replace(/\/$/, '')}/${entry.name}`)
	}

	/** Notes what's new, still changing, renamed or gone. */
	private sort({ routine, watch, entries }: { routine: Routine; watch: Watch; entries: FolderEntry[] }) {
		const now = this.deps.now()
		const names = new Set(entries.map(({ name }) => name))
		const seen = new Set(Object.values(routine.known))
		let hasChanged = false
		for (const entry of entries) {
			const { name, id, size, modifiedAt, isFile } = entry
			if (!isFile || isPartial(entry)) continue
			// Known by name (perhaps saved again, which replaces it), or a known file under a new name.
			if (Object.hasOwn(routine.known, name) || seen.has(id)) {
				if (routine.known[name] !== id) hasChanged = true
				routine.known[name] = id
				continue
			}
			const before = watch.arriving.get(name)?.entry
			if (before?.size !== size || before.modifiedAt !== modifiedAt || before.id !== id)
				watch.arriving.set(name, { entry, since: now })
		}
		for (const name of watch.arriving.keys()) if (!names.has(name)) watch.arriving.delete(name)
		for (const name of Object.keys(routine.known))
			if (!names.has(name)) {
				delete routine.known[name]
				hasChanged = true
			}
		if (hasChanged) this.deps.changed()
	}

	/** One of its run's calls is about to run: what's in the folder until then isn't the run's. */
	async callStarts({ job, call }: { job: string; call: string }) {
		const routine = this.runOf({ job })
		if (routine?.trigger.kind !== 'folder') return
		const entries = await this.deps.list({ folder: routine.trigger.folder })
		const watch = this.watchOf({ routine })
		watch.calls.add(call)
		if (entries != null) watch.before ??= new Map(entries.map(({ id, name }) => [id, name]))
	}

	/** It has run: a file that appeared meanwhile is one the run made, and must not start it again. */
	async callEnds({ job, call }: { job: string; call: string }) {
		const routine = this.runOf({ job })
		if (routine?.trigger.kind !== 'folder') return
		const watch = this.watchOf({ routine })
		const { before } = watch
		if (!watch.calls.delete(call) || before == null) return
		const entries = await this.deps.list({ folder: routine.trigger.folder })
		if (watch.calls.size === 0) watch.before = null
		for (const { name, id, isFile } of entries ?? [])
			// One that was there under another name is a download that finished, or a rename, which `sort` knows.
			if (isFile && !before.has(id) && !watch.arriving.has(name)) routine.known[name] = id
		this.deps.changed()
	}
}
