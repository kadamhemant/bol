import { afterEach, beforeEach, expect, test } from 'bun:test'
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
	bytesOf,
	ChangeLog,
	copyWhole,
	isSecret,
	KEEP_MS,
	type ChangeSet,
	type Copy,
} from '../../src/typescript/changes'
import { touchedBy } from '../../src/typescript/touched'
import { limitsOf, planUndo, undoChanges } from '../../src/typescript/undo'

// Every file here is in a folder of the test's own, its Trash too.
let root = ''
let work = ''
let trash = ''
let store = ''
let changes: ChangeLog
let calls = 0

type Options = Partial<ConstructorParameters<typeof ChangeLog>[0]>
async function open(options: Options = {}) {
	changes = new ChangeLog({ dir: store, trash, ...options })
	await changes.load()
	return changes
}

beforeEach(async () => {
	root = realpathSync(mkdtempSync(join(tmpdir(), 'bol-undo-')))
	;[work, trash, store] = ['work', 'trash', 'store'].map((name) => join(root, name)) as [string, string, string]
	for (const folder of [work, trash]) mkdirSync(folder)
	await open()
})
afterEach(async () => {
	await changes.saved()
	Bun.spawnSync(['/bin/chmod', '-R', 'u+rwx', root])
	rmSync(root, { recursive: true, force: true })
})

const OLD = new Date('2021-03-04T05:06:07Z')
const at = (name: string) => join(work, name)
function put(name: string, text: string, mode = 0o644) {
	mkdirSync(join(at(name), '..'), { recursive: true })
	writeFileSync(at(name), text)
	chmodSync(at(name), mode)
	utimesSync(at(name), OLD, OLD)
}

/** Everything in a folder: names, contents, permissions and dates. */
function picture(folder = work): Record<string, string> {
	const seen: Record<string, string> = {}
	for (const name of (readdirSync(folder, { recursive: true }) as string[]).sort()) {
		const stats = lstatSync(join(folder, name))
		const mode = (stats.mode & 0o777).toString(8)
		if (stats.isSymbolicLink()) seen[name] = `link to ${readlinkSync(join(folder, name))}`
		else if (stats.isDirectory()) seen[name] = `folder ${mode}`
		else seen[name] = `${mode} ${stats.mtimeMs} ${readFileSync(join(folder, name), 'utf8')}`
	}
	return seen
}

/** Runs a command the way Bol does, looking before and after; `trash` is this test's own. */
async function sh(command: string, { job = null as string | null, isForGood = false } = {}) {
	const call = `call${++calls}`
	await changes.before({
		owner: job,
		name: job,
		threadId: 't',
		call,
		tool: 'Bash',
		input: { command },
		cwd: work,
		isForGood,
	})
	const script = `trash() { for f in "$@"; do mv "$f" ${JSON.stringify(trash)}/; done; }\n${command}`
	const run = Bun.spawnSync(['/bin/bash', '-c', script], { cwd: work })
	await changes.after({ call })
	expect(run.stderr.toString()).toBe('')
}
async function write(name: string, text: string, { job = null as string | null } = {}) {
	const call = `call${++calls}`
	const input = { file_path: at(name), content: text }
	await changes.before({ owner: job, name: job, threadId: 't', call, tool: 'Write', input, cwd: work })
	mkdirSync(join(at(name), '..'), { recursive: true })
	writeFileSync(at(name), text)
	await changes.after({ call })
}

const last = () => changes.all.at(-1)!
const restart = async (options: Options = {}) => {
	await changes.saved()
	await open(options)
}

/** Does something, then undoes it, then undoes the undo, and once more: each time things are exactly as they were. */
async function thereAndBack(work: () => Promise<void>, { isRestarted = false } = {}) {
	const before = picture()
	await work()
	const after = picture()
	expect(after).not.toEqual(before)
	for (const expected of [before, after, before]) {
		if (isRestarted) await restart()
		const { failed, kept } = await undoChanges({ changes, set: last() })
		expect({ failed, kept }).toEqual({ failed: [], kept: [] })
		expect(picture()).toEqual(expected)
	}
}

for (const isRestarted of [false, true]) {
	const when = isRestarted ? ' after a restart' : ''

	test(`an edit is put back exactly${when}`, async () => {
		put('notes.txt', 'mine', 0o640)
		await thereAndBack(() => write('notes.txt', 'Bol’s'), { isRestarted })
	})

	test(`a move is put back exactly${when}`, async () => {
		put('a.pdf', 'one', 0o600)
		put('papers/old.pdf', 'two')
		await thereAndBack(() => sh('mkdir -p sorted && mv a.pdf sorted/b.pdf && mv papers sorted/'), { isRestarted })
	})

	test(`what went to the Trash comes back exactly${when}`, async () => {
		put('gone.txt', 'keep me', 0o444)
		put('folder/deep/x.txt', 'x')
		symlinkSync('x.txt', at('folder/deep/link'))
		await thereAndBack(() => sh('trash gone.txt folder'), { isRestarted })
	})

	test(`a batch rename is put back exactly${when}`, async () => {
		for (const name of ['IMG 1.jpeg', 'IMG 2.jpeg', 'IMG 3.jpeg', 'other.txt']) put(name, name)
		const rename =
			'i=1; for f in *.jpeg; do mv "$f" "${f%.jpeg}.jpg"; done; for f in IMG*; do mv -- "$f" "${f// /_}"; done'
		await thereAndBack(() => sh(rename), { isRestarted })
	})
}

test('several steps of one request are undone together, and the request before stays', async () => {
	put('a.txt', 'first')
	await write('a.txt', 'second')
	changes.begin({ owner: null })
	const between = picture()
	await write('a.txt', 'third')
	await sh('mv a.txt b.txt')
	await sh('echo more >> b.txt; mkdir new; echo x > new/x.txt')
	await write('b.txt', 'fourth')
	await undoChanges({ changes, set: last() })
	expect(picture()).toEqual(between)
	await undoChanges({ changes, set: changes.all[0]! })
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('first')
})

test('files that swapped names, an edit inside a folder that then moved, and a new file there', async () => {
	put('one', '1')
	put('two', '2', 0o600)
	put('d/in.txt', 'in')
	await thereAndBack(async () => {
		await sh('mv one t; mv two one; mv t two')
		await sh('sed -i "" s/in/out/ d/in.txt')
		await sh('mv d e && echo new > e/new.txt')
		await write('e/in.txt', 'again')
	})
})

test('the other ways a command can change files', async () => {
	const ways = [
		'echo new > a.txt',
		'printf more >> "a.txt"',
		'cp b.txt a.txt',
		'sed -i.bak -e s/a/b/ a.txt',
		'sed -i "" -e s/a/b/ *.txt',
		'echo x | tee a.txt b.txt > /dev/null',
		'find . -name "*.txt" -exec mv {} {}.old \\;',
		'ls *.txt | while read -r f; do mv "$f" "new $f"; done',
		'find . -name "*.txt" | xargs -I{} mv {} {}.x',
		'chmod 600 a.txt && touch b.txt',
		'chmod -R go-r sub',
		'cd sub && mv c.txt ../a.txt',
		'mv {a,b}.txt sub/',
		'cp -R sub again && rm -rf sub',
		'for f in $(ls *.txt); do n=$(basename "$f" .txt); mv "$f" "$n.md"; done',
		'bash -c "mv a.txt z.txt"',
		'ln -sf b.txt a.txt',
		'rm sub/* && rmdir sub',
	]
	for (const way of ways) {
		for (const name of ['a.txt', 'b.txt', 'sub/c.txt', 'sub/d.txt']) put(name, `a ${name}`)
		const before = picture()
		await sh(way)
		expect(picture(), way).not.toEqual(before)
		const { failed } = await undoChanges({ changes, set: last() })
		expect(failed, way).toEqual([])
		expect(picture(), way).toEqual(before)
		rmSync(work, { recursive: true })
		mkdirSync(work)
	}
})

test('files Bol made go to the Trash, with what else is in their folder left alone unless agreed', async () => {
	await sh('mkdir out && echo 1 > out/made.txt && echo 2 > made.txt')
	writeFileSync(at('out/mine.txt'), 'the user’s')
	const plan = planUndo({ changes, set: last() })
	expect(plan.items.map(({ path, kind, isChanged }) => [path, kind, isChanged])).toEqual([
		[at('out'), 'remove', true],
		[at('out/made.txt'), 'remove', false],
		[at('made.txt'), 'remove', false],
	])
	const set = last()
	const first = await undoChanges({ changes, set })
	expect(first.kept.map(({ path }) => path)).toEqual([at('out')])
	expect(readdirSync(work)).toEqual(['out'])
	expect(readFileSync(at('out/mine.txt'), 'utf8')).toBe('the user’s')
	expect(readdirSync(trash).sort()).toEqual(['made 2.txt', 'made.txt'])
	const second = await undoChanges({ changes, set, replace: [at('out')] })
	expect(second.kept).toEqual([])
	expect(readdirSync(work)).toEqual([])
	expect(readFileSync(join(trash, 'out/mine.txt'), 'utf8')).toBe('the user’s')
})

test('a file edited since is only replaced once the user agrees, and that can be undone too', async () => {
	put('a.txt', 'first')
	put('b.txt', 'first b')
	await sh('echo bol > a.txt; echo bol > b.txt')
	writeFileSync(at('a.txt'), 'the user’s own')
	const set = last()
	expect(planUndo({ changes, set }).items.map(({ isChanged }) => isChanged)).toEqual([true, false])
	const first = await undoChanges({ changes, set })
	expect(first.kept.map(({ path }) => path)).toEqual([at('a.txt')])
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('the user’s own')
	expect(readFileSync(at('b.txt'), 'utf8')).toBe('first b')
	const second = await undoChanges({ changes, set, replace: [at('a.txt')] })
	expect(second.back.map(({ path }) => path)).toEqual([at('a.txt')])
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('first')
	await undoChanges({ changes, set: second.undo! })
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('the user’s own')
})

test('a moved file edited since goes back with the edit; a new file in its old place stays', async () => {
	put('a.txt', 'a')
	put('b.txt', 'b')
	await sh('mkdir d && mv a.txt b.txt d/')
	writeFileSync(at('d/a.txt'), 'a, edited by the user')
	writeFileSync(at('b.txt'), 'another b')
	const { kept } = await undoChanges({ changes, set: last() })
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('a, edited by the user')
	expect(readFileSync(at('b.txt'), 'utf8')).toBe('another b')
	expect(readFileSync(at('d/b.txt'), 'utf8')).toBe('b')
	expect(kept.map(({ path }) => path)).toContain(at('b.txt'))
})

test('a file moved over another, whose old place the user filled since', async () => {
	put('a.txt', 'a')
	put('b.txt', 'b')
	await thereAndBack(() => sh('mv a.txt b.txt'))
	put('a.txt', 'a')
	put('b.txt', 'b')
	changes.begin({ owner: null })
	await sh('mv a.txt b.txt')
	put('a.txt', 'the user’s new a')
	const { kept } = await undoChanges({ changes, set: last() })
	expect(kept.map(({ path }) => path)).toEqual([at('a.txt')])
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('the user’s new a')
	expect(readFileSync(at('b.txt'), 'utf8')).toBe('b')
	expect(readdirSync(work).sort()).toEqual(['a.txt', 'b.txt'])
})

test('a file that left the Trash, or was deleted since, comes back from the copy', async () => {
	put('a.txt', 'a', 0o600)
	put('b.txt', 'b')
	const before = picture()
	await sh('trash a.txt; mv b.txt c.txt')
	rmSync(join(trash, 'a.txt'))
	rmSync(at('c.txt'))
	expect((await undoChanges({ changes, set: last() })).failed).toEqual([])
	expect(picture()).toEqual(before)
})

test('a full disk or a failed copy never stops the command, and is said', async () => {
	const failing =
		(code: string): Copy =>
		() =>
			Promise.reject(Object.assign(new Error(code), { code }))
	const slow: Copy = (args) => copyWhole({ ...args, timeoutMs: 0 }).then(() => Bun.sleep(1))
	for (const [options, why] of [
		[{ copy: failing('ENOSPC') }, 'no room'],
		[{ copy: failing('EIO') }, 'couldn’t be copied'],
		[{ freeBytes: async () => 0 }, 'no room'],
		[{ maxBytes: 3 }, 'too big'],
		[{ copyMs: 0, copy: slow }, 'too long'],
	] as const) {
		await restart(options)
		put('a.txt', 'before')
		put('b.txt', 'moved')
		await sh('echo after > a.txt; mv b.txt c.txt')
		expect(readFileSync(at('a.txt'), 'utf8')).toBe('after\n')
		const [edited, moved] = planUndo({ changes, set: last() }).items
		expect(edited?.why).toContain(why)
		expect(moved?.why).toBeNull()
		const { failed, back } = await undoChanges({ changes, set: last() })
		expect(failed.map(({ path }) => path)).toEqual([at('a.txt')])
		expect(back.map(({ path }) => path)).toEqual([at('b.txt')])
		expect(readFileSync(at('a.txt'), 'utf8')).toBe('after\n')
		changes.begin({ owner: null })
	}
})

test('a nearly full disk still has room for copies of small files', async () => {
	await restart({ freeBytes: async () => 5000 })
	put('small.txt', 'before')
	put('big.txt', 'x'.repeat(200))
	await sh('echo after > small.txt; echo after > big.txt')
	const items = planUndo({ changes, set: last() }).items
	expect(items.find(({ path }) => path === at('small.txt'))?.why).toBeNull()
	expect(items.find(({ path }) => path === at('big.txt'))?.why).toContain('no room')
	await undoChanges({ changes, set: last() })
	expect(readFileSync(at('small.txt'), 'utf8')).toBe('before')
})

test('when macOS keeps the Trash shut, a trashed file comes back from its copy', async () => {
	put('a.txt', 'before', 0o640)
	put('folder/b.txt', 'inside')
	const before = picture()
	await sh('trash a.txt folder')
	chmodSync(trash, 0o500)
	const { back, failed } = await undoChanges({ changes, set: last() })
	expect(failed).toEqual([])
	expect(back.length).toBeGreaterThan(0)
	expect(picture()).toEqual(before)
	chmodSync(trash, 0o700)
	expect(readdirSync(trash).sort()).toEqual(['a.txt', 'folder'])
})

test('a slow copy is given up on', async () => {
	await restart({ copyMs: 50, copy: async () => Promise.reject(new DOMException('', 'TimeoutError')) })
	put('a.txt', 'before')
	const start = performance.now()
	await sh('echo after > a.txt')
	expect(performance.now() - start).toBeLessThan(2000)
	expect(planUndo({ changes, set: last() }).items[0]?.why).toContain('too long')
})

test('passwords and keys are never copied, and Bol says so', async () => {
	const secrets = [
		'.ssh/config',
		'.env',
		'.env.local',
		'id_ed25519',
		'a/server.pem',
		'login.keychain-db',
		'.aws/x',
		'.netrc',
	]
	for (const name of secrets) expect(isSecret({ path: at(name) }), name).toBe(true)
	for (const name of ['notes.txt', 'keys.numbers', 'environment.md', 'ssh/readme'])
		expect(isSecret({ path: at(name) }), name).toBe(false)
	put('.env', 'TOKEN=1')
	put('project/.env', 'TOKEN=1')
	put('project/a.txt', 'a')
	await sh('echo TOKEN=2 > .env; rm -rf project')
	expect(planUndo({ changes, set: last() }).items.map(({ why }) => why?.includes('password'))).toEqual([true, true])
	expect(JSON.stringify(picture(store))).not.toContain('TOKEN')
})

test('links are never followed out', async () => {
	mkdirSync(join(root, 'outside'))
	writeFileSync(join(root, 'outside/secret.txt'), 'outside')
	put('a.txt', 'a')
	symlinkSync(join(root, 'outside/secret.txt'), at('link.txt'))
	await sh('echo changed > link.txt; echo changed > a.txt')
	expect(picture(store)).not.toHaveProperty('outside')
	expect(Object.values(picture(store)).join()).not.toContain('outside\n')
	const [link] = planUndo({ changes, set: last() }).items
	expect(link?.why).toContain('link')

	// A link itself that Bol replaced or removed is put back as a link.
	const target = join(root, 'outside/secret.txt')
	changes.begin({ owner: null })
	await sh('rm link.txt')
	await undoChanges({ changes, set: last() })
	expect(readlinkSync(at('link.txt'))).toBe(target)
})

test('a folder swapped for a link since is not written through', async () => {
	put('d/a.txt', 'before')
	await write('d/a.txt', 'after')
	mkdirSync(join(root, 'outside'))
	writeFileSync(join(root, 'outside/a.txt'), 'after')
	utimesSync(join(root, 'outside/a.txt'), lstatSync(at('d/a.txt')).atime, lstatSync(at('d/a.txt')).mtime)
	renameSync(at('d'), at('moved'))
	symlinkSync(join(root, 'outside'), at('d'))
	const { failed } = await undoChanges({ changes, set: last(), replace: [at('d/a.txt')] })
	expect(failed.map(({ path }) => path)).toEqual([at('d/a.txt')])
	expect(readFileSync(join(root, 'outside/a.txt'), 'utf8')).toBe('after')
	expect(readdirSync(join(root, 'outside'))).toEqual(['a.txt'])
})

test('a program that hides what it does is named, with the changes Bol saw but can’t undo', async () => {
	put('a.txt', 'a')
	put('b.txt', 'b')
	put('c.txt', 'c')
	await sh(
		`python3 -c "import os; open('a.txt','w').write('x'); n='b'; open(n+'.txt','w').write('y'); os.rename('c'+'.txt','d'+'.txt')"`,
	)
	const set = last()
	expect(set.uncovered).toEqual([at('b.txt')])
	expect(limitsOf({ set }).join(' ')).toContain('python3')
	const { failed } = await undoChanges({ changes, set })
	expect(failed).toEqual([])
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('a')
	expect(existsSync(at('c.txt'))).toBe(true)
})

test('reading leaves no trace', async () => {
	put('a.txt', 'a')
	for (const command of [
		'cat a.txt | grep a',
		'ls -la; git status; find . -name x',
		'echo hi 2>/dev/null',
		'mkdir -p .',
	])
		await sh(command.replace('git status; ', ''))
	expect(changes.all).toEqual([])
	await changes.saved()
	expect(readdirSync(store)).toEqual([])
})

test('copies are only readable by the user, and none are left for what didn’t change', async () => {
	put('a.txt', 'a')
	put('b.txt', 'b')
	await sh('echo x > a.txt; touch -r b.txt b.txt')
	await changes.saved()
	expect(lstatSync(store).mode & 0o777).toBe(0o700)
	const set = last()
	expect(lstatSync(join(store, set.id)).mode & 0o777).toBe(0o700)
	expect(lstatSync(join(store, `${set.id}.json`)).mode & 0o777).toBe(0o600)
	expect(readdirSync(join(store, set.id))).toHaveLength(1)
})

test('copies are kept a week', async () => {
	let now = Date.now()
	await restart({ now: () => now })
	put('a.txt', 'a')
	await sh('echo x > a.txt')
	now += KEEP_MS - 1000
	await restart({ now: () => now })
	expect(changes.all).toHaveLength(1)
	now += 2000
	await restart({ now: () => now })
	expect(changes.all).toHaveLength(0)
	expect(readdirSync(store)).toEqual([])
})

test('copies take up to a limit, and the oldest go first', async () => {
	await restart({ keepBytes: 250 })
	const sets: ChangeSet[] = []
	for (const name of ['a', 'b', 'c']) {
		put(name, name.repeat(100))
		await sh(`echo x > ${name}`)
		sets.push(last())
		changes.begin({ owner: null })
	}
	expect(changes.all.map(({ id }) => id)).toEqual(sets.slice(1).map(({ id }) => id))
	expect(changes.all.reduce((sum, set) => sum + bytesOf(set), 0)).toBe(200)
	await changes.saved()
	expect(readdirSync(store).some((name) => name.startsWith(sets[0]!.id))).toBe(false)
	// One too big for the limit by itself leaves the others alone.
	put('d', 'd'.repeat(300))
	await sh('echo x > d')
	expect(changes.all).toHaveLength(3)
	expect(planUndo({ changes, set: last() }).items[0]?.why).toContain('no room')
})

test('deleting for good leaves no copy', async () => {
	put('a.txt', 'top secret')
	put('b.txt', 'b')
	await sh('rm a.txt; echo x > b.txt', { isForGood: true })
	const [gone, edited] = planUndo({ changes, set: last() }).items
	expect(gone?.why).toContain('for good')
	expect(edited?.why).toBeNull()
	expect(Object.values(picture(store)).join()).not.toContain('top secret')
})

test('tasks and the conversation are undone apart, and forgotten with their conversation', async () => {
	put('a.txt', 'a')
	put('b.txt', 'b')
	await write('a.txt', 'task', { job: 'job1' })
	await write('b.txt', 'mine')
	expect(changes.all.map(({ job }) => job)).toEqual(['job1', null])
	await undoChanges({ changes, set: changes.all[0]! })
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('a')
	expect(readFileSync(at('b.txt'), 'utf8')).toBe('mine')
	await changes.forget({ threadId: 't', jobs: ['job1'] })
	expect(changes.all).toEqual([])
	expect(readdirSync(store)).toEqual([])
})

test('Bol stopped in the middle of a call: what it had changed can still be undone', async () => {
	put('a.txt', 'a')
	await changes.before({
		owner: null,
		name: null,
		threadId: 't',
		call: 'x',
		tool: 'Bash',
		input: { command: 'echo x > a.txt; echo y > b.txt' },
		cwd: work,
	})
	writeFileSync(at('a.txt'), 'x')
	await restart()
	await undoChanges({ changes, set: last() })
	expect(readFileSync(at('a.txt'), 'utf8')).toBe('a')
})

test('an unreadable record is set aside', async () => {
	writeFileSync(join(store, `${crypto.randomUUID()}.json`), '{')
	await restart()
	expect(changes.all).toEqual([])
	expect(readdirSync(store)[0]).toEndWith('.unreadable')
})

test('what a call touches', () => {
	const about = (name: string, input: unknown) => touchedBy({ name, input, cwd: work })
	const touched = (command: string) => about('Bash', { command })
	put('x.sh', '#!/bin/bash\nmv "$HOME/none" y; echo hi > made.txt')
	expect([...touched('./x.sh').paths]).toContain(at('made.txt'))
	expect([...touched('make build').programs]).toEqual(['make'])
	expect([...touched('git checkout main').programs]).toEqual(['git'])
	expect([...touched('git commit -m "x > y"; npm --version').programs]).toEqual(['npm'])
	expect(touched('curl -sL https://example.com/a.zip -o b.zip').paths).toEqual(new Set([at('b.zip'), at('a.zip')]))
	expect([...touched('mv "$(some thing)" z').programs]).toEqual(['some', 'mv'])
	expect([...about('mcp__bol__left_click', {}).elsewhere]).toEqual(['apps'])
	expect([...about('mcp__gmail__send_email', {}).elsewhere]).toEqual(['services'])
	expect([...about('mcp__gmail__search_threads', {}).elsewhere]).toEqual([])
	expect([...about('Read', { file_path: at('x.sh') }).paths]).toEqual([])
	// A loop without an end, or over very many files, is given up on.
	expect([
		...touched(
			'for a in {1,2,3,4,5,6,7,8,9}; do for b in {1,2,3,4,5,6,7,8,9}; do for c in {1,2,3,4,5,6,7,8,9}; do for d in {1,2,3,4,5,6,7,8,9}; do echo > $a$b$c$d; done; done; done; done',
		).programs,
	]).toContain('a long loop')
})
