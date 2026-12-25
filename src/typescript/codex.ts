// Codex, OpenAI's coding agent, as a helper Bol's tasks can ask: a second opinion, a review, or work the user
// wants done by ChatGPT. Runs the Codex CLI the user installed (`codex exec`), on their ChatGPT plan. It never
// falls back to an API key, which would be billed separately.

import { tool } from '@anthropic-ai/claude-agent-sdk'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { log } from './protocol'

const TIMEOUT_MS = 30 * 60_000
const STATUS_TIMEOUT_MS = 15_000
const MAX_ANSWER_CHARS = 40_000

/** Codex can't ask anyone anything in this mode, and Bol's rule that nothing is lost for good goes for it too. */
const RULES =
	'You are helping another assistant; nobody can answer questions, so make sensible choices. ' +
	'Never delete anything permanently or discard uncommitted work: list what should be deleted instead.'

/** The lines of `codex exec --json` that matter here; others are ignored. */
const Event = z.discriminatedUnion('type', [
	z.object({ type: z.literal('thread.started'), thread_id: z.string() }),
	z.object({ type: z.literal('item.completed'), item: z.looseObject({ type: z.string() }) }),
	z.object({ type: z.literal('turn.failed'), error: z.object({ message: z.string() }) }),
	z.object({ type: z.literal('error'), message: z.string() }),
])
const Message = z.object({ type: z.literal('agent_message'), text: z.string() })

export type CodexResult = { text: string; isError: boolean; sessionId: string | null }

/** Without the API keys Codex would otherwise prefer or be billed through. */
function planEnv(): Record<string, string | undefined> {
	const { OPENAI_API_KEY: _, CODEX_API_KEY: __, ...env } = process.env
	return env
}

/** Why Codex can't be used, worded for Claude to pass on; null when it's ready. */
export async function codexProblem({ binary }: { binary: string | null }): Promise<string | null> {
	if (binary == null) return "Codex isn't installed. The user can install it from Bol's Settings, Assistant, Codex."
	const process = Bun.spawn([binary, 'login', 'status'], {
		env: planEnv(),
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		timeout: STATUS_TIMEOUT_MS,
	})
	const [out, err] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text()])
	if ((await process.exited) === 0 && /logged in using chatgpt/i.test(out + err)) return null
	return "Codex isn't signed in with ChatGPT. The user can sign in from Bol's Settings, Assistant, Codex."
}

/** Why `folder` can't be edited in: Codex may write anywhere inside it, so it must be a project, not a whole disk. */
function editProblem({ folder }: { folder: string }): string | null {
	const home = homedir()
	const isTooBroad = folder === '/' || home === folder || home.startsWith(folder + '/')
	return isTooBroad ? `${folder} is too broad for Codex to edit in; pass the project's own folder.` : null
}

export async function runCodex({
	binary,
	request,
	folder,
	canEdit,
	sessionId,
	signal,
}: {
	binary: string
	request: string
	folder: string
	canEdit: boolean
	sessionId: string | null
	signal: AbortSignal
}): Promise<CodexResult> {
	const args = ['exec', '--json', '--skip-git-repo-check']
	args.push('--sandbox', canEdit ? 'workspace-write' : 'read-only', '--cd', folder)
	if (sessionId != null) args.push('resume', sessionId)
	args.push('-') // the request comes on stdin
	const deadline = AbortSignal.timeout(TIMEOUT_MS)
	const process = Bun.spawn([binary, ...args], {
		cwd: folder,
		env: planEnv(),
		stdin: new Blob([`${RULES}\n\n${request}`]),
		stdout: 'pipe',
		stderr: 'pipe',
		signal: AbortSignal.any([signal, deadline]),
	})
	const [out, err, status] = await Promise.all([
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
		process.exited,
	])

	let answer = ''
	let failure = ''
	let thread = sessionId
	for (const line of out.split('\n')) {
		if (line.trim() === '') continue
		let json: unknown
		try {
			json = JSON.parse(line)
		} catch {
			continue // cut short when it was stopped
		}
		const event = Event.safeParse(json)
		if (!event.success) continue
		switch (event.data.type) {
			case 'thread.started':
				thread = event.data.thread_id
				break
			case 'item.completed': {
				const message = Message.safeParse(event.data.item)
				if (message.success) answer = message.data.text // the last one is the answer
				break
			}
			case 'turn.failed':
				failure = event.data.error.message
				break
			case 'error':
				failure ||= event.data.message // may be a retry that then works; the exit status decides
				break
		}
	}
	if (signal.aborted) return { text: 'Codex was stopped.', isError: true, sessionId: thread }
	if (deadline.aborted)
		return { text: 'Codex took over 30 minutes and was stopped.', isError: true, sessionId: thread }
	if (status !== 0 || answer === '') {
		const reason = failure || err.trim().split('\n').at(-1) || `it ended with status ${status} and no answer`
		log({ msg: `codex failed (${status}): ${reason.slice(0, 300)}` })
		return { text: `Codex failed: ${reason}`, isError: true, sessionId: thread }
	}
	const isLong = answer.length > MAX_ANSWER_CHARS
	return {
		text: isLong ? answer.slice(0, MAX_ANSWER_CHARS) + '\n[Cut short: the answer was longer.]' : answer,
		isError: false,
		sessionId: thread,
	}
}

/** `signal` stops Codex when the task that asked it is stopped. */
export function makeCodexTool({ signal }: { signal: AbortSignal }) {
	return tool(
		'ask_codex',
		"Ask Codex, OpenAI's coding agent, on the user's ChatGPT plan. Only when the user asked for Codex, ChatGPT or an OpenAI model. " +
			"It works on its own in a folder and can take minutes. It can't see this conversation, so the request must hold everything it needs.",
		{
			request: z.string().trim().min(1).describe('Self-contained instructions or question'),
			folder: z
				.string()
				.optional()
				.describe('Absolute path of the project folder it works in. Default: where you run'),
			can_edit: z
				.boolean()
				.optional()
				.describe(
					'Let it change files inside the folder, only if the user wants changes made. Default: read-only',
				),
			session_id: z.uuid().optional().describe('Continue an earlier Codex session, from its result'),
		},
		async ({ request, folder, can_edit, session_id }) => {
			const failed = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true })
			const binary = Bun.which('codex') // looked up each time: it may have just been installed
			const cwd = resolve((folder ?? process.cwd()).replace(/^~(?=\/|$)/, homedir()))
			const canEdit = can_edit ?? false
			if (canEdit && folder == null) return failed('Pass the folder Codex may edit in.')
			const problem = (canEdit ? editProblem({ folder: cwd }) : null) ?? (await codexProblem({ binary }))
			if (problem != null || binary == null) return failed(problem ?? '')
			log({ msg: `codex: asked in ${cwd}${canEdit ? ' (can edit)' : ''}` })
			const result = await runCodex({
				binary,
				request,
				folder: cwd,
				canEdit,
				sessionId: session_id ?? null,
				signal,
			}).catch((e) => ({ text: `Codex couldn't start: ${e}`, isError: true, sessionId: null }))
			const session = result.sessionId == null ? '' : `\n\n[Codex session_id: ${result.sessionId}]`
			return { content: [{ type: 'text' as const, text: result.text + session }], isError: result.isError }
		},
	)
}

/** For the thread, which hands Codex requests to a task. */
export const THREAD_CODEX_PROMPT = `
# Codex
When the user asks for Codex, ChatGPT or an OpenAI model ("ask ChatGPT to review this", "have Codex fix it"), start a task whose brief says to use the ask_codex tool, with the project folder's full path and whether files may be changed. Don't use it unless they ask: it runs on their separate ChatGPT plan.
`
