# Bol

**Talk to your Mac. Claude does the work.** Press ⌘J, say what you need, and Claude Code does it on your
Mac, then tells you when it's done. Runs on your Claude subscription. [agentbol.com](https://agentbol.com)

## Install

1. Install [Claude Code](https://claude.com/claude-code) and sign in with Claude Pro or Max.
2. [Download Bol](https://agentbol.com/download), drag it to Applications, open it. Setup takes two minutes.
3. Press **⌘J** anywhere and talk.

macOS 14+, Apple silicon or Intel. Signed, notarized, and it updates itself when it's idle.

> [!WARNING]
> Bol runs Claude Code with **permission checks off**: it acts on your Mac without asking first. The exceptions are
> deleting for good, throwing away uncommitted work, and sending, posting or buying, which wait for your yes, said out
> loud or pressed on a card. Bol recognizes those in commands and connected services. In Chrome it also holds back clicks
> that look like Send, Post or Buy, but can miss some. For clicks in other apps, deleting on a web page, and scripts it
> runs from a file, it relies on Claude to ask.

> [!NOTE]
> Listening and plan usage use Anthropic endpoints that aren't public APIs (the ones behind Claude Code's
> `/voice` and `/usage`). If they break, Bol says so and can listen with OpenAI instead. Not affiliated
> with Anthropic.

## What it does

- **Talk:** ⌘J, speak, Enter to send, Esc to stop. Replies are spoken (Kokoro on your Mac, macOS, OpenAI or Noiz AI voices).
- **Type:** ⌥⇧J, or **Type to Bol…** in the menu, when you can't talk. Replies are shown, not spoken.
- **Yes or no:** before it sends, posts, buys or deletes for good, a card shows exactly what will happen, and you can
  change the wording first. Put it off and it waits in the menu, for up to a day.
- **Notifications:** when a task finishes, fails or needs you and you probably missed Bol saying so
  (Settings → General).
- **Work:** every Claude Code tool, MCP servers, Claude in Chrome, and its own computer use.
- **Models:** Claude Opus 5.6, Opus 5.5 or Fable 5.2 only, never below medium effort.
- **Tasks:** long jobs run in the background; Bol says what it started, how it's going
  (Settings → Voice → Task updates), and when they're done. If Bol restarts, they carry on.
  Longer ones show a progress bar ("3 of 5") in the menu, the voice bar and the Bol window, where you can open a
  task to see its checklist and everything it does.
- **Routines:** "Every weekday at 8, tell me my meetings and important email." "Remind me at 4 to call Sam." "When a PDF
  lands in Downloads, file it." Say it, and Bol does it by itself; add "only tell me if something matters" to hear less.
  Settings → Routines and the Bol window list each one, with its next run, last result, Run Now, Pause and Delete.
  - Bol has to be open and the Mac awake. A run missed by under two hours happens on waking; Bol tells you about older ones.
  - Nobody is watching a run, so it can do less: it reads and files things, but whatever it wants to send, change in a
    connected service, run as a program or open on an unfamiliar website waits on a card, and only a press on that card
    counts. **Always Allow in This Routine** skips the card next time; buying and deleting for good always ask.
  - One run at a time, 15 minutes apart, 24 a day. Routines wait when your Claude plan is 80% used (changeable), and one
    that fails three times in a row is paused.
- **Codex:** say "ask ChatGPT to review this project" and a task asks Codex, on your ChatGPT plan. Needs the Codex
  CLI, signed in with ChatGPT (Settings → Assistant → Codex). Read-only unless you ask for changes.
- **Selected text:** select text in any app, press ⌥⇧E and say "make this shorter", "translate to Hindi" or "reply
  saying yes". The result replaces it, and ⌘Z takes it back; a question gets an answer instead.
  - Bol reads the selection when you press the shortcut and at no other time, never in password fields, and leaves your
    clipboard as it was. If you've moved on meanwhile, it shows the result with Copy.
  - The text goes to a Claude session without any tools. If you ask for more than writing ("send this to Sam"), your
    conversation takes over, with the text marked as a quotation: nothing in it counts as your yes.
- **Dictation:** hold fn in any app, speak, let go to paste. Optional.
  - "Um" and "uh" are left out, on your Mac. **Polish** (off at first) has Claude fix the grammar too; after 2 seconds
    what you said is pasted as it is.
  - Teach Bol names in Settings → Dictation, or say "Priyanka is spelled P, R, I, Y, A, N, K, A".
- **Undo:** say "undo that", or pick Undo Changes on a finished task or in the menu. Bol lists what goes back, asks before
  replacing a file you've changed since, and says what it couldn't put back; an undo can be undone too. It covers files
  Bol edits, moves, renames or trashes, for 7 days and up to 2 GB of copies, kept in `~/.bol/undo` for you alone. It
  doesn't cover sent messages, purchases, websites, changes inside apps, files deleted for good, passwords and keys,
  files over 1 GB, or large files when the disk is nearly full. When a program hides which files it changed, Bol says so.
- **Your phone (off, and not finished):** follow tasks, start them and answer cards from a phone, with Face ID or a
  fingerprint for every Yes. It needs a relay and a page you put up yourself, has only been tried on one Mac, and has no
  notifications yet. [How it works and what it protects against](docs/phone-access.md).
- **Threads and memory:** every conversation and step, kept in `~/.bol`.

## Develop

```sh
./build.sh --install --run   # build, copy to /Applications, launch
./test.sh                    # type check, formatting, brain and Swift tests
```

Needs Bun and the Swift command-line tools. For permissions that survive rebuilds, create a code-signing
certificate named "Bol Local Signing" in Keychain Access (or set `BOL_LOCAL_IDENTITY`).

```
src/swift/        the menu-bar app (app, audio, speech-to-text, text-to-speech, hud, dictation, selection, routines, undo, phone, threads, settings…)
src/typescript/   the brain: Claude Agent SDK, compiled to one executable
phone/            the phone's page
relay/            passes encrypted messages between a Mac and its phones; for Cloudflare Workers, not deployed
docs/             how phone access works, and what it protects against
tests/            Swift Testing suites, and the brain's, relay's and phone line's tests
website/          agentbol.com and the update feed (latest.json), a Cloudflare Worker
assets/           app icon, entitlements, DMG window design
```

Speech-to-text and voice providers are plugins: one file each under `providers/`.

## Release

```sh
export BOL_SIGN_IDENTITY="Developer ID Application: <Name> (<TEAM ID>)"
./release.sh 0.2.0 5 "What's new."
```

Builds a universal app, signs and notarizes it and its DMG, uploads to R2 (`dl.agentbol.com`), and updates
the feed and `/download`. The build number must go up each time. One-time setup is at the top of the script.

## Contributing

Pull requests welcome. Run `./test.sh` first; commits use [Conventional Commits](https://www.conventionalcommits.org).

## License

[MIT](LICENSE). Claude is a trademark of Anthropic.
