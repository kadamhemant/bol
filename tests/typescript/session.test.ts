import { afterEach, expect, mock, test } from 'bun:test'
import { tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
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

	result(result: string, fields = {}) {
		return this.send({ type: 'result', subtype: 'success', is_error: false, result, ...fields })
	}

	async call(name: string, input = {}) {
		const handler = this.options.mcpServers.bol.tools.find((t) => t.name === name)!.handler
		const response = await handler(input, {})
		return (response.content[0] as { text: string }).text
	}

	async read() {
		const message = (await this.input.next()).value as SDKUserMessage
		return { text: message.message.content, uuid: message.uuid }
	}

	async supportedCommands() {
		return []
	}
	async mcpServerStatus() {
		return []
	}
	interrupt() {
		this.isInterrupted = true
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
	expect((await q.input.next()).done).toBeTrue()
	expect(next.options.resume).toBe('interrupt')
	expect((await next.read()).text).toBe('after')
	q.receipt.resolve({ still_queued: [b.uuid!] })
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
	expect(events.filter((e) => e.type === 'cancelControl').at(-1)?.job).toBe(controls[0]?.job)
	expect(await first.call('type', { text: 'never' })).toContain('Stopped')
	expect(events.filter((e) => e.type === 'control')).toHaveLength(3)
	expect(second.isClosed || q.isClosed).toBeFalse()
	await q.call('start_task', { name: 'third', brief: 'third' })
	const third = await nextQuery()
	brain.stopTasks({ jobs: [String(controls[1]?.job)] })
	expect(await other).toContain('Stopped')
	expect(third.isClosed).toBeFalse()
	brain.stopTasks({})
	expect(third.isClosed).toBeTrue()
	expect(q.isClosed).toBeFalse()
	brain.resetSession()
	expect(await foreground).toContain('Stopped')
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
