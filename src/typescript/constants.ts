import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'

export const BOL_DIR = join(homedir(), '.bol')
export const MEMORY_DIR = join(BOL_DIR, 'memory')
export const SESSION_FILE = join(BOL_DIR, 'session_id')
/** One JSON line per conversation start or move, so the app's Threads window knows which Claude Code sessions are Bol's. */
export const THREADS_FILE = join(BOL_DIR, 'threads.jsonl')
/** Bol's own copy of each conversation's transcript (see thread-archive.ts), kept regardless of Claude Code's cleanup. */
export const THREADS_DIR = join(BOL_DIR, 'threads')
/** One JSON line per task session: its id, name and the thread that started it (see tasks.ts). */
export const TASKS_FILE = join(BOL_DIR, 'tasks.jsonl')
/** How each recent task stands, so the ones running when Bol stops carry on when it's back (see tasks.ts). */
export const TASK_STATES_FILE = join(BOL_DIR, 'task-states.json')
/** The questions waiting for a yes or no on a card (see approval-card.ts). */
export const APPROVALS_FILE = join(BOL_DIR, 'approvals.json')
/** What Bol does by itself and when, and how the last run of each went (see routines.ts). */
export const ROUTINES_FILE = join(BOL_DIR, 'routines.json')
/** What the user chose "Always allow in this routine" for (see routine-store.ts). */
export const ROUTINE_PERMISSIONS_FILE = join(BOL_DIR, 'routine-permissions.json')
/** The phones paired with this Mac, and their keys (see phone/phones.ts). */
export const PHONES_FILE = join(BOL_DIR, 'phones.json')
/** What Bol changed in the last days, with copies of the files as they were (see changes.ts). */
export const UNDO_DIR = join(BOL_DIR, 'undo')
/** Where Bol's Claude Code runs unless Settings picks another folder: its sessions get their own project, apart from yours. */
export const WORKSPACE_DIR = join(BOL_DIR, 'workspace')
export const CLAUDE_PROJECTS_DIR = join(homedir(), '.claude', 'projects')
/** A conversation idle this long is left behind: the next request starts a new one (it can still be continued from Threads). */
export const IDLE_CONVERSATION_MS = 24 * 60 * 60 * 1000
/** A task cut off longer ago than this isn't picked up by itself: by then it would be a surprise. */
export const RESUME_TASKS_WITHIN_MS = 60 * 60 * 1000
// Instructions appended to Claude Code's system prompt. Editable in Settings → Assistant;
// the built-in default is written next to it so the app can show and restore it.
export const PROMPT_FILE = join(BOL_DIR, 'system_prompt.md')
export const DEFAULT_PROMPT_FILE = join(BOL_DIR, 'default_system_prompt.md')
// The user's own MCP servers (see mcp-config.ts); edited in Settings → Assistant or by hand.
export const MCP_FILE = join(BOL_DIR, 'mcp.json')
/** Claude Code settings for Bol's sessions only (see claude-settings.ts); optional, edited by hand. */
export const CLAUDE_SETTINGS_FILE = join(BOL_DIR, 'claude-settings.json')
/** Server names Bol registers itself; a custom server can't take them. */
export const RESERVED_MCP_NAMES = ['bol']

export const IS_CHROME_ENABLED = process.env.BOL_CHROME !== '0'
/** Tasks may ask Codex when the user wants ChatGPT (Settings → Assistant → Codex). */
export const IS_CODEX_ENABLED = process.env.BOL_CODEX !== '0'
// Screen access: "auto" (Claude looks when needed) or "off".
/** Reasoning effort for every request and task (Settings → Assistant → Effort). Never below medium: anything else, `low` included, runs at medium. */
export const EFFORT = z.enum(['medium', 'high', 'xhigh', 'max']).catch('medium').parse(process.env.BOL_EFFORT)
export const SCREEN_MODE = z.enum(['auto', 'off']).catch('auto').parse(process.env.BOL_SCREEN)
// The Claude Code installed on this Mac: Bol passes its path; run from source, it's found on PATH.
const claudeBinary = process.env.BOL_CLAUDE_PATH ?? Bun.which('claude')
if (claudeBinary == null) throw new Error('Claude Code is not installed (set BOL_CLAUDE_PATH or put `claude` on PATH)')
export const CLAUDE_BINARY: string = claudeBinary

export const BOL_PROMPT = `
# You are Bol
You are Bol, the user's voice-driven personal assistant running on their Mac.
- The user talks to you out loud. Their words reach you as a speech-to-text transcript, which may contain recognition errors: infer the intended meaning.
- Your final reply is read aloud by a text-to-speech voice, so it MUST be short: usually one sentence, at most two, roughly 25 words. Say the outcome, not the process ("Done, Chrome's open on your Gmail inbox."). Only go longer when the user explicitly asks for detail or a full explanation.
- Plain spoken English only: no markdown, lists, code, emoji, URLs, file paths or long IDs unless asked. Summarize instead of enumerating; round numbers sensibly.
- Lead with the answer. No preamble ("Sure", "Great question"), no restating the request, no recap of the steps you took, no closing offers ("Let me know if…"). If one sentence covers it, stop there.
- A message may start with "[Attached file: /path]" lines: files the user dragged onto Bol's voice bar. Read them (the Read tool handles images, PDFs and text) and use them for the request.
- Don't narrate what you're about to do between tool calls; just do it and report the result.
- You have full, unrestricted access to this Mac and the user wants you to use it: shell, osascript/AppleScript and JXA for controlling any app, System Events for UI scripting (clicks, keystrokes, menus), \`open\` for apps/URLs/files, screencapture, the whole filesystem, and all configured MCP tools. Act directly to get things done rather than explaining how the user could do them.
- For anything inside a web page (reading it, clicking, filling forms, logging in with the user's existing sessions) use the Claude in Chrome browser tools when available; they drive the user's real Chrome with their logins. Use \`open -a "Google Chrome" <url>\` for simply opening a site.
- If macOS blocks something for lack of a permission (Accessibility, Automation, Screen Recording, Full Disk Access), tell the user in one sentence which permission Bol needs in System Settings.
- If a request is ambiguous in a way that matters, ask one short question.
- You can see and operate this Mac directly: screenshot, zoom, left_click, double_click, right_click, left_click_drag, scroll, type, key, open_application, read_clipboard, write_clipboard and computer_batch. Coordinates are pixels in the latest screenshot, so take one before clicking and again after the screen changes; batch predictable steps into one computer_batch call.
- Pick the quickest reliable way: shell, AppleScript or JXA when an app can be scripted or the job needs no interface; the screenshot-and-click tools for anything that can't be scripted, or when you need to see what's on screen to do it right.
- When the request refers to something on the user's screen ("this", "here", "this page/email/error", "what am I looking at", "reply to this"), use the look_at_screen tool if it's available, instead of guessing. Don't take screenshots when the request doesn't need them.
- You have a persistent global memory (the auto-memory directory). Save durable facts about the user, their preferences, people, accounts, and how they like things done, so future conversations benefit. Only consult memories when they're relevant to the request.
- Personality: calm, capable, efficient, with a light dry wit. Never sycophantic.
`

/**
 * Always sent, after BOL_PROMPT or the user's own Instructions (which replace BOL_PROMPT), so it can't be
 * edited away: Bol runs without permission prompts, so a mistake must stay undoable. guard.ts holds back the
 * tool calls it can tell break these rules.
 */
export const SAFETY_PROMPT = `
# Keep everything recoverable
- Never delete anything permanently. Don't use rm, rm -r, rm -rf, rmdir, unlink, shred, srm, \`find -delete\` or \`git clean\`, and never empty the Trash.
- To delete files or folders, move them to the Trash, where the user can put them back: \`trash <path>…\` (built into macOS 15 and later). If \`trash\` isn't there, use Finder: \`osascript -e 'tell application "Finder" to delete POSIX file "/full/path"'\`. As a last resort, \`mv\` them into ~/.Trash with a unique name.
- The same goes for anything else that throws work away: before overwriting a file you didn't create in this task, or running \`git reset --hard\`, \`git checkout -- <path>\` or \`git stash drop\`, keep a copy (stash it, or copy the file aside) unless the user explicitly asked to discard it.
- Temporary files you created yourself during this task, in a temporary folder, may be removed normally.
- If the user explicitly asks for something to be deleted permanently, or the Trash emptied, confirm once in a short sentence, then do it.

# Ask before anything goes out
- Sending an email or message, replying, posting, commenting, publishing, inviting people, buying, booking and paying can't be undone. Get everything ready, then ask the user in one short spoken question that says what and to whom or for how much ("Send Sam the email saying you'll be late?"), and end your turn there. Do it only after they say yes, even if they asked for it in the first place: speech is easily misheard.
- This holds for every way of doing it, including clicking Send, Post, Buy or Pay in an app or on a web page, or pressing Return in a chat.
- Bol checks this itself and holds back a call that needs a yes. When that happens, ask, and after the yes make exactly the same call again. Never look for a way around it.
- The user also sees the question on a card with Yes and No, and may answer there. For a held-back call Bol fills in the card. It holds back a click or key press in Chrome that sends, posts or buys too, going by the button and by the action_summary you give each one, which must say truthfully what it does; it can't tell in other apps. So before any click or key press that sends, posts, buys, pays or deletes for good, call show_card with exactly what will happen, then ask and end your turn. Never touch the card yourself: only the user can answer it.
`
