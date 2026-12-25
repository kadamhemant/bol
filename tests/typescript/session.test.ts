import { afterEach, expect, jest, mock, setSystemTime, test } from 'bun:test'
import { tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TaskRecord } from '../../src/typescript/tasks'

// Drive the actual session loop and MCP handlers without a Claude process or the user's files.
const events: Record<string, unknown>[] = []
const records: TaskRecord[] = []
const queries: FakeQuery[] = []
type Options = {
	resume?: string
	mcpServers: { bol: { tools: ReturnType<typeof tool<any>>[] } }
}

class FakeQuery {
	isClosed = false
	isInterrupted = false
	interruptOptions?: { cancelQueued?: boolean }
	// Closing the transport ends SDK iteration, but the CLI can still drain messages it already read.
	private queued: SDKUserMessage[] = []
	drainBeforeExit() {
		return this.queued.splice(0).map((message) => message.message.content)
	}
	private next = Promise.withResolvers<IteratorResult<object>>()
	private ready = Promise.withResolvers<void>()
	readonly receipt = Promise.withResolvers<{ still_queued: string[] }>()

	constructor(
		readonly input: AsyncIterator<SDKUserMessage>,
		readonly options: Options,
	) {}

	[Symbol.asyncIterator]() {
		return {
			next: () => {
				this.ready.resolve()
				return this.next.promise
			},
		}
	}

	async send(message: object) {
		await this.ready.promise
		this.ready = Promise.withResolvers()
		this.next.resolve({ value: message, done: false })
		this.next = Promise.withResolvers()
		await this.ready.promise
	}

	init(id: string) {
		return this.send({ type: 'system', subtype: 'init', session_id: id, tools: [], mcp_servers: [] })
	}

	state(state: string) {
		return this.send({ type: 'system', subtype: 'session_state_changed', state })
	}

	background(count: number) {
		return this.send({ type: 'system', subtype: 'background_tasks_changed', tasks: Array(count).fill({}) })
	}

	result(result: string, fields = {}) {
		this.queued.shift()
		return this.send({ type: 'result', subtype: 'success', is_error: false, result, ...fields })
	}

	async call(name: string, input = {}) {
		const handler = this.options.mcpServers.bol.tools.find((t) => t.name === name)!.handler
		const response = await handler(input, {})
		return (response.content[0] as { text: string }).text
	}

	async read() {
		const message = (await this.input.next()).value as SDKUserMessage
		this.queued.push(message)
		return { text: message.message.content, uuid: message.uuid }
	}

	async supportedCommands() {
		return []
	}
	async mcpServerStatus() {
		return []
	}
	interrupt(options?: { cancelQueued?: boolean }) {
		if (this.isClosed) return Promise.reject(new Error('stdin closed'))
		this.isInterrupted = true
		this.interruptOptions = options
		if (options?.cancelQueued) this.queued = []
		return this.receipt.promise
	}
	close() {
		this.isClosed = true
		this.ready.resolve()
		this.next.resolve({ done: true, value: undefined })
	}
}

mock.module('@anthropic-ai/claude-agent-sdk', () => ({
	tool,
	createSdkMcpServer: (server: object) => server,
	query({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) {
		const query = new FakeQuery(prompt[Symbol.asyncIterator](), options)
		queries.push(query)
		return query
	},
}))
mock.module('../../src/typescript/protocol', () => ({
	emit: (event: Record<string, unknown>) => events.push(event),
	log: () => {},
}))
mock.module('../../src/typescript/constants', () => ({
	CLAUDE_BINARY: '',
	CLAUDE_SETTINGS_FILE: '',
	BOL_PROMPT: '',
	SAFETY_PROMPT: '',
	IS_CHROME_ENABLED: false,
	IS_CODEX_ENABLED: false,
	IDLE_CONVERSATION_MS: 86_400_000,
	EFFORT: 'medium',
	RESERVED_MCP_NAMES: ['bol'],
	SESSION_FILE: '',
	THREADS_FILE: '',
	MCP_FILE: '',
	PROMPT_FILE: '',
	SCREEN_MODE: 'auto',
}))
const tasks = await import('../../src/typescript/tasks')
mock.module('../../src/typescript/tasks', () => ({
	...tasks,
	recordTask: async (record: TaskRecord) => records.push(record),
	loadTaskRecords: async () => records,
}))
const brain = await import('../../src/typescript/session')

async function nextQuery() {
	while (queries.length === 0) await Bun.sleep(1)
	return queries.shift()!
}

async function fresh() {
	brain.resetSession()
	return nextQuery()
}

afterEach(() => {
	brain.closeSession()
	jest.useRealTimers()
	setSystemTime()
	queries.length = 0
	events.length = 0
	records.length = 0
})

test('stop after the first answer retires queued inputs and a late receipt cannot interrupt the next request', async () => {
	const q = await fresh()
	await q.init('interrupt')
	await q.state('running')
	brain.say({ text: 'A', seq: 1 })
	brain.say({ text: 'B', seq: 2 })
	await q.read()
	const b = await q.read()
	await q.result('first', { is_error: true })
	expect(events.some((e) => e.type === 'idle')).toBeFalse()
	brain.interruptSession()
	brain.say({ text: 'after', seq: 3 })
	const next = await nextQuery()
	expect(q.isInterrupted && q.isClosed).toBeTrue()
	expect(q.interruptOptions).toEqual({ cancelQueued: true })
	expect(q.drainBeforeExit()).toEqual([])
	expect((await q.input.next()).done).toBeTrue()
	expect(next.options.resume).toBe('interrupt')
	expect((await next.read()).text).toBe('after')
	const before = events.slice()
	q.receipt.resolve({ still_queued: [b.uuid!] })
	await Bun.sleep(0)
	expect(events).toEqual(before)
	expect(next.isInterrupted || next.isClosed).toBeFalse()
	await next.result('ok')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 3 })
	expect(next.isInterrupted || next.isClosed).toBeFalse()
})

test('idle reconciles folded messages but cannot consume a request sent after the result', async () => {
	const q = await fresh()
	await q.state('running')
	brain.say({ text: 'A', seq: 1 })
	brain.say({ text: 'B', seq: 2 })
	await q.result('combined')
	await q.state('idle')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 2 })
	brain.say({ text: 'C', seq: 3 })
	await q.result('C')
	brain.say({ text: 'D', seq: 4 })
	await q.state('idle')
	expect(events.filter((e) => e.type === 'idle')).toHaveLength(1)
	await q.result('D')
	await q.state('idle')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 4 })
})

test('task tools cancel only their own pending controls and reject late calls', async () => {
	const q = await fresh()
	await q.init('control')
	brain.say({ text: 'go', seq: 1 })
	await q.call('start_task', { name: 'first', brief: 'first' })
	const first = await nextQuery()
	await q.call('start_task', { name: 'second', brief: 'second' })
	const second = await nextQuery()
	const pending = first.call('computer_batch', { actions: [{ action: 'wait', duration: 10 }] })
	const other = second.call('left_click', { coordinate: [0, 0] })
	const foreground = q.call('key', { text: 'return' })
	const controls = events.filter((e) => e.type === 'control')
	expect(controls.map((e) => e.threadId)).toEqual(['control', 'control', 'control'])
	expect(controls[0]?.job).not.toBe(controls[1]?.job)
	expect(controls[2]).toMatchObject({ job: null, seq: 1 })
	await q.call('stop_task', { name: 'first' })
	expect(await pending).toContain('Stopped')
	expect(first.interruptOptions).toEqual({ cancelQueued: true })
	expect(events.filter((e) => e.type === 'cancelControl').at(-1)?.job).toBe(controls[0]?.job)
	expect(await first.call('type', { text: 'never' })).toContain('Stopped')
	expect(events.filter((e) => e.type === 'control')).toHaveLength(3)
	expect(second.isClosed || q.isClosed).toBeFalse()
	await q.call('start_task', { name: 'third', brief: 'third' })
	const third = await nextQuery()
	brain.stopTasks({ jobs: [String(controls[1]?.job)] })
	expect(await other).toContain('Stopped')
	expect(second.interruptOptions).toEqual({ cancelQueued: true })
	expect(third.isClosed).toBeFalse()
	brain.stopTasks({})
	expect(third.isClosed).toBeTrue()
	expect(q.isClosed).toBeFalse()
	brain.resetSession()
	expect(await foreground).toContain('Stopped')
	expect(q.interruptOptions).toEqual({ cancelQueued: true })
})

test('pre-init tasks follow thread id changes, survive a switch, and quote each request in order', async () => {
	const a = await fresh()
	await a.call('start_task', { name: 'report', brief: 'A' })
	const task = await nextQuery()
	await task.init('job')
	await a.init('before')
	await a.init('after')
	expect(records.map((record) => record.threadId)).toEqual([null, 'before', 'after'])
	const b = await fresh()
	expect(await b.call('list_tasks')).not.toContain('report')
	brain.messageTask({ job: records[0]!.taskId, text: 'B' })
	await task.result('first')
	expect(task.isClosed).toBeFalse()
	await task.result('second')
	expect(task.isClosed).toBeTrue()
	brain.say({ text: 'private', seq: 1 })
	expect((await b.read()).text).toBe('private')
	brain.continueSession({ sessionId: 'after' })
	const resumed = await nextQuery()
	brain.say({ text: 'status', seq: 2 })
	const { text } = await resumed.read()
	expect(text).toContain('Threads window: "B"')
	expect(text).toContain('Last request: "A". Result: first')
	expect(text).toContain('Last request: "B". Result: second')
	brain.say({ text: 'again', seq: 3 })
	expect((await resumed.read()).text).toBe('again')
})

test('null owners are distinct, explicit earlier names work, and deletion drops pending notes', async () => {
	records.push(
		{ taskId: 'saved', threadId: 'saved-thread', sessionId: 'saved-task', name: 'archive', at: '' },
		{ taskId: 'orphan', threadId: null, sessionId: 'unknown', name: 'unknown', at: '' },
	)
	await brain.loadTasks()
	const a = await fresh()
	await a.call('start_task', { name: 'unsaved', brief: 'A' })
	await nextQuery()
	const b = await fresh()
	expect(await b.call('list_tasks')).toStartWith('No tasks')
	await b.call('message_task', { name: 'archive', text: 'resume' })
	const job = await nextQuery()
	expect(job.options.resume).toBe('saved-task')
	await job.result('secret')
	brain.say({ text: 'B', seq: 1 })
	expect((await b.read()).text).toBe('B')
	brain.forgetThread({ sessionId: 'saved-thread' })
	brain.continueSession({ sessionId: 'saved-thread' })
	const resumed = await nextQuery()
	brain.say({ text: 'check', seq: 2 })
	expect((await resumed.read()).text).toBe('check')
	expect(await resumed.call('list_tasks')).toStartWith('No tasks')
})

test('an idle task closes after one answer to multiple inputs, with or without UUID echoes', async () => {
	const q = await fresh()
	for (const name of ['legacy', 'modern']) {
		await q.call('start_task', { name, brief: 'one' })
		const task = await nextQuery()
		await task.state('running')
		await q.call('message_task', { name, text: 'two' })
		const ids = [(await task.read()).uuid, (await task.read()).uuid]
		expect(ids[0]).toBeString()
		expect(ids[1]).not.toBe(ids[0])
		await task.result(name, name === 'modern' ? { user_message_uuids: ids } : {})
		if (name === 'legacy') await task.state('idle')
		expect(task.isClosed).toBeTrue()
	}
	brain.say({ text: 'notes', seq: 1 })
	expect((await q.read()).text).toContain('Last request: "one\ntwo". Result: modern')
})

test('a failed session retains its logical thread, and deleting it stops foreground and task controls', async () => {
	const q = await fresh()
	await q.init('failure')
	await q.call('start_task', { name: 'ongoing', brief: 'work' })
	const task = await nextQuery()
	brain.say({ text: 'fail', seq: 1 })
	await q.state('running')
	q.close()
	await Bun.sleep(0)
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 1 })
	brain.say({ text: 'retry', seq: 2 })
	const replacement = await nextQuery()
	expect(replacement.options.resume).toBe('failure')
	expect(await replacement.call('list_tasks')).toContain('ongoing')
	const pending = [task.call('wait'), replacement.call('wait')]
	brain.forgetThread({ sessionId: 'failure' })
	expect(await Promise.all(pending)).toEqual(['Stopped by the user.', 'Stopped by the user.'])
	expect(task.isClosed && replacement.isClosed).toBeTrue()
	expect(task.interruptOptions).toEqual({ cancelQueued: true })
	expect(replacement.interruptOptions).toEqual({ cancelQueued: true })
	const next = await nextQuery()
	expect(await next.call('list_tasks')).toStartWith('No tasks')
})

test('stop before startup and late tool callbacks cannot act on the next conversation', async () => {
	brain.resetSession()
	brain.say({ text: 'stopped', seq: 1 })
	brain.interruptSession()
	brain.say({ text: 'second', seq: 2 })
	const second = await nextQuery()
	expect((await second.read()).text).toBe('second')
	brain.continueSession({ sessionId: 'another' })
	const third = await nextQuery()
	expect(second.isClosed).toBeTrue()
	expect(second.interruptOptions).toEqual({ cancelQueued: true })
	await expect(second.call('start_task', { name: 'late', brief: 'late' })).rejects.toThrow()
	expect(await third.call('list_tasks')).toStartWith('No tasks')
})

test('a missing transcript retries all pending inputs and moves task notes to the replacement id', async () => {
	brain.continueSession({ sessionId: 'missing' })
	const missing = await nextQuery()
	await missing.call('start_task', { name: 'recover', brief: 'work' })
	const task = await nextQuery()
	brain.say({ text: 'one', seq: 1 })
	brain.say({ text: 'two', seq: 2 })
	await missing.send({
		type: 'result',
		subtype: 'error_during_execution',
		errors: ['No conversation found with session ID'],
	})
	const replacement = await nextQuery()
	expect(replacement.options.resume).toBeUndefined()
	expect((await replacement.read()).text).toBe('one')
	expect((await replacement.read()).text).toBe('two')
	await task.result('kept')
	await replacement.init('recovered')
	const other = await fresh()
	brain.say({ text: 'unrelated', seq: 3 })
	expect((await other.read()).text).toBe('unrelated')
	brain.continueSession({ sessionId: 'recovered' })
	const current = await nextQuery()
	brain.say({ text: 'resume', seq: 4 })
	expect((await current.read()).text).toContain('Result: kept')
})

test('an ambiguous name elsewhere never targets a random task', async () => {
	const a = await fresh()
	await a.call('start_task', { name: 'same', brief: 'first' })
	const first = await nextQuery()
	const b = await fresh()
	await b.call('start_task', { name: 'same', brief: 'second' })
	const second = await nextQuery()
	const c = await fresh()
	await c.call('stop_task', { name: 'same' })
	expect(first.isClosed || second.isClosed).toBeFalse()
})

test('stop drains both CLI backlog and inputs still waiting in the brain', async () => {
	const q = await fresh()
	await q.init('backlog')
	await q.state('running')
	brain.say({ text: 'long command', seq: 1 })
	brain.say({ text: 'queued command', seq: 2 })
	await q.read()
	await q.read()
	const waiting = q.input.next()
	brain.say({ text: 'same read', seq: 3 })
	brain.interruptSession()
	expect((await waiting).done).toBeTrue()
	expect(q.interruptOptions).toEqual({ cancelQueued: true })
	expect(q.drainBeforeExit()).toEqual([])
	expect(events.at(-1)).toMatchObject({ type: 'result', seq: 3, isInterrupted: true })
	brain.say({ text: 'after', seq: 4 })
	const next = await nextQuery()
	expect((await next.read()).text).toBe('after')
	await next.result('ok')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 4 })
})

test('stop ignores an idle session but interrupts its background shell even after idle', async () => {
	const q = await fresh()
	await q.init('shell')
	brain.interruptSession()
	expect(q.isClosed || q.isInterrupted).toBeFalse()
	brain.say({ text: 'build', seq: 1 })
	await q.state('running')
	await q.background(1)
	await q.result('building')
	await q.state('idle')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 1 })
	brain.interruptSession()
	expect(q.interruptOptions).toEqual({ cancelQueued: true })
	expect(q.isClosed).toBeTrue()
})

for (const ending of ['stop', 'connection failure', 'switch']) {
	test(`unanswered notes survive ${ending} in order, once, on their own thread`, async () => {
		const q = await fresh()
		await q.init(ending)
		for (const n of [1, 2, 3, 4]) {
			await q.call('start_task', { name: String(n), brief: 'work' })
			await (await nextQuery()).result(`note-${n}`)
			if (n === 4) break
			brain.say({ text: 'ask', seq: n })
			const request = await q.read()
			expect(request.text).toContain(`Result: note-${n}`)
			if (n === 1) await q.result('answered', { user_message_uuids: [request.uuid] })
		}
		if (ending === 'stop') brain.interruptSession()
		if (ending === 'connection failure') {
			q.close()
			await Bun.sleep(0)
			expect(events.at(-1)).toEqual({ type: 'idle', seq: 3 })
		}
		const other = await fresh()
		brain.say({ text: 'elsewhere', seq: 4 })
		expect((await other.read()).text).toBe('elsewhere')
		brain.continueSession({ sessionId: ending })
		const retry = await nextQuery()
		brain.say({ text: 'again', seq: 5 })
		expect(String((await retry.read()).text).match(/note-\d/g)).toEqual(['note-2', 'note-3', 'note-4'])
		await retry.result('answered')
		brain.say({ text: 'done', seq: 6 })
		expect((await retry.read()).text).toBe('done')
	})
}

const notification = { origin: { kind: 'task-notification' } }

test('a command notification does not answer a queued user request unless its UUID matches', async () => {
	const q = await fresh()
	await q.state('running')
	brain.say({ text: 'follow-up', seq: 1 })
	const { uuid } = await q.read()
	await q.result('command ended', { ...notification, user_message_uuid: 'another' })
	await q.state('idle')
	expect(events.filter((e) => e.type === 'idle' || e.type === 'result')).toHaveLength(0)
	await q.result('answered', { ...notification, user_message_uuids: [uuid] })
	await q.state('idle')
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 1 })
})

test('a task notification can finish a held result without answering the follow-up', async () => {
	const q = await fresh()
	await q.call('start_task', { name: 'build', brief: 'A' })
	const task = await nextQuery()
	await task.background(1)
	await task.result('started', { user_message_uuids: [(await task.read()).uuid] })
	await q.call('message_task', { name: 'build', text: 'B' })
	await task.background(0)
	await task.result('built', notification)
	await task.state('idle')
	expect(task.isClosed).toBeFalse()
	await task.result('unrelated', notification)
	await task.state('idle')
	expect(task.isClosed).toBeFalse()
	await task.result('follow-up', { user_message_uuid: (await task.read()).uuid })
	expect(task.isClosed).toBeTrue()
	brain.say({ text: 'notes', seq: 1 })
	const { text } = await q.read()
	expect(text).toContain('Last request: "A". Result: built')
	expect(text).toContain('Last request: "B". Result: follow-up')
})

for (const kind of ['folded', 'later', 'queued', 'separate UUID']) {
	test(`held reply timeout accounts for ${kind} inputs after idle`, async () => {
		const q = await fresh()
		await q.call('start_task', { name: kind, brief: 'one' })
		const task = await nextQuery()
		const first = await task.read()
		const followUp = () => q.call('message_task', { name: kind, text: 'two' })
		await task.background(1)
		if (kind !== 'later') await followUp()
		await task.result('interim', {
			...(kind === 'queued' ? { queued_turn_count: 1 } : {}),
			...(kind === 'separate UUID' ? { user_message_uuids: [first.uuid] } : {}),
		})
		jest.useFakeTimers()
		await task.background(0)
		await task.state('idle')
		if (kind === 'later') await followUp()
		jest.advanceTimersByTime(59_999)
		expect(task.isClosed).toBeFalse()
		jest.advanceTimersByTime(1)
		if (kind !== 'folded') {
			expect(task.isClosed).toBeFalse()
			await task.result('follow-up')
		}
		expect(task.isClosed).toBeTrue()
		brain.say({ text: 'notes', seq: 1 })
		expect((await q.read()).text).toContain(
			kind === 'folded' ? 'Last request: "one\ntwo". Result: interim' : 'Last request: "two". Result: follow-up',
		)
	})
}

test('a stopped thread ages out, but explicitly continuing the active thread renews it', async () => {
	const old = await fresh()
	await old.init('old')
	brain.say({ text: 'A', seq: 1 })
	brain.interruptSession()
	setSystemTime(Date.now() + 86_400_001)
	brain.say({ text: 'B', seq: 2 })
	const next = await nextQuery()
	expect(next.options.resume).toBeUndefined()
	await next.init('explicit')
	await next.read()
	await next.result('ok')
	setSystemTime(Date.now() + 86_400_001)
	brain.continueSession({ sessionId: 'explicit' })
	brain.say({ text: 'C', seq: 3 })
	expect(next.isClosed).toBeFalse()
	expect((await next.read()).text).toBe('C')
})

test('screenshots from a cancelled control or unknown id are discarded', async () => {
	const { resolveControl } = await import('../../src/typescript/control')
	const q = await fresh()
	brain.say({ text: 'go', seq: 1 })
	const pending = q.call('screenshot')
	const control = events.find((e) => e.type === 'control')!
	brain.interruptSession()
	expect(await pending).toContain('Stopped')
	for (const id of [String(control.id), 'unknown']) {
		const path = join(tmpdir(), `bol-screen-${crypto.randomUUID()}.jpg`)
		await Bun.write(path, 'test')
		await resolveControl({ id, text: 'late', images: [path], isError: false })
		expect(await Bun.file(path).exists()).toBeFalse()
	}
})

test('task acknowledgements identify their jobs and cannot announce a job after menu Stop', async () => {
	const q = await fresh()
	brain.say({ text: 'go', seq: 1 })
	await q.call('start_task', { name: 'started', brief: 'work' })
	await nextQuery()
	const job = String(events.find((e) => e.type === 'task')!.job)
	await q.result('started')
	expect(events.find((e) => e.type === 'result')).toMatchObject({ isDelegated: true, delegatedJobs: [job] })
	brain.say({ text: 'again', seq: 2 })
	await q.call('message_task', { name: 'started', text: 'more' })
	brain.stopTasks({ jobs: [job] })
	await q.result('on it again')
	expect(events.some((e) => e.text === 'on it again')).toBeFalse()
	expect(events.at(-1)).toEqual({ type: 'idle', seq: 2 })
})

test('deleting the active thread discards notes reserved by an unanswered request', async () => {
	const q = await fresh()
	await q.init('deleted')
	await q.call('start_task', { name: 'private', brief: 'work' })
	await (await nextQuery()).result('private result')
	brain.say({ text: 'question', seq: 1 })
	expect((await q.read()).text).toContain('private result')
	brain.forgetThread({ sessionId: 'deleted' })
	await nextQuery()
	brain.continueSession({ sessionId: 'deleted' })
	const next = await nextQuery()
	brain.say({ text: 'check', seq: 2 })
	expect((await next.read()).text).toBe('check')
})

test('a replaced query cancels its controls and retries a note once across an auth failure', async () => {
	const q = await fresh()
	await q.init('auth')
	await q.call('start_task', { name: 'retry', brief: 'work' })
	await (await nextQuery()).result('important')
	brain.say({ text: 'question', seq: 1 })
	const request = await q.read()
	const control = q.call('wait')
	await q.result('Failed to authenticate', { is_error: true })
	const retried = await nextQuery()
	expect(await control).toContain('Stopped')
	expect(q.interruptOptions).toEqual({ cancelQueued: true })
	expect(await retried.read()).toEqual(request)
	brain.interruptSession()
	brain.say({ text: 'ask again', seq: 2 })
	const resumed = await nextQuery()
	expect(String((await resumed.read()).text).match(/important/g)).toHaveLength(1)
})

test('a held reply timeout does not close a running follow-up on a legacy CLI', async () => {
	const q = await fresh()
	await q.call('start_task', { name: 'long', brief: 'one' })
	const task = await nextQuery()
	await task.state('running')
	await task.background(1)
	await q.call('message_task', { name: 'long', text: 'two' })
	await task.result('first')
	jest.useFakeTimers()
	await task.background(0)
	await task.state('running')
	jest.advanceTimersByTime(60_000)
	expect(task.isClosed).toBeFalse()
	await task.result('second')
	expect(task.isClosed).toBeTrue()
	brain.say({ text: 'notes', seq: 1 })
	expect((await q.read()).text).toContain('Last request: "two". Result: second')
})
