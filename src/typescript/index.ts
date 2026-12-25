// Bol brain: a long-lived Claude Agent SDK session driven over stdio.
// The Swift menu-bar app spawns this process and talks to it with JSON lines (see protocol.ts).

import { mkdir, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { BOL_PROMPT, CLAUDE_BINARY, DEFAULT_PROMPT_FILE, MEMORY_DIR, THREADS_DIR, WORKSPACE_DIR } from './constants'
import { resolveControl } from './control'
import { watchCustomServers } from './mcp-config'
import { Command, describeBadCommand, emit, log } from './protocol'
import {
	closeSession,
	continueSession,
	forgetThread,
	interruptSession,
	loadTasks,
	messageTask,
	reloadCustomServers,
	requestMcpStatus,
	resetSession,
	resumeSession,
	resumeTasks,
	say,
	signInToServer,
	stopTasks,
} from './session'
import { taskStatesSaved } from './tasks'
import { exhaustiveGuard } from './utils'

await Promise.all([MEMORY_DIR, THREADS_DIR, WORKSPACE_DIR].map((dir) => mkdir(dir, { recursive: true })))
await writeFile(DEFAULT_PROMPT_FILE, BOL_PROMPT.trim() + '\n').catch(() => {})

await loadTasks()
await resumeSession()

const rl = createInterface({ input: process.stdin })

rl.on('line', async (line) => {
	let cmd: Command
	try {
		cmd = Command.parse(JSON.parse(line))
	} catch (e) {
		log({ msg: `bad command (${line.length} characters): ${describeBadCommand({ error: e })}` })
		return
	}
	switch (cmd.type) {
		case 'say':
			say({ text: cmd.text, seq: cmd.seq ?? 0 })
			break
		case 'messageTask':
			messageTask({ job: cmd.job, text: cmd.text })
			break
		case 'stopTasks':
			stopTasks({ jobs: cmd.jobs })
			break
		case 'interrupt':
			interruptSession()
			break
		case 'reset':
			resetSession()
			log({ msg: 'conversation reset' })
			break
		case 'continue':
			continueSession({ sessionId: cmd.sessionId })
			break
		case 'mcpStatus':
			await requestMcpStatus()
			break
		case 'mcpSignIn':
			await signInToServer({ name: cmd.name })
			break
		case 'forgetThread':
			forgetThread({ sessionId: cmd.sessionId })
			break
		case 'controlResult':
			await resolveControl({ id: cmd.id, text: cmd.text, isError: cmd.isError, images: cmd.images })
			break
		default:
			exhaustiveGuard(cmd)
	}
})

async function quit() {
	closeSession()
	await taskStatesSaved() // the next Bol carries on from these
	process.exit(0)
}
rl.on('close', quit)
process.on('SIGTERM', quit) // the app stops the brain this way; what it started must stop too

log({ msg: `claude code: ${CLAUDE_BINARY}` })
watchCustomServers({ onChange: () => void reloadCustomServers() })
emit({ type: 'ready' })
resumeTasks()
