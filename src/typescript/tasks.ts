// Tasks: named Claude Agent SDK sessions the thread starts for real work. Each runs on its own from a
// brief Bol writes, reports its result, and can be messaged again later (by voice through Bol, or from
// the Threads window), resuming its session if it had finished. The thread gets these as tools.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises'
import { z } from 'zod'
import { TASK_STATES_FILE, TASKS_FILE } from './constants'
import { log } from './protocol'

export type TaskStatus = 'running' | 'done' | 'failed' | 'stopped'

/** One line of ~/.bol/tasks.jsonl: which session a task is, and which thread started it. */
export type TaskRecord = {
	taskId: string
	name: string
	sessionId: string
	threadId: string | null
	/** Set for a routine's run, which stays held to more for as long as it can be messaged (see unattended.ts). */
	routineId: string | null
	at: string
}

const TaskRecordSchema = z.object({
	taskId: z.string(),
	name: z.string(),
	sessionId: z.string(),
	threadId: z.string().nullable(),
	routineId: z.string().nullable().default(null),
	at: z.string(),
})

// A task and its parent can receive their session ids concurrently. The latest binding must win.
let writing = Promise.resolve()
export function recordTask(record: TaskRecord) {
	writing = writing
		.then(() => appendFile(TASKS_FILE, JSON.stringify(record) + '\n', { mode: 0o600 }))
		.catch((e) => log({ msg: `tasks index: ${e}` }))
	return writing
}

/** A task deleted with its thread (the app appends these): earlier lines for it no longer count. */
const DeletedSchema = z.object({ taskId: z.string(), isDeleted: z.literal(true) })

/** Every task Bol has started and not deleted, latest line per task. */
export async function loadTaskRecords(): Promise<TaskRecord[]> {
	const text = await readFile(TASKS_FILE, 'utf8').catch(() => '')
	const byId = new Map<string, TaskRecord>()
	for (const line of text.split('\n')) {
		if (line.trim() === '') continue
		try {
			const json = JSON.parse(line)
			const deleted = DeletedSchema.safeParse(json)
			if (deleted.success) byId.delete(deleted.data.taskId)
			else {
				const record = TaskRecordSchema.parse(json)
				byId.set(record.taskId, record)
			}
		} catch {} // a line cut short, or from another version
	}
	return [...byId.values()]
}

export const TaskStateSchema = z.object({
	taskId: z.string(),
	name: z.string(),
	threadId: z.string().nullable(),
	/** Null when Bol stopped before the task's session started. */
	sessionId: z.string().nullable(),
	status: z.enum(['running', 'done', 'failed', 'stopped']),
	/** The start of its latest result. */
	result: z.string(),
	/** While running: what it was asked and hasn't answered yet. */
	requests: z.array(z.string()),
	/** How often it was picked up after a restart without finishing, so one that crashes Bol can't do so forever. */
	resumes: z.number(),
	/** Its plan, in order, and how many of those are finished. Files from before it had one lack both. */
	steps: z.array(z.string()).default([]),
	stepsDone: z.number().default(0),
	routineId: z.string().nullable().default(null),
	isFromPhone: z.boolean().default(false),
	at: z.string(),
})
export type TaskState = z.infer<typeof TaskStateSchema>

const MAX_TASK_STATES = 200

/** Replaces the file whole, so a crash halfway leaves the previous one. */
let savingStates = Promise.resolve()
export function saveTaskStates({ states }: { states: TaskState[] }) {
	const text = JSON.stringify(states.slice(-MAX_TASK_STATES))
	savingStates = savingStates
		.then(async () => {
			const draft = `${TASK_STATES_FILE}.new`
			await writeFile(draft, text, { mode: 0o600 })
			await rename(draft, TASK_STATES_FILE)
		})
		.catch((e) => log({ msg: `task states: ${e}` }))
	return savingStates
}

/** Resolves once every save so far is on disk. */
export const taskStatesSaved = () => savingStates

export async function loadTaskStates(): Promise<TaskState[]> {
	const text = await readFile(TASK_STATES_FILE, 'utf8').catch(() => '')
	if (text === '') return []
	try {
		return z.array(TaskStateSchema).parse(JSON.parse(text))
	} catch (e) {
		log({ msg: `task states unreadable: ${(e as Error).name}` })
		return []
	}
}

/** Said to a task along with what it was asked, when Bol comes back. */
export const RESUMED_TASK_NOTE =
	'[Bol restarted while you were working on this, so whatever was running has stopped. Check what is already done, ' +
	"then carry on and finish. Don't repeat a step that already went through. What you were asked is below.]"

/** What the thread's own tools do; session.ts implements them. Each returns the text the model sees. */
export type ThreadHandlers = {
	start: (args: { announcement: string; name: string; brief: string }) => Promise<string>
	message: (args: { announcement: string; name: string; text: string }) => Promise<string>
	list: () => Promise<string>
	stop: (args: { name: string }) => Promise<string>
	/** Starts an MCP server's sign-in (OAuth) and opens its page in the browser. */
	signIn: (args: { server: string }) => Promise<string>
}

export const asText = (text: string) => ({ content: [{ type: 'text' as const, text }] })

/** First in both tools, so it's written, and said, before the long part (see `announceEarly` in session.ts). */
const announcement = z
	.string()
	.min(1)
	.describe(
		'Write this first. One short spoken sentence for the user, read aloud right away: what you are getting done, e.g. "I\'m comparing flights to Goa." or "I\'m making the icon blue."',
	)

/** The thread's own tools: tasks, and signing in to MCP servers. */
export function makeThreadTools({ handlers, signal }: { handlers: ThreadHandlers; signal: AbortSignal }) {
	return [
		tool(
			'start_task',
			'Start a named task: a separate Claude session that does real work on its own (research, writing, coding, files, ' +
				"operating apps or the browser, anything that takes more than a few seconds) while you stay free for the user. It can't see this " +
				'conversation, so the brief must hold everything it needs. Its result reaches the user when it finishes.',
			{
				announcement,
				name: z
					.string()
					.min(1)
					.max(40)
					.describe('Short, unique name the user can refer to, 2-4 words, e.g. "Chrome extension icon"'),
				brief: z
					.string()
					.min(1)
					.describe(
						"Self-contained instructions: the goal, the user's words, every detail, path and preference it needs",
					),
			},
			async ({ announcement, name, brief }) => {
				signal.throwIfAborted()
				return asText(await handlers.start({ announcement, name, brief }))
			},
		),
		tool(
			'message_task',
			"Send a follow-up to a task, running or finished: a change, more detail, or the next step. Use it whenever the user refers to a task's work instead of starting a new one.",
			{
				announcement,
				name: z.string().describe("The task's name (as list_tasks shows it)"),
				text: z.string().min(1).describe('The message, self-contained'),
			},
			async ({ announcement, name, text }) => {
				signal.throwIfAborted()
				return asText(await handlers.message({ announcement, name, text }))
			},
		),
		tool('list_tasks', "List this conversation's tasks: name, status and latest result.", {}, async () => {
			signal.throwIfAborted()
			return asText(await handlers.list())
		}),
		tool(
			'stop_task',
			'Stop a running task.',
			{ name: z.string().describe("The task's name") },
			async ({ name }) => {
				signal.throwIfAborted()
				return asText(await handlers.stop({ name }))
			},
		),
		tool(
			'sign_in_to_server',
			"Sign the user in to an MCP server or connector that needs it (its tools fail with an authorization error, or the user asks): opens the server's sign-in page in their browser, and it connects once they finish there.",
			{ server: z.string().describe("The MCP server's name, as its tools show it (mcp__<server>__…)") },
			async ({ server }) => {
				signal.throwIfAborted()
				return asText(await handlers.signIn({ server }))
			},
		),
	]
}

/** A task's own tool: a spoken word to the user while it works. */
export function makeProgressTool({ onProgress }: { onProgress: (args: { text: string }) => void }) {
	return tool(
		'report_progress',
		"Tell the user how it's going while you work: read aloud to them, so one short spoken sentence with no paths, code or URLs. The final result is delivered separately.",
		{ text: z.string().trim().min(1).max(300).describe('e.g. "Found six flights, comparing prices now."') },
		async ({ text }) => {
			onProgress({ text })
			return asText('Told the user. Carry on.')
		},
	)
}

/** For the thread and tasks: a card the model fills in, for what the guard can't recognize (a click on Send). */
export function makeCardTool({
	onCard,
}: {
	onCard: (args: { title: string; details: { label: string; value: string }[] }) => void
}) {
	return tool(
		'show_card',
		"Show the user a card with Yes and No before a click or key press that sends, posts, buys, pays or deletes for good. Bol can't see everything a click does, so you describe it, and the card says so. " +
			'Not for a tool or command Bol holds back: just make that call, and its card is made for you.',
		{
			title: z.string().trim().min(1).max(120).describe('What will happen, e.g. "Post this comment on LinkedIn"'),
			details: z
				.array(z.object({ label: z.string().trim().min(1).max(40), value: z.string().min(1) }))
				.min(1)
				.max(12)
				.describe('Everything that matters, word for word: who gets it, the full text, the price'),
		},
		async ({ title, details }) => {
			onCard({ title, details })
			return asText(
				"It's on their screen. End your turn now with one short spoken question about it. Their answer comes back to you; do it only after a yes.",
			)
		},
	)
}

const MAX_STEPS = 12

/** A task's own tool: its plan, which the app shows as a progress bar and a checklist. */
export function makeStepsTool({ onSteps }: { onSteps: (args: { steps: string[] | null; done: number }) => string }) {
	return tool(
		'update_steps',
		'Show the user your plan as a checklist with a progress bar, and tick steps off as you finish them. Send `steps` the first time, and again only when the plan changes (finished steps stay first); otherwise send just `done`. ' +
			"It's only shown, never read aloud. Call it in the same response as your next tool call, so it costs no extra time.",
		{
			steps: z
				.array(z.string().trim().min(1).max(80))
				.min(2)
				.max(MAX_STEPS)
				.optional()
				.describe('The whole plan in order, 3-7 steps of 2-6 plain words each, e.g. "Compare prices"'),
			done: z.number().int().min(0).describe('How many steps are finished, counted from the first'),
		},
		async ({ steps, done }) => asText(onSteps({ steps: steps ?? null, done })),
	)
}

export const THREAD_TASK_PROMPT = `
# Tasks
You are the user's one long-running conversation, and you stay free for them. For anything that takes more than a few seconds or several steps (research, writing, coding, file work, operating apps or the browser), call start_task right away with a short spoken announcement, a short unique name and a self-contained brief: the task can't see this conversation, so include the user's words, every detail, path and preference it needs. The announcement is read aloud the moment you write it, so the user knows work is under way: say nothing before the call, and end the turn by repeating it word for word (it isn't read twice), unless there's something more to tell them. Answer quick questions and one-step actions yourself.
When the user refers to a task, running or finished ("tell the icon task to…", "make it blue instead"), use message_task rather than starting a new one; list_tasks shows them, stop_task stops one. Task results reach the user directly and come back to you as notes: don't repeat them unless asked. When a task's result asked the user something and they answer, pass the answer on with message_task at once.

# Skills and sign-ins
The user's Claude Code skills are available through the Skill tool. When they name one ("use my release skill", "run the morning brief") or a request fits one, use it, or start a task whose brief says to use that skill.
If an MCP server or connector needs the user to sign in, call sign_in_to_server and tell them to finish in the browser.
`

export function taskPrompt({ name, isRoutine }: { name: string; isRoutine: boolean }) {
	// A routine's run has no report_progress: nobody asked just now, so only its result is worth hearing.
	const progress = isRoutine
		? ''
		: ` On work that takes more than a minute or so, call report_progress when you reach a real milestone (something found, a stage finished, a snag that slows you down), so the user knows what's going on: not for every step, and not to say you're starting or done.`
	return `
# You are a task
You are Bol's task "${name}", working on your own in the background on the request that follows. The user isn't watching: make sensible choices rather than asking, and only ask if you truly can't go on.${progress} When you're done, your final message is read aloud to the user and shown in Bol's voice bar: one or two short spoken sentences with the outcome and anything the user must do next. No headings, bullet lists, bold labels or step-by-step recaps of what you changed; plain sentences only. If you need the user's yes before a step (sending, buying, posting, deleting for good), end with that one question as your final message: their answer comes back to you as a message. Follow-up messages with changes may arrive later. You can't undo your own file changes: if the user asks, tell them it's Undo Changes on this task in the Bol window, or saying "undo that" to Bol. Don't rebuild old versions by hand.

The user can look at how far along you are. If the work has three or more distinct stages (research, a document, a change to a project, anything likely to pass half a minute), call update_steps with your plan alongside your first tool call, then again alongside the next tool call each time a stage is finished, not all at the end. For a single quick action, don't.
`
}
