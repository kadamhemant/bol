// Bol brain: a long-lived Claude Agent SDK session driven over stdio.
// The Swift menu-bar app spawns this process and talks to it with JSON lines (see protocol.ts).

import { mkdir, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { cardsSaved } from './approval-card'
import {
	BOL_PROMPT,
	CLAUDE_BINARY,
	DEFAULT_PROMPT_FILE,
	MEMORY_DIR,
	PHONES_FILE,
	THREADS_DIR,
	WORKSPACE_DIR,
} from './constants'
import { resolveControl } from './control'
import { watchCustomServers } from './mcp-config'
import { PhoneAccess } from './phone/phone-access'
import { Phones } from './phone/phones'
import { Command, describeBadCommand, emit, log, watchEvents } from './protocol'
import { Rewriter } from './rewriter'
import { routinesSaved } from './routine-store'
import {
	act,
	answerApproval,
	changesSaved,
	checkUndo,
	closeSession,
	continueSession,
	forgetThread,
	expireApprovals,
	interruptSession,
	loadApprovals,
	loadChanges,
	loadRoutines,
	settleRoutines,
	loadTasks,
	messageTask,
	messageTaskFromPhone,
	phoneCards,
	phoneTasks,
	planUsed,
	pruneChanges,
	reloadCustomServers,
	requestMcpStatus,
	resetSession,
	resumeSession,
	resumeTasks,
	say,
	sendApprovals,
	sendChanges,
	signInToServer,
	startPhoneTask,
	stopTasks,
	undo,
} from './session'
import { taskStatesSaved } from './tasks'
import { exhaustiveGuard } from './utils'

await Promise.all([MEMORY_DIR, THREADS_DIR, WORKSPACE_DIR].map((dir) => mkdir(dir, { recursive: true })))
await writeFile(DEFAULT_PROMPT_FILE, BOL_PROMPT.trim() + '\n').catch(() => {})

await loadChanges().catch((e) => log({ msg: `undo: ${(e as Error).name}` }))
await loadTasks()
const routines = await loadRoutines()
await resumeSession()
await loadApprovals()
settleRoutines()

const phones = new Phones(PHONES_FILE)
await phones.load()
// Connects to nothing until the app says so (`phoneAccess`).
const phoneAccess = new PhoneAccess({
	phones,
	emit,
	host: {
		tasks: phoneTasks,
		cards: phoneCards,
		start: startPhoneTask,
		message: messageTaskFromPhone,
		answer: ({ id, isApproved }) =>
			answerApproval({ id, isApproved, edits: {}, seq: null, isAlways: false, isFromPhone: true }),
	},
})
const SHOWN_ON_PHONES = new Set(['task', 'progress', 'result', 'approval', 'approvalDone'])
watchEvents({
	watcher: ({ type }) => {
		if (SHOWN_ON_PHONES.has(String(type))) phoneAccess.changed()
	},
})

const rewriter = new Rewriter({ reply: (reply) => emit({ type: 'rewritten', ...reply }) })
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
			say({
				text: cmd.text,
				seq: cmd.seq ?? 0,
				selection: cmd.selection,
				app: cmd.app,
				isHandsFree: cmd.isHandsFree,
			})
			break
		case 'rewrite':
			await rewriter.rewrite(cmd)
			break
		case 'prepareRewrite':
			rewriter.prepare()
			break
		case 'cancelRewrite':
			rewriter.cancel({ id: cmd.id })
			break
		case 'messageTask':
			messageTask({ job: cmd.job, text: cmd.text, isByHand: cmd.isByHand ?? true })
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
		case 'answerApproval':
			answerApproval({
				id: cmd.id,
				isApproved: cmd.isApproved,
				edits: cmd.edits ?? {},
				seq: cmd.seq ?? null,
				isAlways: cmd.isAlways ?? false,
			})
			break
		case 'routine':
			await act({ id: cmd.id, action: cmd.action, key: cmd.key })
			break
		case 'checkUndo':
			await checkUndo({ id: cmd.id })
			break
		case 'undo':
			await undo({ id: cmd.id, isReplacing: cmd.isReplacing })
			break
		case 'planUsage':
			planUsed({ percent: cmd.percent, limit: cmd.limit })
			break
		case 'phoneAccess':
			phoneAccess.configure({ isEnabled: cmd.isEnabled, relay: cmd.relay, page: cmd.page })
			break
		case 'pairPhone':
			await phoneAccess.pair()
			break
		case 'allowPhone':
			await phoneAccess.allow({ isAllowed: cmd.isAllowed })
			break
		case 'cancelPairing':
			phoneAccess.cancelPairing()
			break
		case 'removePhone':
			await phoneAccess.remove({ id: cmd.id })
			break
		case 'controlResult':
			await resolveControl({ id: cmd.id, text: cmd.text, isError: cmd.isError, images: cmd.images })
			break
		default:
			exhaustiveGuard(cmd)
	}
})

async function quit() {
	phoneAccess.close()
	rewriter.close()
	closeSession()
	await Promise.all([taskStatesSaved(), cardsSaved(), routinesSaved(), changesSaved(), phones.isSaved()]) // the next Bol carries on from these
	process.exit(0)
}
rl.on('close', quit)
process.on('SIGTERM', quit) // the app stops the brain this way; what it started must stop too

log({ msg: `claude code: ${CLAUDE_BINARY}` })
watchCustomServers({ onChange: () => void reloadCustomServers() })
emit({ type: 'ready' })
sendApprovals()
sendChanges()
setInterval(expireApprovals, 10 * 60_000)
setInterval(() => phoneAccess.tick(), 60_000)
setInterval(() => void pruneChanges(), 60 * 60_000)
resumeTasks()
routines.send()
// Often enough to start on time; after a sleep, the first look works out what became due meanwhile. The app has a
// moment to say how much of the plan is used before anything starts.
setInterval(() => void routines.routines.tick(), 10_000)
