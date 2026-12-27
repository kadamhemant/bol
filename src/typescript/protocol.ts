// JSON-lines protocol between the Swift app and this process.
//
// stdin  (from app): {type:"say", text, seq, selection?, app?}: `selection` is text the user selected in `app` and
//                      asked this about; it's quoted, and nothing about it counts as their yes
//                    | {type:"rewrite", id, mode, text, instruction?, app?}: work on a selection ("edit") or polish
//                      dictation ("polish") in a session that can only answer (see rewriter.ts)
//                    | {type:"prepareRewrite"}: a rewrite is likely soon | {type:"cancelRewrite", id}
//                    | {type:"messageTask", job, text, isByHand?}: `isByHand` false when it
//                      wasn't the user's own key press, so it can't be their yes
//                    | {type:"stopTasks", jobs?}: stop selected jobs (default all), acknowledged with {type:"tasksStopped"}
//                    | {type:"interrupt"} | {type:"reset"} | {type:"continue", sessionId}
//                    | {type:"mcpSignIn", name}
//                    | {type:"forgetThread", sessionId}: the user deleted that thread (and its tasks)
//                    | {type:"answerApproval", id, isApproved, edits?, seq?}: Yes or No on a card; `edits` holds the
//                      user's wording by field key, `seq` numbers it as a request when the conversation asked;
//                      `isAlways` is "Always allow in this routine", only ever from the user's own key or mouse
//                    | {type:"routine", id, action, key?}: run, pause, resume or delete one, or `disallow` what `key`
//                      stands for
//                    | {type:"checkUndo", id}: what undoing those changes would do, answered with `undoCheck`
//                    | {type:"undo", id, isReplacing}: do it, and with `isReplacing` also where a file changed since;
//                      only ever from the user's own key or mouse. Answered with `undone`
//                    | {type:"planUsage", percent, limit}: how much of the Claude plan is used (null if that isn't
//                      known), and from how much on routines wait
//                    | {type:"phoneAccess", isEnabled, relay, page}: Settings → Phone. Until this comes, and while it's
//                      off or has no addresses, nothing connects anywhere
//                    | {type:"pairPhone"}: make a QR code | {type:"cancelPairing"} | {type:"removePhone", id}
//                    | {type:"allowPhone", isAllowed}: the digits were compared; only ever from the user's own mouse
// stdout (to app):   {type:"ready"} | {type:"tool", name, summary} | {type:"text", text}
//                    | {type:"result", text, isError, seq, notificationSeq?, isInterrupted?, isDelegated?, delegatedJobs?}
//                    | {type:"announcement", text, seq}: the thread is handing the request to a task; said at once
//                    | {type:"progress", job, text}: a running task has something to tell the user
//                    | {type:"screen", reason} | {type:"log", msg}
//                    | {type:"idle", seq} | {type:"control", id, action, job, threadId, seq} | {type:"cancelControl", job?}
//                    | {type:"mcpStatus", servers: [{name, status, error, source, tools}], problems: [{name, error}]}
//                    | {type:"task", job, name, status, sessionId, steps?, stepsDone?}: a task started, was messaged,
//                      moved on, finished or stopped; `steps` is its plan, the first `stepsDone` of them finished
//                    | {type:"skills", skills: [{name, description, argumentHint}]}: the skills Bol can use
//                    | {type:"mcpSignIn", name, url, error}: a server's sign-in page was opened (or couldn't be)
//                    | {type:"mcpSignInDone", name, status}: it connected, failed, or the sign-in timed out
//                    | {type:"approval", id, job, name, title, reason, question, isDescribed, fields: [{key, label, value,
//                      isEditable}], always}: something waits for the user's yes; `job` and `name` are null for the
//                      conversation; `always` says what "Always allow in this routine" covers, null if not offered
//                    | {type:"approvalDone", id}: it was answered, withdrawn, or waited too long
//                    | {type:"routines", isPlanPaused, routines: [{id, name, instructions, schedule, isEnabled, isQuiet,
//                      isOver, nextAt, pausedBecause, last: {at, status, text, job}, allowed: [{key, label}]}]}: all of them, after
//                      `ready` and whenever something about one changes
//                    | {type:"routineNotice", id, title, text}: something about routines the user should know; `id` is
//                      null when it's about several
//                    | {type:"rewritten", id, kind, text}: `kind` is replace, answer, task (it takes more than the text:
//                      say it to the conversation) or error
//                    | {type:"changes", changes: [{id, job, threadId, name, at, files, isPutBack}]}: what Bol changed that
//                      can be undone, oldest first; `job` and `name` are null for the conversation, and `isPutBack`
//                      says it's an undo, so undoing it makes the changes again
//                    | {type:"undoCheck", id, problem, items: [{kind, path, at, isChanged, why, text}], limits: []}:
//                      `problem` says why there's nothing to undo; an item with a `why` can't be put back
//                    | {type:"undone", id, title, text}: what an undo did, and what it couldn't
//                    | {type:"phones", line, phones: [{id, name, pairedAt, usedAt, isOnline}]}: the paired phones, and
//                      whether the relay is reached: off, connecting, connected, refused or badAddress
//                    | {type:"phonePairing", step, …}: "scan" with the QR code's `link`, "compare" with the phone's
//                      `name` and the `code` both show, "passkey", then done, cancelled, expired or failed
//                    | {type:"phoneAnswered", id, isApproved}: a card is being answered on a phone; `approvalDone` follows
// Every waiting approval is sent again after `ready`.
// {type:"mcpStatus"} on stdin asks for one; it's also sent when servers connect or mcp.json changes.
// `control` asks the app to operate the Mac (see control.ts); it answers with
// {type:"controlResult", id, text, isError, images} on stdin, `images` being JPEG paths to attach.
// A missing/null job identifies the foreground. cancelControl retires all preceding controls for
// that owner. A foreground result or control carries its request sequence to fence late events.
// A standalone command result has notificationSeq (latest request seen, for Stop). Its seq
// precedes any waiting requests. It answers none of them and never ends the working state.
// `isFromPhone` on a task: it was typed on a phone, so nothing about it is read out here.
// tool, text, result and screen carry `job` (the task id) when they come from a task.
// `isDelegated`: the reply acknowledges a handoff. delegatedJobs identifies the tasks it concerns.
// `idle` means the thread has nothing left to do (queued requests included); `seq` is the
// sequence number of the latest `say` it had received.

import { z } from 'zod'

export const Command = z.discriminatedUnion('type', [
	z.object({
		type: z.literal('say'),
		text: z.string(),
		seq: z.number().optional(),
		selection: z.string().optional(),
		isHandsFree: z.boolean().optional(),
		app: z.string().optional(),
	}),
	z.object({
		type: z.literal('rewrite'),
		id: z.string(),
		mode: z.enum(['edit', 'polish']),
		text: z.string().min(1),
		instruction: z.string().optional(),
		app: z.string().optional(),
	}),
	z.object({ type: z.literal('prepareRewrite') }),
	z.object({ type: z.literal('cancelRewrite'), id: z.string() }),
	z.object({
		type: z.literal('messageTask'),
		job: z.string(),
		text: z.string().min(1),
		isByHand: z.boolean().optional(),
	}),
	z.object({ type: z.literal('stopTasks'), jobs: z.array(z.string()).optional() }),
	z.object({ type: z.literal('interrupt') }),
	z.object({ type: z.literal('reset') }),
	z.object({ type: z.literal('continue'), sessionId: z.string().regex(/^[0-9a-f-]{36}$/) }),
	z.object({ type: z.literal('mcpStatus') }),
	z.object({ type: z.literal('mcpSignIn'), name: z.string().min(1) }),
	z.object({ type: z.literal('forgetThread'), sessionId: z.string().regex(/^[0-9a-f-]{36}$/) }),
	z.object({
		type: z.literal('answerApproval'),
		id: z.string(),
		isApproved: z.boolean(),
		edits: z.record(z.string(), z.string()).optional(),
		seq: z.number().optional(),
		isAlways: z.boolean().optional(),
	}),
	z.object({
		type: z.literal('routine'),
		id: z.string(),
		action: z.enum(['run', 'pause', 'resume', 'delete', 'disallow']),
		key: z.string().optional(),
	}),
	z.object({ type: z.literal('checkUndo'), id: z.string() }),
	z.object({ type: z.literal('undo'), id: z.string(), isReplacing: z.boolean() }),
	z.object({ type: z.literal('planUsage'), percent: z.number().nullable(), limit: z.number().min(1).max(100) }),
	z.object({ type: z.literal('phoneAccess'), isEnabled: z.boolean(), relay: z.string(), page: z.string() }),
	z.object({ type: z.literal('pairPhone') }),
	z.object({ type: z.literal('allowPhone'), isAllowed: z.boolean() }),
	z.object({ type: z.literal('cancelPairing') }),
	z.object({ type: z.literal('removePhone'), id: z.string() }),
	z.object({
		type: z.literal('controlResult'),
		id: z.string(),
		text: z.string(),
		isError: z.boolean(),
		images: z.array(z.string()),
	}),
])
export type Command = z.infer<typeof Command>

const watchers: ((obj: Record<string, unknown>) => void)[] = []
/** Also calls `watcher` with everything the app is told. */
export function watchEvents({ watcher }: { watcher: (obj: Record<string, unknown>) => void }) {
	watchers.push(watcher)
}

export function emit(obj: Record<string, unknown>) {
	process.stdout.write(JSON.stringify(obj) + '\n')
	for (const watcher of watchers) watcher(obj)
}

/** Which fields of a command were wrong, without their values: a command can hold what the user said. */
export function describeBadCommand({ error }: { error: unknown }): string {
	if (!(error instanceof z.ZodError)) return 'not JSON'
	return error.issues.map((issue) => `${issue.code} at ${issue.path.join('.') || 'the top'}`).join(', ')
}

/** To ~/.bol/bol.log, through the app. Never the user's words, a reply, or a task's name or brief. */
export function log({ msg }: { msg: string }) {
	emit({ type: 'log', msg })
}
