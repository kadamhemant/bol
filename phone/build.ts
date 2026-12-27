// Puts the phone's page together in build/phone. Usage: bun phone/build.ts
// With `--serve [port]` it's also served, to this Mac only, at http://localhost:<port>.

import { cp, mkdir } from 'node:fs/promises'
import { join } from 'node:path'

const OUT = join(import.meta.dir, '../build/phone')
const FILES = ['index.html', 'styles.css', 'manifest.webmanifest', 'icon.png', '_headers']

export async function buildPage({ out = OUT }: { out?: string } = {}) {
	await mkdir(out, { recursive: true })
	const result = await Bun.build({ entrypoints: [join(import.meta.dir, 'page.ts')], outdir: out, target: 'browser' })
	if (!result.success) throw new AggregateError(result.logs, 'the page didn’t build')
	await Promise.all(FILES.map((file) => cp(join(import.meta.dir, file), join(out, file))))
	return out
}

export function servePage({ out, port }: { out: string; port: number }) {
	return Bun.serve({
		hostname: '127.0.0.1',
		port,
		async fetch(request) {
			const name = new URL(request.url).pathname.slice(1) || 'index.html'
			if (name !== 'page.js' && !FILES.includes(name)) return new Response('Not found', { status: 404 })
			return new Response(Bun.file(join(out, name)), { headers: { 'Cache-Control': 'no-cache' } })
		},
	})
}

if (import.meta.main) {
	const out = await buildPage()
	const at = process.argv.indexOf('--serve')
	if (at < 0) console.log(`phone page: ${out}`)
	else
		console.log(
			`phone page: http://localhost:${servePage({ out, port: Number(process.argv[at + 1] ?? 8787) }).port}/`,
		)
}
