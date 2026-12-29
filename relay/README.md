# The phone relay

Passes encrypted messages between one Mac and its phones. What it can and can't see is in
[docs/phone-access.md](../docs/phone-access.md). It's separate from `website/` on purpose.

- `core.ts`: all of its logic, without anything of a platform's.
- `worker.ts`: the same on Cloudflare Workers, one Durable Object for each Mac.
- `local.ts`: the same under Bun, for this Mac only: `bun relay/local.ts 8788`.

## Putting it up

You need a Cloudflare account. `bun install --config=../bunfig.toml` in this folder gets its `wrangler` tool. Tried on
28 December 2026. From the project's folder:

```sh
relay/node_modules/.bin/wrangler login --scopes account:read user:read workers_scripts:write
relay/node_modules/.bin/wrangler deploy -c relay/wrangler.jsonc
bun phone/build.ts && relay/node_modules/.bin/wrangler deploy -c phone/wrangler.jsonc
relay/node_modules/.bin/wrangler logout
```

1. The relay: note its address and use it with `wss://`. An account's first `workers.dev` address can take some minutes
   before `https` answers.
2. The page: on a different account or host from the relay if you can. Passkeys belong to its address: moving the page
   means pairing again. Check that it sends the headers in `phone/_headers`.
3. On the Mac: Settings → Phone, enter both addresses and save.
4. Pair a phone, start a task and answer a card over mobile data. Remove the phone and see that it's refused.

Both `wrangler.jsonc` files turn Cloudflare's request logs off: they would keep who connected and when. Check in its
dashboard that they stay off.
