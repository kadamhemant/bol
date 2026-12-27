# The phone relay

Passes encrypted messages between one Mac and its phones. What it can and can't see is in
[docs/phone-access.md](../docs/phone-access.md). It's separate from `website/` on purpose.

- `core.ts`: all of its logic, without anything of a platform's.
- `worker.ts`: the same on Cloudflare Workers, one Durable Object for each Mac.
- `local.ts`: the same under Bun, for this Mac only: `bun relay/local.ts 8788`.

## Putting it up

**These steps have not been tried.** Only `local.ts` has run; `worker.ts` is checked against stand-ins for Cloudflare's
parts. You need a Cloudflare account and its `wrangler` tool.

1. The relay, from this folder: `wrangler deploy`. Note its address and use it with `wss://`.
2. The page: `bun phone/build.ts`, then upload `build/phone` as a site of its own, on a different account or host from the
   relay if you can. It needs its own `https://` address, and passkeys belong to that address: moving the page means
   pairing again. Check that it sends the headers in `phone/_headers`.
3. On the Mac: Settings → Phone, enter both addresses and save.
4. Pair a phone, start a task and answer a card over mobile data. Remove the phone and see that it's refused.

Check in Cloudflare's dashboard that request logs are off for the relay: they would keep who connected and when.
