// Which files a tool call is about to create, change, move or remove, so changes.ts can copy them first. It reads
// shell commands the way guard.ts does, following loops, globs, find and xargs as far as they can be told without
// running anything. Naming too many files costs a moment: one the call leaves alone is forgotten again. What can't
// be told is said (`programs`), so an undo never claims to cover it.

import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { INTERPRETERS, KEYWORDS, parseShell, SHELLS, WRAPPERS, type ShellCommand, type Word } from './shell'
import { GIT_READS, HARMLESS, isClearlyRead } from './unattended'

export type Touched = {
	/** Full paths the call may create, change, move or remove. */
	paths: Set<string>
	/** Those among them it may throw away whole, so a folder needs a copy of everything in it. */
	removed: Set<string>
	/** What it moves where, as far as that's plain. */
	pairs: { from: string; to: string }[]
	/** Folders to compare before and after: where a call that can't be read fully is likely to work. */
	watched: Set<string>
	/** Programs it runs that may change files Bol can't tell. */
	programs: Set<string>
	/** It does something outside files: in an app or a web page, or in a connected service. */
	elsewhere: Set<'apps' | 'services'>
}

/** More files than this in one call aren't followed. */
export const MAX_PATHS = 2000
const MAX_STEPS = 4000
const MAX_SCRIPT = 64 * 1024

/** Commands that never change a file, beyond the ones unattended.ts knows. */
const NO_FILES = new Set(
	(
		'open say pbcopy pbpaste ps kill killall pkill ping dig host nslookup afplay pmset lsof top id groups printenv ' +
		'man type hash alias ulimit umask trap wait jobs disown history awk less more tree bc expr hostname w who ' +
		'xxd hexdump strings od base64 zcat zgrep rg ag fd printf sort'
	).split(' '),
)
const GIT_KEEPS_FILES = new Set(['add', 'commit', 'push', 'fetch', 'remote', 'config', 'branch', 'tag', 'ls-remote'])
const REMOVERS = new Set(['trash', 'rm', 'rmdir', 'unlink', 'shred', 'srm', 'grm', 'gshred'])
const COPIERS = new Set(['cp', 'gcp', 'ditto', 'install', 'ln', 'rsync'])

const stateOf = (path: string) => {
	try {
		return lstatSync(path)
	} catch {
		return null
	}
}
const isFolder = (path: string) => {
	try {
		return statSync(path).isDirectory()
	} catch {
		return false
	}
}
function namesIn(folder: string): string[] {
	try {
		return readdirSync(folder)
	} catch {
		return []
	}
}

/** Everything under a folder, without following links; stops at `limit`. */
export function walk({ folder, limit, depth = Infinity }: { folder: string; limit: number; depth?: number }): string[] {
	const found: string[] = []
	const queue = [{ path: folder, level: 1 }]
	for (let next = queue.shift(); next != null && found.length < limit; next = queue.shift())
		for (const name of namesIn(next.path)) {
			if (found.length >= limit) break
			const path = join(next.path, name)
			found.push(path)
			if (next.level < depth && stateOf(path)?.isDirectory() === true) queue.push({ path, level: next.level + 1 })
		}
	return found
}

/** A shell pattern for one name. */
function patternOf({ glob, isAnyCase = false }: { glob: string; isAnyCase?: boolean }): RegExp {
	const source = glob
		.replace(/[.+^${}()|\\]/g, '\\$&')
		.replaceAll('*', '.*')
		.replaceAll('?', '.')
		.replace(/\[!/g, '[^')
	try {
		return new RegExp(`^${source}$`, isAnyCase ? 'is' : 's')
	} catch {
		return /^$/
	}
}

/** `{a,b}` makes two words. */
function braces(text: string): string[] {
	const match = /^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(text)
	if (match == null) return [text]
	return match[2]!.split(',').flatMap((part) => braces(match[1]! + part + match[3]!))
}

function globbed({ pattern, cwd }: { pattern: string; cwd: string | null }): string[] {
	if (!/[*?[]/.test(pattern) || (cwd == null && !pattern.startsWith('/'))) return [pattern]
	if (stateOf(resolve(cwd ?? '/', pattern)) != null) return [pattern] // a name that has one of these in it
	const isAbsolute = pattern.startsWith('/')
	let found = [isAbsolute ? '/' : '']
	for (const part of pattern.split('/').filter((part) => part !== '')) {
		const next: string[] = []
		for (const base of found) {
			const folder = resolve(cwd ?? '/', base === '' ? '.' : base)
			if (!/[*?[]/.test(part)) next.push(join(base, part))
			else if (part === '**') {
				next.push(base)
				for (const path of walk({ folder, limit: MAX_PATHS }))
					if (isFolder(path)) next.push(join(base, path.slice(folder.length + 1)))
			} else {
				const test = patternOf({ glob: part })
				for (const name of namesIn(folder))
					if ((part.startsWith('.') || !name.startsWith('.')) && test.test(name)) next.push(join(base, name))
			}
			if (next.length > MAX_PATHS) break
		}
		found = next.filter((path) => path !== '' && stateOf(resolve(cwd ?? '/', path)) != null)
	}
	return found.length === 0 ? [pattern] : found.sort()
}

type Scope = {
	cwd: string | null
	variables: Map<string, string>
	/** What the command before the pipe printed, a line each; null when that can't be told. */
	fed: string[] | null
}
const inner = (scope: Scope): Scope => ({ ...scope, variables: new Map(scope.variables) })
const text = (value: string): Word => [{ text: value }]

class ShellReader {
	private steps = 0
	/** Script files being read, so one that runs itself ends. */
	private reading = new Set<string>()

	constructor(private touched: Touched) {}

	/** What a script prints, a line each, or null. */
	script({ script, scope }: { script: string; scope: Scope }): string[] | null {
		const { commands, nested } = parseShell({ script })
		// Most of these only work out a name; `value` reads the ones it can. They may still change something.
		for (const part of nested) this.script({ script: part, scope: inner(scope) })
		return this.commands({ commands, scope })
	}

	private commands({ commands, scope }: { commands: ShellCommand[]; scope: Scope }): string[] | null {
		let printed: string[] | null = null
		for (let i = 0; i < commands.length; i++) {
			if (++this.steps > MAX_STEPS) {
				this.touched.programs.add('a long loop')
				return null
			}
			const command = commands[i]!
			scope.fed = command.separator.startsWith('|') && command.separator !== '||' ? printed : null
			const loop = this.loopAt({ commands, start: i, scope })
			if (loop == null) printed = this.command({ command, scope })
			else {
				const last = commands[loop.end]
				for (const value of loop.values) {
					if (value == null) for (const name of loop.names) scope.variables.delete(name)
					else scope.variables.set(loop.names[0]!, value)
					this.commands({ commands: commands.slice(i + 1, loop.end), scope })
					if (this.steps > MAX_STEPS) return null
				}
				if (last != null) this.writes({ command: last, scope })
				i = loop.end
				printed = null
			}
		}
		return printed
	}

	/** `for x in …` and `… | while read x`: the values to go through, and where its `done` is. */
	private loopAt({ commands, start, scope }: { commands: ShellCommand[]; start: number; scope: Scope }) {
		const first = (command: ShellCommand) => command.words.map((word) => this.value({ word, scope }))
		const head = first(commands[start]!)
		const at = head.findIndex((word) => word === 'for' || word === 'while' || word === 'until')
		if (at < 0 || head.slice(0, at).some((word) => !KEYWORDS.has(word ?? ''))) return null
		let depth = 0
		let end = commands.length
		for (let i = start; i < commands.length; i++) {
			const words = first(commands[i]!)
			const lead = words.findIndex((word) => !KEYWORDS.has(word ?? '') || word === 'while' || word === 'until')
			if (/^(?:for|while|until|select)$/.test(words[lead] ?? '')) depth++
			else if (words[0] === 'done' && --depth === 0) {
				end = i
				break
			}
		}
		if (head[at] === 'for') {
			const name = head[at + 1] ?? '_'
			const isPlain = head[at + 2] === 'in'
			const words = commands[start]!.words.slice(at + 3)
			const values = words.map((word) => this.list({ word, scope }))
			const isKnown = isPlain && values.every((value) => value != null)
			return { names: [name], end, values: isKnown ? values.flatMap((value) => value!) : [null] }
		}
		const names = head.slice(at + 1).filter((word): word is string => word != null && /^[A-Za-z_]\w*$/.test(word))
		if (names[0] !== 'read') return { names: [], end, values: [null] }
		return { names: names.slice(1), end, values: names.length === 2 && scope.fed != null ? scope.fed : [null] }
	}

	/** One word's text, or null when only running it would tell. */
	private value({ word, scope }: { word: Word; scope: Scope }): string | null {
		let value = ''
		for (const piece of word) {
			if ('text' in piece) value += piece.text
			else {
				const known =
					'variable' in piece
						? scope.variables.get(piece.variable)
						: piece.expansion != null
							? this.expansion({ expansion: piece.expansion, scope })
							: this.printed({ script: piece.script, scope })?.join('\n')
				if (known == null) return null
				value += known
			}
		}
		return value === '~' || value.startsWith('~/') ? homedir() + value.slice(1) : value
	}

	/** `${name%.txt}`, `${name//a/b}` and the like. */
	private expansion({ expansion, scope }: { expansion: string; scope: Scope }): string | null {
		const [, name = '', operator = '', rest = ''] = /^(\w+)(%%|%|##|#|\/\/|\/|:-|:)(.*)$/s.exec(expansion) ?? []
		const value = scope.variables.get(name)
		if (operator === ':-' && value == null) return rest
		if (value == null || /[$`]/.test(rest)) return null
		if (operator === ':-') return value
		const source = patternOf({ glob: rest }).source.slice(1, -1)
		switch (operator) {
			case '%':
			case '%%': {
				const starts = [...Array(value.length + 1).keys()]
				const at = (operator === '%' ? starts.reverse() : starts).find((i) =>
					new RegExp(`^${source}$`, 's').test(value.slice(i)),
				)
				return at == null ? value : value.slice(0, at)
			}
			case '#':
			case '##': {
				const ends = [...Array(value.length + 1).keys()]
				const at = (operator === '#' ? ends : ends.reverse()).find((i) =>
					new RegExp(`^${source}$`, 's').test(value.slice(0, i)),
				)
				return at == null ? value : value.slice(at)
			}
			case '/':
			case '//': {
				const [from = '', to = ''] = rest.split(/(?<!\\)\/(.*)/s)
				const pattern = patternOf({ glob: from }).source.slice(1, -1)
				return value.replace(new RegExp(pattern, operator === '//' ? 'gs' : 's'), () => to)
			}
			default:
				return null
		}
	}

	/** What `$(…)` stands for, for the few commands that only work out names. */
	private printed({ script, scope }: { script: string | null; scope: Scope }): string[] | null {
		if (script == null || ++this.steps > MAX_STEPS) return null
		const { commands } = parseShell({ script })
		const command = commands.length === 1 ? commands[0]! : null
		const args = command?.words.map((word) => this.value({ word, scope })) ?? []
		if (args.length === 0 || args.some((arg) => arg == null)) return null
		const [name, one = '', two] = args as string[]
		if (name === 'basename' && args.length <= 3) {
			const base = basename(one)
			return [two != null && base.endsWith(two) && base !== two ? base.slice(0, -two.length) : base]
		}
		if (name === 'dirname' && args.length === 2) return [dirname(one)]
		if (name === 'pwd') return scope.cwd == null ? null : [scope.cwd]
		if (name === 'ls' || name === 'find' || name === 'echo') return this.listed({ words: command!.words, scope })
		return null
	}

	/** One word as the words the shell makes of it: globs, braces, and a list printed by `$(…)`. */
	private list({ word, scope }: { word: Word; scope: Scope }): string[] | null {
		const only = word.length === 1 ? word[0]! : null
		if (only != null && 'script' in only && only.script != null) return this.printed({ script: only.script, scope })
		const value = this.value({ word, scope })
		return value == null ? null : braces(value).flatMap((pattern) => globbed({ pattern, cwd: scope.cwd }))
	}

	/** What ls, find and echo print. */
	private listed({ words, scope }: { words: Word[]; scope: Scope }): string[] | null {
		const name = this.value({ word: words[0]!, scope })
		if (name === 'find') return this.find({ words: words.slice(1), scope })
		const args = words.slice(1).map((word) => this.list({ word, scope }))
		if (args.some((arg) => arg == null)) return null
		const all = args.flatMap((arg) => arg!)
		if (name === 'echo') return [all.filter((arg) => !/^-[neE]+$/.test(arg)).join(' ')]
		if (all.some((arg) => /^-\w*[lRF]/.test(arg))) return null
		const places = all.filter((arg) => !arg.startsWith('-'))
		const isWhole = all.includes('-d')
		return (places.length === 0 ? ['.'] : places).flatMap((place) => {
			const path = this.full({ path: place, scope })
			if (path == null) return []
			return isFolder(path) && !isWhole ? namesIn(path).filter((entry) => !entry.startsWith('.')) : [place]
		})
	}

	private full({ path, scope }: { path: string; scope: Scope }): string | null {
		if (path === '' || path.includes('\0') || (scope.cwd == null && !path.startsWith('/'))) return null
		return resolve(scope.cwd ?? '/', path)
	}

	private add({ path, isRemoved = false }: { path: string; isRemoved?: boolean }) {
		const { touched } = this
		if (/^\/dev(?:\/|$)/.test(path)) return
		if (touched.paths.size >= MAX_PATHS) {
			touched.programs.add('a command on very many files')
			return
		}
		touched.paths.add(path)
		if (isRemoved) touched.removed.add(path)
	}

	/** The files a word names; when that can't be told, notes who's hiding it and watches where it probably is. */
	private files({ word, scope, by }: { word: Word; scope: Scope; by: string }): string[] {
		const paths = this.list({ word, scope })?.map((path) => this.full({ path, scope }))
		if (paths != null && paths.every((path) => path != null)) return paths as string[]
		this.hides({ by, scope })
		const start = word[0]
		if (start != null && 'text' in start && start.text.includes('/')) {
			const folder = this.full({ path: start.text.slice(0, start.text.lastIndexOf('/') + 1), scope })
			if (folder != null) this.touched.watched.add(folder)
		}
		return []
	}

	private hides({ by, scope }: { by: string; scope: Scope }) {
		this.touched.programs.add(by)
		if (scope.cwd != null) this.touched.watched.add(scope.cwd)
	}

	/** Paths in a program's code or arguments that are there now, or could be what it writes. */
	private quoted({ code, scope }: { code: string; scope: Scope }) {
		for (const [, , value = ''] of code.matchAll(/(["'`])((?:\\.|(?!\1)[^\n])*)\1/g)) {
			const path = value.length > 1000 || !/[./]/.test(value) ? null : this.full({ path: value, scope })
			if (path != null && stateOf(path) != null && path !== scope.cwd) this.add({ path, isRemoved: true })
		}
	}

	private writes({ command, scope }: { command: ShellCommand; scope: Scope }) {
		for (const { word } of command.writes)
			for (const path of this.files({ word, scope, by: 'a command that writes a file' })) this.add({ path })
	}

	/** Reads one command, and returns what it prints when that's a list of names. */
	private command({ command, scope }: { command: ShellCommand; scope: Scope }): string[] | null {
		this.writes({ command, scope })
		return this.words({ words: command.words, input: command.input, scope })
	}

	private words({ words, input, scope }: { words: Word[]; input: string | null; scope: Scope }): string[] | null {
		let rest = words
		while (rest.length > 0) {
			const first = rest[0]![0]
			const assignment = first != null && 'text' in first ? /^([A-Za-z_]\w*)=/.exec(first.text) : null
			if (assignment != null && first != null && 'text' in first) {
				const word = [{ text: first.text.slice(assignment[0].length) }, ...rest[0]!.slice(1)]
				const value = this.value({ word, scope })
				if (value == null) scope.variables.delete(assignment[1]!)
				else scope.variables.set(assignment[1]!, value)
			} else if (!KEYWORDS.has(this.value({ word: rest[0]!, scope }) ?? '')) break
			rest = rest.slice(1)
		}
		if (rest.length === 0) return null
		const name = basename(this.value({ word: rest[0]!, scope }) ?? '')
		const words_ = rest.slice(1)
		const args = words_.map((word) => this.value({ word, scope }))
		const has = (pattern: RegExp) => args.some((arg) => arg != null && pattern.test(arg))
		if (name === '') {
			this.hides({ by: 'a command', scope })
			return null
		}

		if (Object.hasOwn(WRAPPERS, name)) {
			if (name === 'command' && /^-[vV]/.test(args[0] ?? '')) return null
			let i = 0
			let placeholder: string | null = null
			while (args[i]?.startsWith('-')) {
				if (name === 'xargs' && args[i]!.startsWith('-I'))
					placeholder = args[i]!.slice(2) || (args[i + 1] ?? null)
				i += WRAPPERS[name]!.includes(args[i]!) ? 2 : 1
			}
			if (name.endsWith('timeout')) i++
			const run = words_.slice(i)
			if (name !== 'xargs') return this.words({ words: run, input, scope })
			if (scope.fed == null) {
				if (!this.isReadOnly({ name: basename(this.value({ word: run[0] ?? [], scope }) ?? '') }))
					this.hides({ by: 'xargs', scope })
				return null
			}
			for (const group of placeholder == null ? [scope.fed] : scope.fed.map((item) => [item])) {
				const filled =
					placeholder == null
						? [...run, ...group.map(text)]
						: run.map((word) => this.filled({ word, mark: placeholder!, value: group[0]!, scope }))
				this.words({ words: filled, input: null, scope: inner(scope) })
			}
			return null
		}
		if (SHELLS.has(name) || name === 'eval' || name === 'source' || name === '.') {
			const flag = args.findIndex((arg) => arg != null && /^-[a-z]*c$/.test(arg))
			const file = args.find((arg) => arg == null || !arg.startsWith('-'))
			const script = name === 'eval' ? args.join(' ') : flag >= 0 ? args[flag + 1] : (input ?? null)
			if (name === 'eval' && args.includes(null)) this.hides({ by: 'eval', scope })
			else if (script != null) this.script({ script, scope: name === 'eval' ? scope : inner(scope) })
			else if (file === undefined || !this.scriptFile({ file, scope })) this.hides({ by: name, scope })
			return null
		}
		if (INTERPRETERS.test(name)) {
			const codes = args.filter((_, i) => /^(-[a-zA-Z]*[ecr]|--eval|--print|eval)$/.test(args[i - 1] ?? ''))
			const file = args.find((arg) => arg != null && !arg.startsWith('-') && !codes.includes(arg))
			const path = file == null || codes.length > 0 ? null : this.full({ path: file, scope })
			const code = [...codes, input, path == null ? null : this.textOf(path)].filter((part) => part != null)
			this.quoted({ code: code.join('\n'), scope })
			for (const [, , shell = ''] of code.join('\n').matchAll(/do shell script\s*(")((?:\\.|[^"])*)"/g))
				this.script({ script: shell.replace(/\\(.)/g, '$1'), scope: inner(scope) })
			this.named({ words: words_, scope })
			if (name === 'osascript') this.touched.elsewhere.add('apps')
			else this.hides({ by: name, scope })
			return null
		}
		if ((this.value({ word: rest[0]!, scope }) ?? '').includes('/')) {
			const file = this.value({ word: rest[0]!, scope })
			if (file != null && !/^(?:\/usr|\/bin|\/sbin|\/opt)\//.test(file)) {
				if (!this.scriptFile({ file, scope })) this.hides({ by: name, scope })
				this.named({ words: words_, scope })
				return null
			}
		}

		if (REMOVERS.has(name)) {
			for (const [i, word] of words_.entries())
				if (!args[i]?.startsWith('-'))
					for (const path of this.files({ word, scope, by: name })) this.add({ path, isRemoved: true })
			if (words_.length === 0 && scope.fed == null) this.hides({ by: name, scope })
			return null
		}
		switch (name) {
			case 'cd':
			case 'pushd': {
				const target = args.filter((arg) => arg == null || !arg.startsWith('-'))[0]
				if (target === undefined) scope.cwd = homedir()
				else scope.cwd = target === null ? null : this.full({ path: target, scope })
				return null
			}
			case 'export':
			case 'local':
			case 'declare':
			case 'readonly':
			case 'typeset':
				return this.words({ words: words_, input, scope })
			case 'mv':
			case 'gmv':
				this.move({ words: words_, args, scope })
				return null
			case 'mkdir':
			case 'touch':
			case 'tee':
			case 'truncate':
			case 'chmod':
			case 'chown':
			case 'chflags': {
				const files = words_.filter((_, i) => !args[i]?.startsWith('-') && !/^-[mrts]$/.test(args[i - 1] ?? ''))
				const isDeep = name.startsWith('ch') && has(/^-[a-zA-Z]*R/)
				for (const word of name.startsWith('ch') ? files.slice(1) : files)
					for (const path of this.files({ word, scope, by: name }))
						for (const file of [path, ...(isDeep ? walk({ folder: path, limit: MAX_PATHS }) : [])])
							this.add({ path: file })
				return null
			}
			case 'ls':
			case 'echo':
				return this.listed({ words: rest, scope })
			case 'find':
				return this.find({ words: words_, scope, isRun: true })
			case 'sed':
			case 'gsed':
				if (has(/^(?:-[a-zA-Z]*i|--in-place)/)) {
					this.named({ words: words_, scope, by: name })
					// `-i.bak` keeps the old file under that name.
					const suffix = args
						.map((arg) => /^(?:-[a-zA-Z]*i|--in-place=)(.+)$/.exec(arg ?? '')?.[1])
						.find(Boolean)
					if (suffix != null) for (const path of [...this.touched.paths]) this.add({ path: path + suffix })
				}
				return null
			case 'curl':
			case 'wget':
				this.download({ words: words_, args, scope })
				return null
			case 'git': {
				let i = 0
				let folder = scope.cwd
				while (args[i]?.startsWith('-')) {
					if (args[i] === '-C' && args[i + 1] != null) folder = this.full({ path: args[i + 1]!, scope })
					i += args[i] === '-C' || args[i] === '-c' ? 2 : 1
				}
				const action = args[i] ?? ''
				const after = { words: words_.slice(i + 1), args: args.slice(i + 1), scope: { ...scope, cwd: folder } }
				if (action === 'mv') this.move(after)
				else if (action === 'rm') this.named({ ...after, isRemoved: true })
				else if (action === 'clone') this.named(after)
				else if (!GIT_READS.has(action) && !GIT_KEEPS_FILES.has(action))
					this.hides({ by: 'git', scope: after.scope })
				return null
			}
			case 'head':
			case 'tail':
			case 'uniq':
			case 'grep':
				return scope.fed // the same names, or fewer
			case 'cat':
				return words_.length === 0 ? scope.fed : null
			case 'sort':
				if (has(/^(?:-[a-zA-Z]*o|--output)/)) this.named({ words: words_, scope })
				return scope.fed
			default:
				if (COPIERS.has(name)) this.copy({ name, words: words_, args, scope })
				else if (!this.isReadOnly({ name })) {
					this.named({ words: words_, scope })
					this.hides({ by: name, scope })
				}
				return null
		}
	}

	private isReadOnly({ name }: { name: string }) {
		return HARMLESS.has(name) || NO_FILES.has(name)
	}

	private filled({ word, mark, value, scope }: { word: Word; mark: string; value: string; scope: Scope }): Word {
		const known = this.value({ word, scope })
		return known == null ? word : text(known.replaceAll(mark, value))
	}

	private textOf(path: string): string | null {
		try {
			const state = statSync(path)
			return state.isFile() && state.size <= MAX_SCRIPT ? readFileSync(path, 'utf8') : null
		} catch {
			return null
		}
	}

	/** Reads a shell script it runs. False when that can't tell what it does. */
	private scriptFile({ file, scope }: { file: string | null; scope: Scope }): boolean {
		const path = file == null ? null : this.full({ path: file, scope })
		const script = path == null || this.reading.has(path) ? null : this.textOf(path)
		if (path == null || script == null || !/^(?:#!.*\b(?:ba|z|da|k)?sh\b|(?!#!)[\x20-\x7e\s])/.test(script))
			return false
		this.reading.add(path)
		this.script({ script, scope: inner(scope) })
		this.reading.delete(path)
		return true
	}

	/** Any argument that names a file, or could be the name of one it writes. */
	private named({
		words,
		scope,
		by,
		isRemoved = false,
	}: {
		words: Word[]
		scope: Scope
		/** Who hides it when a word can't be told. */
		by?: string
		isRemoved?: boolean
	}) {
		for (const word of words) {
			const values = this.list({ word, scope })
			if (values == null && by != null) this.files({ word, scope, by })
			for (const value of values ?? []) {
				const argument = value.startsWith('-') ? (/^--?[\w-]+=(.+)$/.exec(value)?.[1] ?? '') : value
				const path = argument === '' || argument.includes('://') ? null : this.full({ path: argument, scope })
				if (path == null || path === scope.cwd) continue
				const state = stateOf(path)
				const isOutput = state == null && /[/.]/.test(argument) && isFolder(dirname(path))
				// A folder it's merely given isn't about to be thrown away; what's in it is watched.
				if (state?.isDirectory() === true && !isRemoved) this.touched.watched.add(path)
				else if (state != null || isOutput) this.add({ path, isRemoved })
			}
		}
	}

	/** Splits the arguments of mv and cp into what and where to. */
	private fromTo({ words, args, scope, by }: { words: Word[]; args: (string | null)[]; scope: Scope; by: string }) {
		const target = args.findIndex((arg) => arg === '-t' || arg === '--target-directory')
		const files = words.filter((_, i) => !args[i]?.startsWith('-') && i !== target + (target < 0 ? 0 : 1))
		const last = target >= 0 ? words[target + 1] : files.pop()
		const to = last == null ? [] : this.files({ word: last, scope, by })
		return { from: files.flatMap((word) => this.files({ word, scope, by })), to: to.length === 1 ? to[0]! : null }
	}

	private move({ words, args, scope }: { words: Word[]; args: (string | null)[]; scope: Scope }) {
		const { from, to } = this.fromTo({ words, args, scope, by: 'mv' })
		for (const path of from) {
			this.add({ path })
			this.touched.watched.add(dirname(path))
			if (to == null) continue
			const place = isFolder(to) || from.length > 1 || this.isNewFolder(to) ? join(to, basename(path)) : to
			this.add({ path: place })
			if (place !== path) this.touched.pairs.push({ from: path, to: place })
		}
	}

	/** Made earlier in the same command (`mkdir d && mv a d`): not there yet, but it will be. */
	private isNewFolder(path: string): boolean {
		return (
			this.touched.paths.has(path) && stateOf(path) == null && !this.touched.pairs.some(({ to }) => to === path)
		)
	}

	private copy({ name, words, args, scope }: { name: string; words: Word[]; args: (string | null)[]; scope: Scope }) {
		if (name === 'rsync' && /^[^/]+:/.test(args.at(-1) ?? '')) return // to another computer
		const { from, to } = this.fromTo({ words, args, scope, by: name })
		if (to == null) return
		const sources = words.map((word) => this.value({ word, scope }))
		for (const path of from) {
			const isContents =
				name === 'ditto' ||
				sources.some((arg) => arg?.endsWith('/') && this.full({ path: arg, scope }) === path)
			const isInside = isFolder(to) || from.length > 1 || this.isNewFolder(to)
			const place = isInside && !(isContents && name !== 'cp') ? join(to, basename(path)) : to
			// Into a folder that's there: only what it writes over, or adds.
			if (isFolder(place) && isFolder(path))
				for (const file of walk({ folder: path, limit: MAX_PATHS })) {
					const copied = join(place, file.slice(path.length + sep.length))
					if (!isFolder(copied)) this.add({ path: copied })
				}
			else this.add({ path: place })
		}
	}

	private download({ words, args, scope }: { words: Word[]; args: (string | null)[]; scope: Scope }) {
		for (const [i, arg] of args.entries()) {
			const isOutput = /^(?:-[a-zA-Z]*o|--output|-[a-zA-Z]*O|--output-document)$/.test(args[i - 1] ?? '')
			if (isOutput && arg !== '-' && !/^https?:/.test(arg ?? ''))
				for (const path of this.files({ word: words[i]!, scope, by: 'a download' })) this.add({ path })
			const file = /^https?:\/\/[^/]+\/(?:.*\/)?([^/?#]+)/.exec(arg ?? '')?.[1]
			const path = file == null ? null : this.full({ path: file, scope })
			if (path != null) this.add({ path })
		}
	}

	/** What `find` finds, leaving out the tests that can't be told from names; with `isRun`, does what it says with it. */
	private find({ words, scope, isRun = false }: { words: Word[]; scope: Scope; isRun?: boolean }): string[] | null {
		const args = words.map((word) => this.value({ word, scope }))
		const start = args.findIndex((arg) => arg != null && /^[-(!]/.test(arg))
		const given = words.slice(0, start < 0 ? undefined : start).map((word) => this.list({ word, scope }))
		const option = (name: string) => args[args.indexOf(name) + 1] ?? ''
		const isKnown = given.every((roots) => roots != null) && scope.cwd != null
		const names = args.flatMap((arg, i) =>
			arg === '-name' || arg === '-iname'
				? [patternOf({ glob: args[i + 1] ?? '*', isAnyCase: arg === '-iname' })]
				: [],
		)
		const isEither = args.includes('-o') || args.includes('!') || args.includes('-not')
		const depth = args.includes('-maxdepth') ? Number(option('-maxdepth')) : Infinity
		const found: string[] = []
		for (const root of isKnown ? (given.length === 0 ? ['.'] : given.flatMap((roots) => roots!)) : []) {
			const folder = this.full({ path: root, scope })
			if (folder == null) continue
			for (const path of [folder, ...walk({ folder, limit: MAX_PATHS * 2, depth })]) {
				const isRightName = isEither
					? !args.includes('-o') || names.length === 0 || names.some((name) => name.test(basename(path)))
					: names.every((name) => name.test(basename(path)))
				const kind = args.includes('-type') && !isEither ? option('-type') : ''
				const state = stateOf(path)
				if (!isRightName || (kind === 'f' && !state?.isFile()) || (kind === 'd' && !state?.isDirectory()))
					continue
				found.push(path === folder ? root : join(root, path.slice(folder.length + 1)))
			}
		}
		if (!isRun) return isKnown ? found : null
		if (args.includes('-delete')) {
			if (!isKnown) this.hides({ by: 'find', scope })
			for (const path of found) this.add({ path: this.full({ path, scope })!, isRemoved: true })
		}
		for (const [i, arg] of args.entries()) {
			if (arg == null || !/^-(?:exec|execdir|ok|okdir)$/.test(arg)) continue
			const end = args.findIndex((other, j) => j > i && (other === ';' || other === '+'))
			const run = words.slice(i + 1, end < 0 ? undefined : end)
			if (this.isReadOnly({ name: basename(this.value({ word: run[0] ?? [], scope }) ?? '') })) continue
			if (!isKnown) this.hides({ by: 'find', scope })
			for (const path of found) {
				if (++this.steps > MAX_STEPS) {
					this.touched.programs.add('a command on very many files')
					break
				}
				const filled = run.map((word) => this.filled({ word, mark: '{}', value: path, scope }))
				this.words({ words: filled, input: null, scope: inner(scope) })
			}
		}
		return isKnown ? found : null
	}
}

/** Bol's own tools that work in apps, where nothing can be taken back. */
const IN_APPS =
	/^(?:left_click|double_click|triple_click|right_click|middle_click|left_click_drag|left_mouse_down|left_mouse_up|type|key|hold_key|computer_batch)$/

export function touchedBy({ name, input, cwd }: { name: string; input: unknown; cwd: string }): Touched {
	const touched: Touched = {
		paths: new Set(),
		removed: new Set(),
		pairs: [],
		watched: new Set(),
		programs: new Set(),
		elsewhere: new Set(),
	}
	const fields = (input ?? {}) as Record<string, unknown>
	const file = fields.file_path ?? fields.notebook_path
	if (/^(?:Write|Edit|MultiEdit|NotebookEdit)$/.test(name)) {
		if (typeof file === 'string') touched.paths.add(resolve(cwd, file))
		return touched
	}
	if (name === 'Bash' && typeof fields.command === 'string') {
		new ShellReader(touched).script({
			script: fields.command,
			scope: {
				cwd,
				variables: new Map([
					['HOME', homedir()],
					['PWD', cwd],
				]),
				fed: null,
			},
		})
		return touched
	}
	const [, server = '', tool = ''] = /^mcp__(.+?)__(.+)$/.exec(name) ?? []
	if (server === 'bol') {
		if (IN_APPS.test(tool)) touched.elsewhere.add('apps')
		if (tool === 'ask_codex' && fields.canEdit === true) touched.programs.add('Codex')
	} else if (server !== '' && !isClearlyRead({ tool })) {
		touched.elsewhere.add(/chrome|browser|playwright/i.test(server) ? 'apps' : 'services')
		// A connected service may work on files here, too.
		for (const value of Object.values(fields).flat())
			if (typeof value === 'string' && /^~?\//.test(value) && value.length < 1000) {
				const path = resolve(value.startsWith('~') ? homedir() + value.slice(1) : value)
				if (stateOf(path)?.isDirectory() !== true && isFolder(dirname(path))) touched.paths.add(path)
			}
	}
	return touched
}
