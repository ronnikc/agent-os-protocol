# Agent Wallet relay

Connects an agent in a browser tab or on a phone, for example Claude or ChatGPT, to the Concordium Agent Wallet in the
owner's Chrome. An agent on the same computer does not need it.

```
agent app ──HTTPS, MCP, OAuth──▶ relay ◀──WebSocket, opened by the wallet── Agent Wallet
```

The relay passes messages on. The keys, the limits and the payment history stay in the wallet, and the wallet checks each
request itself. The owner approves each payment there, or allows automatic payments within limits.

With the Agent OS Wallet, an agent can also pay x402 services in USDC (`pay_x402`), on test networks for now. The relay then
passes on a signed payment that is good for one amount, one recipient and a few minutes. Other wallets refuse that tool.

**Status:** a public test relay runs at `https://relay.agent-os-protocol.com` (MCP address: `https://relay.agent-os-protocol.com/mcp`).
It serves Testnet and Mainnet. Real payments have been tested on Testnet only, with Claude Code and a scripted client. Claude and
ChatGPT in a browser are not tested yet.

## Try it on your computer

```bash
npm run agent-wallet-relay
```

1. Add `http://localhost:4804/mcp` to your agent app. For Claude Code:
   `claude mcp add --transport http agent-wallet http://localhost:4804/mcp`, then `claude mcp login agent-wallet`.
2. A page opens and shows a code.
3. In the wallet, select the robot icon, then **My agent is in a browser tab or on a phone**. Under **Use another relay** enter
   `http://localhost:4804`, and type the code.
4. Set the limits and approve the connection.

Apps in the cloud need a public HTTPS address.

## What it knows

| | |
| --- | --- |
| On disk | The public relay key of each wallet, the app it belongs to, dates, registered apps, hashes of access tokens |
| In memory, while a message passes | The request with its amount, account and merchant, and the answer of the wallet with its limits or a signed USDC payment |
| Never | Keys, seed phrases, passcodes |

Whoever runs a relay can read the messages that pass, and could change them or invent requests. The wallet shows what it
will really pay, so the owner must check the amount and the recipient. It warns about an account without a recent
payment, and it refuses everything above the limits. A relay cannot approve a payment or change a limit.

With automatic payments nobody checks each request. Someone who took over the relay could then ask for payments to the
accounts that the owner named, up to the limits.

## Rules

- A code has eight characters, works once and lasts five minutes. Ten wrong codes in ten minutes block an address.
- Only known addresses may receive access: `claude.ai`, `claude.com`, `chatgpt.com` and programs on the owner's own computer.
  See `callbacks` in `oauth.ts`.
- Access tokens last 15 minutes. A refresh token works once, and once more within a minute in case the answer got lost. If it
  is used again later, the connection ends.
- A connection ends when the owner revokes it, on the date the owner chose, or after 90 days without use.
- 120 requests a minute for each connection. The wallet itself takes 30 payment requests an hour.
- A wallet without a pairing may stay for 20 seconds, or for 16 minutes after it entered a code. Such wallets can use a quarter
  of the room, five for each address. IPv6 addresses count by their /56 network.
- If Chrome is closed, the agent gets `wallet_offline`. Requests are not kept for later.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `AGENT_WALLET_RELAY_ORIGIN` | `http://localhost:4804` | Public address, without a path. Wallets sign it, so it must be exact |
| `AGENT_WALLET_RELAY_HOST` | `127.0.0.1` | |
| `AGENT_WALLET_RELAY_PORT` | `4804` | |
| `AGENT_WALLET_RELAY_DB` | `~/.agent-wallet-relay/relay.sqlite` | |
| `AGENT_WALLET_RELAY_MAX_WALLETS` | `1000` | Wallets that can be connected at once |
| `AGENT_WALLET_RELAY_PROXY` | | `1` behind a reverse proxy, which must set `X-Forwarded-For` |

## Run it on a server

Run one process. Two processes would not see each other's wallets. The deployment workflow does not start the relay, and
that is on purpose. `deploy/apache-agent-wallet-relay.conf` is an example for Apache.

```bash
AGENT_WALLET_RELAY_ORIGIN=https://relay.agent-os-protocol.com AGENT_WALLET_RELAY_PROXY=1 AGENT_WALLET_RELAY_MAX_WALLETS=60 pm2 start npm --name agent-wallet-relay -- run agent-wallet-relay
```

After an update of the code, restart it with `pm2 restart agent-wallet-relay`. Wallets connect again on their own.

Apache 2.4 keeps one worker busy for each connected wallet. All sites of the server share these workers, so keep the maximum
well below `MaxRequestWorkers`, which is often 150. That is enough for a small test. For more wallets put a proxy in front that
is made for many open connections, such as nginx, HAProxy or Caddy, and test the load first.

`GET /health` answers `{"ok":true}`. It does not show the settings, so check these two as well:

- `GET /.well-known/oauth-protected-resource` must name the public address, not `localhost`.
- Apache often keeps all of `/.well-known/` for Let's Encrypt. The two `<Location>` blocks in the example pass on the sign-in
  addresses.

## Tests

```bash
npm run verify-agent-wallet-relay
```

It connects the official MCP client and scripted wallets, and tries forged keys, guessed, used and expired codes, stolen
tokens, foreign addresses and web pages, malformed requests, floods, and restarts. It also checks that no payment data
reaches the disk or the log.
