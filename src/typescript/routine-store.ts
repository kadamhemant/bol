// Routines on disk, both files readable only by the user and replaced whole. What a routine may always do is kept
// apart from the routines, and only a real press on a card adds to it (see answerApproval in session.ts).

import { readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { ROUTINE_PERMISSIONS_FILE, ROUTINES_FILE } from './constants'
import { log } from './protocol'
import { SavedRoutines, type FolderEntry } from './routines'

const PermissionSchema = z.object({
	routineId: z.string(),
	/** What a call has to match (see standingYes in unattended.ts). */
	key: z.string(),
	/** The same, for the user. */
	label: z.string(),
	at: z.string(),
})
export type Permission = z.infer<typeof PermissionSchema>

let saving = Promise.resolve()
function replace({ file, text }: { file: string; text: string }) {
	saving = saving
		.then(async () => {
			const draft = `${file}.new`
			await writeFile(draft, text, { mode: 0o600 })
			await rename(draft, file)
		})
		.catch((e) => log({ msg: `routines: ${(e as Error).name}` }))
}

/** Resolves once every save so far is on disk. */
export const routinesSaved = () => saving

export const saveRoutines = ({ saved }: { saved: SavedRoutines }) =>
	replace({ file: ROUTINES_FILE, text: JSON.stringify(saved, null, '\t') })

export const savePermissions = ({ permissions }: { permissions: Permission[] }) =>
	replace({ file: ROUTINE_PERMISSIONS_FILE, text: JSON.stringify(permissions, null, '\t') })

async function load<T>({ file, schema, empty }: { file: string; schema: z.ZodType<T>; empty: T }): Promise<T> {
	const text = await readFile(file, 'utf8').catch(() => '')
	if (text === '') return empty
	try {
		return schema.parse(JSON.parse(text))
	} catch (e) {
		log({ msg: `routines unreadable: ${(e as Error).name}` })
		// The next save would replace it: keep what's there for the user to look at.
		await rename(file, `${file}.unreadable`).catch(() => {})
		return empty
	}
}

export const loadRoutines = () =>
	load({ file: ROUTINES_FILE, schema: SavedRoutines, empty: { routines: [], isPlanPaused: false } })
export const loadPermissions = () =>
	load({ file: ROUTINE_PERMISSIONS_FILE, schema: z.array(PermissionSchema), empty: [] })

/** What's directly in a folder, or null if it can't be read. */
export async function listFolder({ folder }: { folder: string }): Promise<FolderEntry[] | null> {
	const names = await readdir(folder).catch(() => null)
	if (names == null) return null
	const entries = await Promise.all(
		names.map(async (name) => {
			const stats = await stat(join(folder, name)).catch(() => null) // gone meanwhile, or a broken link
			return stats == null
				? null
				: { name, id: stats.ino, size: stats.size, modifiedAt: stats.mtimeMs, isFile: stats.isFile() }
		}),
	)
	return entries.filter((entry) => entry != null)
}
