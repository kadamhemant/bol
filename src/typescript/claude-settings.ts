import { z } from 'zod'
import { CLAUDE_SETTINGS_FILE } from './constants'
import { log } from './protocol'

const claudeSettingsSchema = z.record(z.string(), z.unknown())

/**
 * The user's own Claude Code settings for Bol's sessions only (their other Claude Code sessions don't see them):
 * `deniedMcpServers`, `enabledPlugins` and `skillOverrides` leave out what a voice assistant doesn't need, so each
 * conversation starts smaller. No file, or one that isn't a JSON object, changes nothing.
 */
export async function loadClaudeSettings(): Promise<Record<string, unknown>> {
	const file = Bun.file(CLAUDE_SETTINGS_FILE)
	if (!(await file.exists())) return {}
	try {
		return claudeSettingsSchema.parse(await file.json())
	} catch (e) {
		log({ msg: `claude-settings.json ignored: ${e}` })
		return {}
	}
}
