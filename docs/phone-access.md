# Phone access

See Bol's tasks, start new ones and answer cards from a phone. Off by default (Settings → Phone), and Bol connects
nowhere for it until it's on and you've entered two addresses of your own: a relay and the phone's page.

**State:** tested on one Mac, also through a relay on Cloudflare, with a software passkey standing in for Face ID. One
real phone has paired, started tasks and answered a card with Yes, which sent one email once (28 December 2026). No,
removal and mobile data haven't been checked on it. Nobody outside the project has reviewed its security. Have that done
before other people use it. Notifications to the phone are not built.

## The parts

| Part | Where | What it does |
| --- | --- | --- |
| The Mac's end | `src/typescript/phone/` | Connects out to the relay, checks everything a phone sends, keeps the pairings |
| The relay | `relay/` | Passes messages it can't read between one Mac and its phones |
| The page | `phone/` | What you open on the phone, a web page you can add to the Home Screen |
| Settings | `src/swift/phone/`, `phone-pane.swift` | On/off, addresses, the QR code, Allow, the list with Remove |

The Mac only connects out, so nothing on your network is opened. It has to be awake with Bol open.

## Pairing

1. The Mac makes a 32-byte secret and shows it in a QR code, after the `#` of the page's address, a part browsers don't
   send to the server. It works for one phone, for five minutes.
2. The phone and the Mac open an encrypted line with that secret. Both show six digits made from the line itself.
3. You compare them and click **Allow** with your own mouse. Bol can't press it (see `HandInput`).
4. The phone makes a passkey. The Mac keeps its public half.
5. Both derive a new secret from the line. The QR code's is thrown away, so a photo of the code is worth nothing later.

A pairing ends when you remove it, or after 30 days without the passkey being used. Changing the relay or the page's
address means pairing again.

## The line

Only standard primitives, from WebCrypto: P-256 ECDH, HKDF and HMAC with SHA-256, AES-256-GCM, and ECDSA for passkeys.

- Each connection makes fresh keys on both sides and mixes them with the shared secret and everything said so far. The
  phone commits to its key before it sees the Mac's, so nobody in the middle can aim for matching digits.
- Messages are numbered in each direction and the number is never sent. One that was changed, repeated, dropped or moved
  doesn't open, and the connection is over.
- Messages are padded, so their length says little.

## What a phone may do

- **Nothing until it's unlocked.** Each connection starts locked: no tasks, no cards, no requests until the passkey signs.
  It locks again after ten minutes without a request or an answer.
- **A Yes is a passkey signature with user verification**, over the exact text of that card, a number that works once and
  this connection. The Mac checks it, checks that the card still reads the same, and only then answers it as the card's
  own button would (`answerApproval`). `guard.ts` still decides what needs a yes, and a yes lets through that call once.
- **What needs a Yes:** the same as on the Mac. Clicks in Chrome that look like Send, Post or Buy are held back, going by
  the button's label and what Claude says the click does, so some can be missed. Clicks in other apps aren't held.
- **No** needs only an unlocked line. It can't let anything happen.
- There's no **Always allow** and no editing of a card's wording from a phone. A card over 200 KB is answered on the Mac.
- **A typed request is a new task**, never part of the conversation. "Yes" or "undo that" typed there is only text: it
  answers no card and undoes nothing. A command (`/clear`) or a file mention (`@path`) in it isn't acted on.

## Who can do what

| If someone has | They can | They can't |
| --- | --- | --- |
| **The relay** (or takes it over) | See when a phone and the Mac are connected, their IP addresses, the sizes of padded messages, random ids. Drop messages or cut you off | Read, change, repeat or reorder anything, pair a phone, answer a card. A phone you removed that the relay lets in is still refused by the Mac |
| **A pairing code** (a photo of the QR) | Within five minutes, and before your phone, try to pair | Get in without you clicking Allow while their digits differ from your phone's. Use it later, or read what your phone and Mac say |
| **Your phone, locked** | Nothing | |
| **Your phone, unlocked** | If the page was used in the last ten minutes: see tasks and cards, start tasks, say No. **Those tasks run on the Mac with Claude Code's permission checks off**; only what `guard.ts` holds back needs a yes | Approve a card, or unlock the page again, without your face, fingerprint **or the phone's passcode**, which phones accept instead |
| **Your phone and its passcode** | Everything you can from the phone | Allow anything for always. Remove the phone on the Mac and it's out at once |
| **The page's server** | **Everything the phone can.** Whoever serves the page can change what it does: show you one card and have you sign another | |
| **A program running as you on the Mac** | Read or change `~/.bol`, the pairings included. It could already do whatever a card asks about | |

So: serve the page yourself, and apart from the relay. If you lose a phone, remove it in Settings → Phone.

Claude itself is kept from `~/.bol/phones.json`, for reading and writing, by the same rule as Bol's other records. That
rule stops an ordinary command that names the file, not a program written to get around it.

## What's kept where

- **Mac:** `~/.bol/phones.json`, readable only by you: each pairing's name, secret and public key, and when it was last
  used. The log says that a phone connected or a card was answered, never what was said.
- **Phone:** the pairing's key in the browser's storage, which the page can use but not read back.
- **Relay:** the SHA-256 of random tokens, and until when a pairing code works. No messages and no logs.

## Try it on one Mac

```sh
bun relay/local.ts 8788                # the relay, for this Mac only
bun phone/build.ts --serve 8787        # the page, at http://localhost:8787
```

In Settings → Phone, enter `ws://127.0.0.1:8788` and `http://localhost:8787`. Unencrypted addresses are only taken for
this Mac itself. Press Pair a Phone and open the code's link in a browser on the same Mac.

`tests/typescript/phone.test.ts` and `relay.test.ts` run the attacks above against the real parts.

## Not built or not known

- **Notifications.** Web Push needs Apple's or Google's live service, so it couldn't be tried on one Mac. Without it, you
  see a card only when you open the page.
- **The Home Screen on an iPhone.** An app added there may not share what Safari stored, so the page offers to copy the
  pairing link and paste it in the added app. That hasn't been tried on a phone.
- **Passkeys may sync** through iCloud Keychain or Google. A synced passkey alone doesn't get in: the pairing's key stays
  in the browser that paired.
