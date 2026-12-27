import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
	DAYS,
	describeTrigger,
	LATE_MS,
	nextDue,
	problemWith,
	Routines,
	RUNS_A_DAY,
	SavedRoutines,
	SETTLE_MS,
	SPACING_MS,
	type FolderEntry,
	type Routine,
	type Trigger,
} from '../../src/typescript/routines'

const MINUTE = 60_000
const HOUR = 60 * MINUTE

// A clock, a folder and runs that only move when a test says so.
const zone = process.env.TZ
let now = 0
let folder: FolderEntry[] | null = []
let runs: { id: string; files: string[]; job: string; isByRequest: boolean }[] = []
let told: { id: string | null; title: string; text: string }[] = []
let saved: SavedRoutines = { routines: [], isPlanPaused: false }
let routines: Routines

function start(from: SavedRoutines = { routines: [], isPlanPaused: false }) {
	const it: Routines = new Routines({
		saved: SavedRoutines.parse(structuredClone(from)),
		deps: {
			now: () => now,
			list: async () => structuredClone(folder),
			run: ({ routine, files, isByRequest }) => {
				const job = `job${runs.length + 1}`
				runs.push({ id: routine.id, files, job, isByRequest })
				return job
			},
			tell: (message) => told.push(message),
			changed: () => (saved = structuredClone(it.saved)),
		},
	})
	routines = it
}

const at = (text: string) => new Date(text).getTime()

/** Moves the clock the way a running Mac does: looking every ten seconds. */
async function pass(ms: number) {
	const end = now + ms
	while (now < end) {
		now = Math.min(end, now + 10_000)
		await routines.tick()
	}
}
/** The Mac sleeps: time passes and nobody looks until it wakes. */
async function sleep(ms: number) {
	now += ms
	await routines.tick()
}

async function add(trigger: Trigger, name = 'Morning news'): Promise<Routine> {
	const routine = await routines.create({ draft: { name, instructions: 'Read the news', trigger, isQuiet: false } })
	if (typeof routine === 'string') throw new Error(routine)
	return routine
}
const daily = (time: string): Trigger => ({ kind: 'weekly', days: [...DAYS], time })
const finish = (job: string, status: 'done' | 'failed' | 'waiting' | 'stopped' = 'done') =>
	routines.jobEnded({ job, status, text: `${status} text` })

let inode = 100
function file(name: string, fields: Partial<FolderEntry> = {}): FolderEntry {
	return { name, id: ++inode, size: 10, modifiedAt: now, isFile: true, ...fields }
}
const inbox: Trigger = { kind: 'folder', folder: '/tmp/inbox', types: [] }

beforeEach(() => {
	process.env.TZ = 'America/New_York'
	now = at('2026-12-28T07:00:00') // a Monday
	folder = []
	runs = []
	told = []
	start()
})
afterEach(() => {
	if (zone == null) delete process.env.TZ
	else process.env.TZ = zone
})

test('a weekly routine runs at its time on its days, once', async () => {
	const routine = await add({ kind: 'weekly', days: ['mon', 'wed'], time: '08:00' })
	expect(routines.nextAt({ routine })).toBe(at('2026-12-28T08:00:00'))
	await pass(HOUR - 10_000)
	expect(runs).toHaveLength(0)
	await pass(10_000)
	expect(runs).toHaveLength(1)
	finish('job1')
	await pass(HOUR)
	expect(runs).toHaveLength(1)
	expect(routines.nextAt({ routine })).toBe(at('2026-12-30T08:00:00'))
	now = at('2026-12-29T08:00:00')
	await pass(HOUR)
	expect(runs).toHaveLength(1)
	now = at('2026-12-30T07:59:55')
	await pass(10_000)
	expect(runs).toHaveLength(2)
	expect(told).toEqual([])
})

test('a one-off runs once and is then over', async () => {
	const routine = await add({ kind: 'once', date: '2026-12-28', time: '09:30' })
	await pass(3 * HOUR)
	expect(runs).toHaveLength(1)
	expect(routine.isEnabled).toBeFalse()
	expect(routines.nextAt({ routine })).toBeNull()
	expect(await routines.setEnabled({ id: routine.id, isEnabled: true })).toContain('has passed')
})

test('waking within two hours runs what was missed; later it is skipped, and said', async () => {
	const routine = await add(daily('08:00'))
	await sleep(3 * HOUR - 1) // 9:59:59.999
	expect(runs).toHaveLength(1)
	finish('job1')
	await pass(20 * HOUR) // 6 am on Tuesday
	await sleep(HOUR + 2 * HOUR + LATE_MS)
	expect(runs).toHaveLength(1)
	expect(told).toHaveLength(1)
	expect(told[0]!.text).toBe(
		'I skipped "Morning news", due Tue, Dec 29 at 8:00 AM, because Bol was closed or your Mac was asleep.',
	)
	expect(routine.last).toMatchObject({ status: 'missed' })
	await pass(HOUR)
	expect(told).toHaveLength(1)
	expect(routines.nextAt({ routine })).toBe(at('2026-12-30T08:00:00'))
})

test('after days asleep only the latest time counts, and everything skipped is said in one message', async () => {
	await add(daily('08:00'))
	await add(daily('09:00'), 'Tidy up')
	await add({ kind: 'once', date: '2026-12-29', time: '10:00' }, 'Call mom')
	now = at('2026-12-31T15:00:00')
	await routines.tick()
	expect(runs).toHaveLength(0)
	expect(told).toHaveLength(1)
	expect(told[0]!.title).toBe('3 routines skipped')
	expect(told[0]!.text).toContain('"Call mom", due Tue, Dec 29 at 10:00 AM')
	expect(routines.named({ name: 'call mom' })!.isEnabled).toBeFalse()
	now = at('2027-01-01T08:30:00')
	await routines.tick()
	expect(runs).toHaveLength(1)
})

test('in spring a time that daylight saving skips runs an hour later by the clock, once', async () => {
	now = at('2026-03-07T12:00:00')
	const routine = await add(daily('02:30'))
	expect(routines.nextAt({ routine })).toBe(at('2026-03-08T03:30:00'))
	now = at('2026-03-08T01:59:50')
	await pass(10_000)
	expect(new Date(now).getHours()).toBe(3)
	expect(runs).toHaveLength(0)
	await pass(30 * MINUTE)
	expect(runs).toHaveLength(1)
	finish('job1')
	await pass(20 * HOUR)
	expect(runs).toHaveLength(1)
	expect(routines.nextAt({ routine })).toBe(at('2026-03-09T02:30:00'))
})

test('in autumn a time that daylight saving repeats runs once, and 8 am stays 8 am', async () => {
	now = at('2026-10-31T12:00:00')
	await add(daily('01:30'))
	const morning = await add(daily('08:00'), 'Morning')
	const night = at('2026-11-01T00:59:00')
	now = night
	await pass(3 * HOUR) // through both 1:30s
	expect(runs).toHaveLength(1)
	expect(routines.nextAt({ routine: morning })! - night).toBe(8 * HOUR + MINUTE)
	await pass(5 * HOUR + MINUTE)
	expect(runs).toHaveLength(2)
	expect(new Date(now).getHours()).toBe(8)
})

test('times follow the Mac to another time zone', async () => {
	const routine = await add(daily('08:00'))
	process.env.TZ = 'America/Los_Angeles'
	expect(new Date(routines.nextAt({ routine })!).getHours()).toBe(8)
	expect(routines.nextAt({ routine })! - now).toBe(4 * HOUR)
})

test('a restart neither repeats a run nor loses what was due while Bol was closed', async () => {
	await add(daily('08:00'))
	await pass(HOUR)
	finish('job1')
	start(saved)
	await pass(30 * MINUTE)
	expect(runs).toHaveLength(1)
	now = at('2026-12-29T08:50:00')
	start(saved)
	await routines.tick()
	expect(runs).toHaveLength(2)
})

test('a run cut off by a restart is over; one that carries on still holds up the next', async () => {
	await add(daily('08:00'))
	await add(daily('08:00'), 'Other')
	await pass(HOUR)
	start(saved)
	routines.settleRuns({ isLive: ({ job }) => (job === 'job1' ? 'running' : null) })
	expect(routines.named({ name: 'Morning news' })!.last!.status).toBe('running')
	expect(routines.named({ name: 'Other' })!.last).toMatchObject({ status: 'stopped' })
	now = at('2026-12-29T08:00:00')
	await routines.tick()
	expect(runs.map(({ id }) => id)).toEqual([
		...['Morning news', 'Other', 'Other'].map((name) => routines.named({ name })!.id),
	])
})

test('runs of one routine never overlap: the next waits, and is skipped if that takes too long', async () => {
	const routine = await add(daily('08:00'))
	await pass(HOUR)
	now = at('2026-12-29T08:00:00')
	await routines.tick()
	expect(runs).toHaveLength(1)
	expect(await routines.runNow({ id: routine.id })).toContain('running right now')
	finish('job1')
	await routines.tick()
	expect(runs).toHaveLength(2)
	finish('job2', 'waiting') // on a card
	now = at('2026-12-30T08:00:00')
	await pass(LATE_MS)
	expect(runs).toHaveLength(2)
	expect(told.at(-1)!.text).toContain('its last run is still waiting for your answer')
	expect(routine.last!.status).toBe('waiting')
	routines.jobStarted({ job: 'job2' })
	finish('job2')
	expect(routine.last).toMatchObject({ status: 'done', job: 'job2' })
})

test('runs are at least 15 minutes apart, asked for or not', async () => {
	const routine = await add(daily('07:10'))
	expect(await routines.runNow({ id: routine.id })).toBeNull()
	finish('job1')
	expect(await routines.runNow({ id: routine.id })).toContain('it can run again at 7:15 AM')
	await pass(12 * MINUTE)
	expect(runs).toHaveLength(1)
	await pass(3 * MINUTE)
	expect(runs).toHaveLength(2)
	expect(runs.map(({ isByRequest }) => isByRequest)).toEqual([true, false])
})

test('at most 24 runs a day, said once, and it carries on when a day has passed', async () => {
	const routine = await add(inbox)
	const first = now
	for (let i = 0; i < RUNS_A_DAY + 2; i++) {
		folder = [...folder!, file(`${i}.pdf`)]
		await pass(SPACING_MS + SETTLE_MS + 10_000)
		if (routine.last?.status === 'running') finish(routine.last.job!)
	}
	expect(runs).toHaveLength(RUNS_A_DAY)
	expect(told).toHaveLength(1)
	expect(told[0]!.text).toContain('24 times in a day')
	expect(await routines.runNow({ id: routine.id })).toContain('24 times')
	now = first + 24 * HOUR
	await pass(MINUTE)
	expect(runs).toHaveLength(RUNS_A_DAY + 1)
	expect(runs.at(-1)!.files).toEqual(['/tmp/inbox/24.pdf', '/tmp/inbox/25.pdf'])
})

test('nothing starts while the plan is nearly used up, said once, also across a restart', async () => {
	const routine = await add(daily('08:00'))
	routines.planUsed({ percent: 79, limit: 80 })
	expect(told).toHaveLength(0)
	routines.planUsed({ percent: 80, limit: 80 })
	routines.planUsed({ percent: 85, limit: 80 })
	expect(told.map(({ text }) => text)).toEqual([
		"Your Claude plan is 80% used, so routines are paused until it's back under 80%.",
	])
	start(saved)
	routines.planUsed({ percent: 85, limit: 80 })
	expect(told).toHaveLength(1)
	await pass(90 * MINUTE)
	expect(runs).toHaveLength(0)
	expect(await routines.runNow({ id: routine.id })).toContain('plan is nearly used up')
	routines.planUsed({ percent: 85, limit: 90 })
	await routines.tick()
	expect(runs).toHaveLength(1)
})

test('a plan pause that outlasts two hours skips the run and says why', async () => {
	await add(daily('08:00'))
	routines.planUsed({ percent: 95, limit: 80 })
	await pass(3 * HOUR)
	expect(told.at(-1)!.text).toContain('because your Claude plan is nearly used up')
	routines.planUsed({ percent: null, limit: 80 }) // not known: nothing is held up
	now = at('2026-12-29T08:00:00')
	await routines.tick()
	expect(runs).toHaveLength(1)
})

test('three failures in a row pause a routine; a success or your own stop does not count', async () => {
	const routine = await add(daily('08:00'))
	const ends = ['failed', 'failed', 'done', 'failed', 'stopped', 'failed'] as const
	for (const [i, end] of ends.entries()) {
		now = at('2026-12-28T08:00:00') + i * 24 * HOUR
		await routines.tick()
		finish(`job${i + 1}`, end)
	}
	expect(routine).toMatchObject({ isEnabled: true, failures: 2 })
	now += 24 * HOUR
	await routines.tick()
	finish('job7', 'failed')
	expect(routine).toMatchObject({ isEnabled: false, pausedBecause: 'It failed three times in a row' })
	expect(told.map(({ text }) => text)).toEqual([
		'I\'ve paused "Morning news" because it failed three times in a row.',
	])
	now += 24 * HOUR
	await routines.tick()
	expect(runs).toHaveLength(7)
	expect(await routines.setEnabled({ id: routine.id, isEnabled: true })).toBeNull()
	expect(routine).toMatchObject({ failures: 0, pausedBecause: null })
	await routines.tick()
	expect(runs).toHaveLength(7) // what it missed while paused isn't made up for
})

test('an unanswered card ends the run, says what did not happen, and is not a failure', async () => {
	const routine = await add(daily('08:00'))
	await pass(HOUR)
	finish('job1', 'waiting')
	routines.cardExpired({ job: 'job1', title: 'Send an email to Ana' })
	expect(routine).toMatchObject({ failures: 0, last: { status: 'unanswered' } })
	expect(told[0]!.text).toContain("this didn't happen: Send an email to Ana")
	routines.cardExpired({ job: 'job1', title: 'Send an email to Ana' })
	expect(told).toHaveLength(1)
	now = at('2026-12-29T08:00:00')
	await routines.tick()
	expect(runs).toHaveLength(2)
})

test('a folder routine starts only for files that arrive after it, once they stop changing', async () => {
	folder = [file('old.pdf')]
	await add(inbox)
	await pass(HOUR)
	expect(runs).toHaveLength(0)
	const growing = file('new.pdf')
	folder.push(growing)
	for (let i = 0; i < 6; i++) {
		growing.size += 1000
		growing.modifiedAt = now
		await pass(10_000)
	}
	expect(runs).toHaveLength(0)
	await pass(SETTLE_MS + 10_000)
	expect(runs.map(({ files }) => files)).toEqual([['/tmp/inbox/new.pdf']])
	finish('job1')
	await pass(HOUR)
	expect(runs).toHaveLength(1)
})

test('files that arrive together are one run, and one that never settles does not hold up the rest', async () => {
	await add(inbox)
	for (const name of ['a.pdf', 'b.pdf', 'c.pdf']) {
		folder!.push(file(name))
		await pass(10_000)
	}
	await pass(SETTLE_MS + 10_000)
	expect(runs.map(({ files }) => files.length)).toEqual([3])
	finish('job1')
	const endless = file('endless.log')
	folder!.push(file('d.pdf'), endless)
	for (let i = 0; i < 120; i++) {
		endless.size++
		await pass(10_000)
	}
	expect(runs).toHaveLength(2)
	expect(runs[1]!.files).toEqual(['/tmp/inbox/d.pdf'])
})

test('half-finished downloads, hidden files and folders are ignored; a finished download counts', async () => {
	await add(inbox)
	folder = [
		file('.DS_Store'),
		file('Unconfirmed 1.crdownload'),
		file('movie.mp4.part'),
		file('movie.mp4', { size: 0 }),
		file('Stuff', { isFile: false }),
	]
	await pass(MINUTE)
	expect(runs).toHaveLength(0)
	folder = [{ ...folder[1]!, name: 'invoice.pdf' }]
	await pass(MINUTE)
	expect(runs.map(({ files }) => files)).toEqual([['/tmp/inbox/invoice.pdf']])
})

test('only the kinds of file asked for start it', async () => {
	await add({ kind: 'folder', folder: '/tmp/inbox', types: ['pdf'] })
	folder = [file('photo.jpg'), file('Bill.PDF')]
	await pass(MINUTE)
	expect(runs.map(({ files }) => files)).toEqual([['/tmp/inbox/Bill.PDF']])
})

test('files that arrive while Bol is closed or a run is going are handled afterwards', async () => {
	await add(inbox)
	folder = [file('a.pdf')]
	await pass(MINUTE)
	folder.push(file('during.pdf'))
	await pass(20 * MINUTE)
	expect(runs).toHaveLength(1)
	finish('job1')
	await pass(10_000)
	expect(runs[1]!.files).toEqual(['/tmp/inbox/during.pdf'])
	finish('job2')
	folder.push(file('closed.pdf'))
	now += 5 * HOUR
	start(saved)
	await pass(MINUTE)
	expect(runs[2]!.files).toEqual(['/tmp/inbox/closed.pdf'])
	expect(runs).toHaveLength(3)
})

test('a routine does not start itself with the files it makes, renames or saves again', async () => {
	await add(inbox)
	folder = [file('scan1.pdf')]
	await pass(MINUTE)
	await routines.callStarts({ job: 'job1', call: 'x' })
	const summary = file('summary.txt')
	folder = [{ ...folder[0]!, name: '2026-12 Bill.pdf' }, summary] // renamed, and one it wrote
	await routines.callEnds({ job: 'job1', call: 'x' })
	await pass(MINUTE)
	await routines.callStarts({ job: 'job1', call: 'y' })
	folder = [folder[0]!, file('summary.txt', { size: 99 })] // saved again, as another file on disk
	await routines.callEnds({ job: 'job1', call: 'y' })
	finish('job1')
	await pass(HOUR)
	expect(runs).toHaveLength(1)
	folder.push(file('scan2.pdf')) // but one from outside still does
	await pass(MINUTE)
	expect(runs).toHaveLength(2)
	expect(runs[1]!.files).toEqual(['/tmp/inbox/scan2.pdf'])
})

test('a folder that goes missing is said once, and picked up again when it is back', async () => {
	await add(inbox)
	folder = null
	await pass(HOUR)
	expect(told).toHaveLength(1)
	expect(told[0]!.text).toContain("can't read its folder")
	folder = [file('a.pdf')]
	await pass(MINUTE)
	expect(runs).toHaveLength(1)
	folder = null
	const result = await routines.create({
		draft: { name: 'Two', instructions: 'x', trigger: inbox, isQuiet: false },
	})
	expect(result).toContain("doesn't exist")
})

test('pausing, changing and deleting', async () => {
	const routine = await add(daily('08:00'))
	await routines.setEnabled({ id: routine.id, isEnabled: false })
	await pass(2 * HOUR)
	expect(runs).toHaveLength(0)
	await routines.setEnabled({ id: routine.id, isEnabled: true })
	await routines.change({ id: routine.id, changes: { trigger: daily('09:30'), isQuiet: true } })
	expect(routine).toMatchObject({ isQuiet: true, trigger: { time: '09:30' } })
	await pass(HOUR)
	expect(runs).toHaveLength(1)
	expect(await routines.create({ draft: { ...routine, name: 'MORNING news' } })).toContain('already')
	routines.remove({ id: routine.id })
	expect(saved.routines).toEqual([])
	finish('job1', 'failed') // its last run ends after it's gone
	expect(told).toEqual([])
})

test('triggers in words, and what is wrong with one', () => {
	const weekly = (days: Trigger & { kind: 'weekly' }) => describeTrigger({ trigger: days })
	expect(weekly({ kind: 'weekly', days: ['fri', 'mon', 'tue', 'wed', 'thu'], time: '08:00' })).toBe(
		'Weekdays at 8:00 AM',
	)
	expect(weekly({ kind: 'weekly', days: ['sun', 'sat'], time: '18:05' })).toBe('Weekends at 6:05 PM')
	expect(weekly({ kind: 'weekly', days: ['wed', 'mon', 'fri'], time: '00:00' })).toBe(
		'Every Monday, Wednesday and Friday at 12:00 AM',
	)
	expect(describeTrigger({ trigger: { kind: 'once', date: '2026-12-31', time: '23:00' } })).toBe(
		'Once, Thu, Dec 31 at 11:00 PM',
	)
	expect(describeTrigger({ trigger: { kind: 'folder', folder: '/Users/x/Downloads/', types: ['pdf'] } })).toBe(
		'When a new PDF file lands in Downloads',
	)
	const problem = (trigger: Trigger) => problemWith({ trigger, now })
	expect(problem(daily('24:00'))).toContain('time')
	expect(problem(daily('8am'))).toContain('time')
	expect(problem({ kind: 'once', date: '2027-02-30', time: '08:00' })).toContain('date')
	expect(problem({ kind: 'once', date: '2026-12-28', time: '06:00' })).toContain('has passed')
	expect(problem({ kind: 'folder', folder: 'Downloads', types: [] })).toContain('full path')
	expect(problem(daily('08:00'))).toBeNull()
	expect(nextDue({ trigger: { kind: 'weekly', days: ['mon'], time: '07:00' }, after: now })).toBe(
		at('2027-01-04T07:00:00'),
	)
})
