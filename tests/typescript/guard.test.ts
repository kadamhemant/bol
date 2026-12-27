import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { Approvals, check, checkServiceTool, checkShell, isYes, makeGuard } from '../../src/typescript/guard'

const cwd = '/Users/someone/project'
const shell = (script: string) => checkShell({ script, cwd })

test('every way of deleting for good in a shell command is held back', () => {
	for (const script of [
		'rm notes.txt',
		'rm -rf ~/Documents/old',
		'/bin/rm -f a',
		'\\rm a',
		"'rm' a",
		'r""m a',
		'rmdir empty',
		'unlink a',
		'shred -u a',
		'sudo rm -rf /Library/x',
		'sudo -u root rm a',
		'env A=1 rm a',
		'nohup rm a &',
		'timeout 5 rm a',
		'cd build && rm -rf *',
		'ls; rm a',
		'true || rm a',
		'(rm a)',
		'{ rm a; }',
		'if true; then rm a; fi',
		'for f in *.log; do rm "$f"; done',
		'ls | xargs rm',
		'ls | xargs -I {} -n 1 rm {}',
		'find . -name "*.log" -delete',
		'find . -type f -exec rm {} \\;',
		'find . -type f -exec sh -c "rm $1" \\;',
		'bash -c "rm a"',
		"zsh -lc 'cd x && rm a'",
		'eval "rm a"',
		'echo $(rm a)',
		'echo `rm a`',
		'echo "$(rm a)"',
		'bash <<EOF\nrm a\nEOF',
		'bash -c "rm -rf $DIR"',
		'cat <<EOF\n$(rm a)\nEOF',
		'diff <(rm a) b',
		'ls 2>/dev/null; rm a',
		'python3 -c "import shutil; shutil.rmtree(\'x\')"',
		"python3 - <<'EOF'\nimport os\nos.remove('a')\nEOF",
		"node -e \"require('fs').rmSync('a')\"",
		'perl -e \'unlink "a"\'',
		'osascript -e \'tell application "Finder" to empty trash\'',
		'osascript -e \'tell application "Finder" to empty the trash\'',
		`osascript -e 'do shell script "rm -rf ~/x"'`,
		'rsync -a --delete a/ b/',
		'diskutil eraseDisk APFS X disk4',
		'ssh box "rm -rf /srv/x"',
		'gh repo delete me/thing --yes',
	])
		expect([script, shell(script)]).toEqual([script, 'delete'])
})

test('ordinary commands, and text that only mentions deleting, run without asking', () => {
	for (const script of [
		'trash ~/Documents/old',
		'osascript -e \'tell application "Finder" to delete POSIX file "/Users/me/a"\'',
		'mv a ~/.Trash/',
		'grep -rn "rm -rf" .',
		'echo rm a',
		'echo "rm -rf /" # rm a',
		'cat > notes.md <<EOF\nrm -rf everything\nEOF',
		"cat <<'EOF' > run.md\nrm a\nEOF\nls",
		"cat <<'EOF'\n$(rm a) `rm b`\nEOF",
		'command -v rm',
		'man rm',
		'git commit -m "remove; rm old files"',
		'git rm --cached a',
		'npm run build && npm test',
		'docker run --rm image',
		'find . -name "*.ts"',
		'ls -la 2>&1 | head -5 && echo $((1 + 2))',
		'open -a Notes',
		'rsync -an --delete a/ b/',
	])
		expect([script, shell(script)]).toEqual([script, null])
})

test('only what is surely in a temporary folder may be removed', () => {
	for (const script of [
		'rm -rf /tmp/work',
		// Where /tmp really is: /private/tmp on a Mac.
		`rm ${realpathSync('/tmp')}/a/b.txt`,
		`rm -rf ${tmpdir()}/x`,
		'rm -rf "$TMPDIR/x"',
		'D=$(mktemp -d); touch $D/a; rm -rf "$D"',
		'cd /tmp/work && rm -f a.txt',
		'find /tmp/work -name "*.o" -delete',
	])
		expect([script, shell(script)]).toEqual([script, null])
	for (const script of [
		'rm -rf /tmp',
		'rm -rf /tmp/*',
		'rm -rf /tmp/../Users/me',
		'rm -rf /tmp/a ~/b',
		'rm -rf "$UNKNOWN/x"',
		'D=/tmp/x; D=$(pwd); rm -rf "$D"',
		'cd /tmp/work && cd "$OLDPWD" && rm a',
		'ls /tmp/work | xargs rm',
		'rm',
	])
		expect([script, shell(script)]).toEqual([script, 'delete'])
})

test('uncommitted work is only discarded once a stash holds it', () => {
	for (const script of [
		'git reset --hard',
		'git -C repo reset --hard HEAD~1',
		'git checkout -- src',
		'git checkout .',
		'git restore src/a.ts',
		'git clean -fd',
		'git stash drop',
		'git stash clear',
		'git stash; git reset --hard',
		'git stash && git clean -fd',
		'git stash -u && git clean -fdx',
	])
		expect([script, shell(script)]).toEqual([script, 'discard'])
	for (const script of [
		'git stash push -u && git reset --hard origin/main',
		'git stash -u && git clean -fd',
		'git clean -n',
		'git reset HEAD a',
		'git checkout main',
		'git restore --staged a',
		'git stash list',
	])
		expect([script, shell(script)]).toEqual([script, null])
})

test('sending, posting and publishing from a script are held back', () => {
	for (const script of [
		'echo hi | mail -s Hello sam@example.com',
		'osascript -e \'tell application "Messages" to send "hi" to buddy "sam"\'',
		'osascript <<EOF\ntell application "Mail"\nset m to make new outgoing message\nsend m\nend tell\nEOF',
		'gh pr create --fill',
		'gh issue comment 4 --body hi',
		'npm publish',
		'curl -X POST https://hooks.slack.com/services/x -d "{}"',
	])
		expect([script, shell(script)]).toEqual([script, 'send'])
	expect(shell('gh pr list')).toBeNull()
	expect(shell('npm publish --dry-run')).toBeNull()
	expect(shell('osascript -e \'tell application "Mail" to get subject of message 1 of inbox\'')).toBeNull()
})

test('connected services are judged by what the tool does', () => {
	const of = (tool: string, input = {}) => checkServiceTool({ name: `mcp__service__${tool}`, input })
	for (const tool of [
		'send_message',
		'slack_send_message',
		'slack_schedule_message',
		'reply',
		'forward',
		'send_draft',
		'sendEmail',
		'notion-create-comment',
		'share_file',
		'place_order',
		'buy_domain',
		'book_table',
		'respond_to_event',
	])
		expect([tool, of(tool)]).toEqual([tool, 'send'])
	for (const tool of ['delete_event', 'notion-delete-pages', 'empty_trash'])
		expect([tool, of(tool)]).toEqual([tool, 'delete'])
	for (const tool of [
		'create_draft',
		'slack_send_message_draft',
		'list_posts',
		'get_order',
		'search_threads',
		'trash_message',
		'create_event',
		'reorder_playlist_items',
		'start_playback',
	])
		expect([tool, of(tool)]).toEqual([tool, null])
	expect(of('create_event', { attendees: ['sam@example.com'] })).toBe('send')
	expect(checkServiceTool({ name: 'mcp__bol__start_task', input: {} })).toBeNull()
	expect(check({ name: 'mcp__terminal__run', input: { command: 'rm a' }, cwd })).toBe('delete')
	expect(check({ name: 'Read', input: { file_path: 'rm' }, cwd })).toBeNull()
})

test('only a clear yes counts as one', () => {
	for (const text of [
		'Yes.',
		'yeah',
		'Yes please',
		'OK, send it.',
		'Go ahead',
		'Sure, do it',
		'Send it now, please.',
		'Yes, send Sam the email.',
		'Yes, delete it permanently',
	])
		expect([text, isYes({ text })]).toEqual([text, true])
	for (const text of [
		'No',
		"Yes, but don't send it yet",
		'yes, change the subject',
		'Okay, open Safari',
		'Thanks',
		'please',
		'What does it say?',
		'Send Sam an email',
		'wait',
		'',
	])
		expect([text, isYes({ text })]).toEqual([text, false])
})

test("a held call runs once, only after its question got the user's yes", async () => {
	const approvals = new Approvals()
	const run = async ({ owner, command }: { owner: string | null; command: string }) => {
		const hook = makeGuard({ owner, approvals }).hooks[0]!
		const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd } as never
		const output = (await hook(event, undefined, { signal: new AbortController().signal })) as {
			hookSpecificOutput?: { permissionDecision: string }
		}
		return output.hookSpecificOutput?.permissionDecision ?? 'runs'
	}
	const command = 'rm a'
	expect(await run({ owner: 't1', command: 'ls' })).toBe('runs')
	expect(await run({ owner: 't1', command })).toBe('deny')

	// Nothing was asked, so a yes is about something else.
	approvals.said({ owner: 't1', text: 'Working on it.' })
	approvals.heard({ text: 'yes' })
	expect(await run({ owner: 't1', command })).toBe('deny')

	approvals.said({ owner: 't1', text: 'Delete a for good?' })
	approvals.heard({ text: 'no' })
	expect(await run({ owner: 't1', command })).toBe('deny')

	// A later question from another conversation is the one being answered.
	approvals.said({ owner: 't1', text: 'Delete a for good?' })
	approvals.said({ owner: null, text: 'Is blue fine?' })
	approvals.heard({ text: 'yes' })
	expect(await run({ owner: 't1', command })).toBe('deny')

	approvals.said({ owner: 't1', text: 'Delete a for good?' })
	approvals.heard({ text: 'Yes.' })
	expect(await run({ owner: 't2', command })).toBe('deny')
	expect(await run({ owner: 't1', command: 'rm b' })).toBe('deny')
	expect(await run({ owner: 't1', command })).toBe('runs')
	expect(await run({ owner: 't1', command })).toBe('deny')

	// Typed straight to the task.
	approvals.said({ owner: 't1', text: 'Delete a for good?' })
	approvals.heard({ text: 'yes', owner: 't2' })
	expect(await run({ owner: 't1', command })).toBe('deny')
	approvals.said({ owner: 't1', text: 'Delete a for good?' })
	approvals.heard({ text: 'yes', owner: 't1' })
	expect(await run({ owner: 't1', command })).toBe('runs')
})

test('a yes to a question asked before trying covers one call of that kind', async () => {
	const approvals = new Approvals()
	const hook = makeGuard({ owner: null, approvals }).hooks[0]!
	const run = async (command: string) => {
		const event = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd } as never
		return (
			Object.keys((await hook(event, undefined, { signal: new AbortController().signal })) as object).length === 0
		)
	}
	const ask = (question: string, answer: string) => {
		approvals.said({ owner: null, text: question })
		approvals.heard({ text: answer })
	}
	ask('Permanently delete the old report?', 'Yes.')
	expect(await run('npm publish')).toBeFalse() // not what was asked
	expect(await run('rm report')).toBeTrue()
	expect(await run('rm report')).toBeFalse() // used up
	approvals.forget({ owner: null })
	ask('Is blue fine?', 'yes')
	expect(await run('rm report')).toBeFalse()
	approvals.forget({ owner: null })
	ask("I didn't delete anything. Is blue fine?", 'yes')
	expect(await run('rm report')).toBeFalse()
	approvals.forget({ owner: null })
	ask('Permanently delete the old report?', 'no')
	expect(await run('rm report')).toBeFalse()
})

test('cards follow what is still being asked', async () => {
	const shown: string[] = []
	const settled: string[] = []
	const approvals = new Approvals({
		onWaiting: ({ id }) => shown.push(id),
		onSettled: ({ id }) => settled.push(id),
	})
	const run = async ({ name = 'mcp__x__send_message', input }: { name?: string; input: object }) => {
		const hook = makeGuard({ owner: null, approvals }).hooks[0]!
		const event = { hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, cwd } as never
		return Object.keys((await hook(event, undefined, { signal: new AbortController().signal })) as object).length
	}
	const say = (text: string) => approvals.said({ owner: null, text })
	const draft = { to: 'sam', body: 'a' }

	// It used the Trash instead of asking, so there's nothing to answer, then or at its next question.
	await run({ name: 'Bash', input: { command: 'rm a' } })
	say('It is in the Trash.')
	say('Want to see it?')
	expect(shown).toHaveLength(0)

	// A turn that was stopped never got to ask.
	await run({ input: draft })
	approvals.abandon({ owner: null })
	say('Is blue fine?')
	expect(shown).toHaveLength(0)

	// A send gets a card even without a question, but a yes to something else doesn't send it.
	await run({ input: draft })
	say('It is ready on the card.')
	expect(shown).toHaveLength(1)
	say('Want the weather too?')
	approvals.heard({ text: 'Yes.' })
	expect(await run({ input: draft })).toBe(1)

	// A corrected draft replaces the first one's card; a yes covers only the corrected one.
	await run({ input: { ...draft, body: 'b' } })
	say('Send Sam the new one?')
	expect(approvals.waiting.map(({ held }) => held?.input.body)).toEqual(['b'])
	expect(settled).toHaveLength(shown.length - 1)
	approvals.heard({ text: 'hmm, let me think' })
	expect(approvals.waiting).toHaveLength(1)
	say('Send Sam the new one?')
	approvals.heard({ text: 'No, leave it.' })
	expect(approvals.waiting).toHaveLength(0)
	expect(await run({ input: { ...draft, body: 'b' } })).toBe(1)
	say('Send Sam the new one?')
	approvals.heard({ text: 'What does it say?' })
	say('It says b. Send it to Sam?')
	approvals.heard({ text: 'Yes.' })
	expect(approvals.waiting).toHaveLength(0)
	expect(await run({ input: draft })).toBe(1)
	expect(await run({ input: { ...draft, body: 'b' } })).toBe(0)
})
