import { afterEach, beforeEach, expect, test } from 'bun:test'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexProblem, makeCodexTool, runCodex } from '../../src/typescript/codex'

let dir = ''
const idle = new AbortController().signal

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'bol-codex-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

/** A stand-in for the Codex CLI: a shell script. */
async function fake(script: string): Promise<string> {
	const binary = join(dir, 'codex')
	await writeFile(binary, `#!/bin/sh\n${script}\n`)
	await chmod(binary, 0o755)
	return binary
}

const ask = (binary: string, more: Partial<Parameters<typeof runCodex>[0]> = {}) =>
	runCodex({ binary, request: 'hi', folder: dir, canEdit: false, sessionId: null, signal: idle, ...more })

const emit = (...events: object[]) => events.map((e) => `echo '${JSON.stringify(e)}'`).join('\n')
const started = { type: 'thread.started', thread_id: 'abc' }
const message = (text: string) => ({ type: 'item.completed', item: { id: '1', type: 'agent_message', text } })

test('returns the last message and the session', async () => {
	const binary = await fake(emit(started, message('Looking…'), message('All good.'), { type: 'turn.completed' }))
	expect(await ask(binary)).toEqual({ text: 'All good.', isError: false, sessionId: 'abc' })
})

test('is read-only unless allowed to edit, and hides API keys', async () => {
	const binary = await fake(
		`echo "$@" > args; cat > stdin; echo "$OPENAI_API_KEY$CODEX_API_KEY" > keys\n${emit(message('ok'))}`,
	)
	process.env.OPENAI_API_KEY = 'sk-test'
	try {
		await ask(binary)
	} finally {
		delete process.env.OPENAI_API_KEY
	}
	expect(await readFile(join(dir, 'args'), 'utf8')).toContain('--sandbox read-only')
	expect(await readFile(join(dir, 'stdin'), 'utf8')).toEndWith('hi')
	expect((await readFile(join(dir, 'keys'), 'utf8')).trim()).toBe('')
	await ask(binary, { canEdit: true, sessionId: 'abc' })
	const args = await readFile(join(dir, 'args'), 'utf8')
	expect(args).toContain('--sandbox workspace-write')
	expect(args.trim()).toEndWith('resume abc -')
})

test('says why it failed', async () => {
	const binary = await fake(emit(started, { type: 'turn.failed', error: { message: 'usage limit' } }) + '\nexit 1')
	expect(await ask(binary)).toEqual({ text: 'Codex failed: usage limit', isError: true, sessionId: 'abc' })
})

test('stops when the task is stopped', async () => {
	const stop = new AbortController()
	const running = ask(await fake('exec sleep 20'), { signal: stop.signal })
	setTimeout(() => stop.abort(), 100)
	expect((await running).text).toBe('Codex was stopped.')
}, 5000)

test('needs a ChatGPT sign-in', async () => {
	expect(await codexProblem({ binary: null })).toContain('installed')
	expect(await codexProblem({ binary: await fake('echo "Logged in using ChatGPT" >&2') })).toBeNull()
	expect(await codexProblem({ binary: await fake('echo "Logged in using an API key"') })).toContain('sign')
	expect(await codexProblem({ binary: await fake('echo "Not logged in"; exit 1') })).toContain('sign')
})

test("won't edit in the whole home folder", async () => {
	const codex = makeCodexTool({ signal: idle })
	for (const folder of ['~', homedir(), '/']) {
		const result = await codex.handler({ request: 'tidy up', folder, can_edit: true }, {})
		expect(result.isError).toBe(true)
		expect(JSON.stringify(result.content)).toContain('too broad')
	}
})
