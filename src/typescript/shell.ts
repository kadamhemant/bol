// Reads a shell script the way the guard needs to (see guard.ts): which commands it runs, with which words.
// Not a shell: anything only known at run time is marked unknown, and the guard treats that as unsafe.

/** A piece of a word: known text, a variable, or something only running it would tell. */
type Piece =
	| { text: string }
	| { variable: string }
	/** `expansion`: what's inside a `${…}` that does more than name a variable. */
	| { script: string | null; expansion?: string }
export type Word = Piece[]

export type ShellCommand = {
	words: Word[]
	/** What comes before it: `&&` means it only runs if the previous command worked. */
	separator: string
	/** A heredoc or here-string fed to it. */
	input: string | null
	/** Files its output is written to (`> report.txt`). */
	writes: { word: Word; isAppend: boolean }[]
}

export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
export const INTERPRETERS = /^(python[\d.]*|node|bun|deno|ruby|perl|php|osascript|swift)$/
export const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time'])
/** Commands that run another one, with the options of theirs that take a value. */
export const WRAPPERS: Record<string, string[]> = {
	sudo: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U'],
	doas: ['-u', '-C'],
	env: ['-u', '-S', '-P'],
	command: [],
	builtin: [],
	exec: ['-a'],
	nohup: [],
	nice: ['-n'],
	caffeinate: ['-t', '-w'],
	timeout: ['-s', '-k'],
	gtimeout: ['-s', '-k'],
	stdbuf: ['-i', '-o', '-e'],
	xargs: ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-J', '-R', '-S'],
}

const VARIABLE = /^[A-Za-z_]\w*/

/** Index just past the `)` closing the `(` that ends at `start`, minding quotes. */
function endOfParens({ script, start }: { script: string; start: number }): number {
	let depth = 1
	for (let i = start; i < script.length; i++) {
		const c = script[i]
		if (c === '\\') i++
		else if (c === "'") {
			const end = script.indexOf("'", i + 1)
			if (end < 0) return script.length
			i = end
		} else if (c === '"') {
			for (i++; i < script.length && script[i] !== '"'; i++) if (script[i] === '\\') i++
		} else if (c === '(') depth++
		else if (c === ')' && --depth === 0) return i + 1
	}
	return script.length
}

export function parseShell({ script }: { script: string }): { commands: ShellCommand[]; nested: string[] } {
	const commands: ShellCommand[] = []
	const nested: string[] = []
	let word: Word | null = null
	let words: Word[] = []
	let input: string | null = null
	let separator = ''
	let writes: ShellCommand['writes'] = []
	let isAppend = false
	let next: 'word' | 'skip' | 'input' | 'write' = 'word'
	let heredocs: { delimiter: string; isIndented: boolean; isQuoted: boolean; owner: ShellCommand | null }[] = []
	let i = 0

	const add = (piece: Piece) => {
		word ??= []
		const last = word.at(-1)
		if ('text' in piece && last != null && 'text' in last) last.text += piece.text
		else word.push(piece)
	}
	const endWord = () => {
		if (word == null) return
		if (next === 'word') words.push(word)
		else if (next === 'write') writes.push({ word, isAppend })
		else if (next === 'input') input = word.map((p) => ('text' in p ? p.text : '')).join('')
		next = 'word'
		word = null
	}
	const endCommand = (by: string) => {
		endWord()
		if (words.length > 0 || writes.length > 0) {
			const command = { words, separator, input, writes }
			commands.push(command)
			for (const heredoc of heredocs) heredoc.owner ??= command
			separator = by
		} else if (by !== '\n') separator = by
		words = []
		writes = []
		input = null
	}
	/** At a `$` or a backtick: adds what it stands for and moves past it. */
	const expansion = () => {
		if (script[i] === '`') {
			let end = i + 1
			while (end < script.length && script[end] !== '`') end += script[end] === '\\' ? 2 : 1
			const inner = script.slice(i + 1, end)
			nested.push(inner)
			add({ script: inner })
			i = end + 1
		} else if (script.startsWith('$((', i)) {
			i = endOfParens({ script, start: i + 2 })
			add({ script: null })
		} else if (script.startsWith('$(', i)) {
			const end = endOfParens({ script, start: i + 2 })
			const inner = script.slice(i + 2, end - 1)
			nested.push(inner)
			add({ script: inner })
			i = end
		} else if (script.startsWith('${', i)) {
			const close = script.indexOf('}', i)
			const end = close < 0 ? script.length : close
			const name = script.slice(i + 2, end)
			add(VARIABLE.exec(name)?.[0] === name ? { variable: name } : { script: null, expansion: name })
			i = end + 1
		} else {
			const name = VARIABLE.exec(script.slice(i + 1))?.[0]
			if (name != null) {
				add({ variable: name })
				i += 1 + name.length
			} else if (/[\d@*#?$!-]/.test(script[i + 1] ?? '')) {
				add({ script: null })
				i += 2
			} else {
				add({ text: '$' })
				i++
			}
		}
	}

	while (i < script.length) {
		const c = script[i]!
		if (c === '\\') {
			if (script[i + 1] !== '\n') add({ text: script[i + 1] ?? '' })
			i += 2
		} else if (c === "'" || script.startsWith("$'", i)) {
			const start = c === "'" ? i + 1 : i + 2
			const close = script.indexOf("'", start)
			const end = close < 0 ? script.length : close
			add({ text: script.slice(start, end) })
			i = end + 1
		} else if (c === '"') {
			add({ text: '' })
			i++
			while (i < script.length && script[i] !== '"') {
				if (script[i] === '\\') {
					const escaped = script[i + 1] ?? ''
					add({ text: '"\\$`'.includes(escaped) ? escaped : escaped === '\n' ? '' : '\\' + escaped })
					i += 2
				} else if (script[i] === '$' || script[i] === '`') expansion()
				else add({ text: script[i++]! })
			}
			i++
		} else if (c === '$' || c === '`') expansion()
		else if (c === '#' && word == null) {
			while (i < script.length && script[i] !== '\n') i++
		} else if (c === '\n') {
			endCommand('\n')
			i++
			for (const { delimiter, isIndented, isQuoted, owner } of heredocs) {
				const body: string[] = []
				while (i < script.length) {
					const newline = script.indexOf('\n', i)
					const line = script.slice(i, newline < 0 ? undefined : newline)
					i = newline < 0 ? script.length : newline + 1
					if ((isIndented ? line.replace(/^\t+/, '') : line) === delimiter) break
					body.push(line)
				}
				if (owner != null) owner.input = body.join('\n')
				// Without quotes around the delimiter, the shell runs the $(…) inside.
				if (!isQuoted) nested.push(...parseShell({ script: `"${body.join('\n').replaceAll('"', '')}"` }).nested)
			}
			heredocs = []
		} else if (c === ' ' || c === '\t' || c === '\r') {
			endWord()
			i++
		} else if (script.startsWith('<<<', i)) {
			endWord()
			next = 'input'
			i += 3
		} else if (script.startsWith('<<', i)) {
			endWord()
			const match = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|([^\s;&|<>()]+))/.exec(script.slice(i))
			if (match == null) i += 2
			else {
				const delimiter = match[2] ?? match[3] ?? (match[4] ?? '').replaceAll('\\', '')
				heredocs.push({
					delimiter,
					isIndented: match[1] === '-',
					isQuoted: match[4] == null || match[4].includes('\\'),
					owner: null,
				})
				i += match[0].length
			}
		} else if (/^[<>]\(/.test(script.slice(i, i + 2))) {
			const end = endOfParens({ script, start: i + 2 })
			nested.push(script.slice(i + 2, end - 1))
			add({ script: null })
			i = end
		} else if (c === '>' || c === '<' || script.startsWith('&>', i)) {
			// The digits of `2>` aren't an argument.
			const last: Piece | undefined = (word as Word | null)?.at(-1)
			if (last != null && 'text' in last && /^\d+$/.test(last.text)) word = null
			endWord()
			const operator = /^(&>>?|>>|>\||>&|<&|<>|>|<)/.exec(script.slice(i))![0]
			i += operator.length
			isAppend = operator.endsWith('>>')
			// `2>&1` copies a stream; `>&file` writes one.
			const isCopy = /&$/.test(operator) && /^(\d+|-)/.test(script.slice(i))
			next = operator === '<' || operator === '<&' || isCopy ? 'skip' : 'write'
		} else if (/[;&|()]/.test(c)) {
			const operator = /^(&&|\|\||;;|\|&|.)/.exec(script.slice(i))![0]
			endCommand(operator)
			i += operator.length
		} else {
			add({ text: c })
			i++
		}
	}
	endCommand('')
	return { commands, nested }
}
