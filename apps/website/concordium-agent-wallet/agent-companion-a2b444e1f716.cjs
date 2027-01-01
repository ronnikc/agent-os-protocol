#!/usr/bin/env node
"use strict";
var __getOwnPropNames = Object.getOwnPropertyNames;
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};

// agent-companion/policy.cjs
var require_policy = __commonJS({
  "agent-companion/policy.cjs"(exports2, module2) {
    "use strict";
    var { randomUUID } = require("node:crypto");
    var assets = Object.freeze({ CCD: 6, DEMO: 2 });
    var maximum = 18446744073709551615n;
    var day = (now) => new Date(now).toISOString().slice(0, 10);
    function requireThat(test, code) {
      if (!test)
        throw new Error(code);
    }
    function fields(value, keys) {
      requireThat(
        value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)),
        "invalid_input"
      );
    }
    function units(value) {
      requireThat(
        typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value) && BigInt(value) <= maximum,
        "invalid_units"
      );
      return BigInt(value);
    }
    function assetKey(asset) {
      requireThat(typeof asset === "string" && Object.hasOwn(assets, asset), "unsupported_asset");
      return asset;
    }
    function merchantOrigin(value) {
      requireThat(
        typeof value === "string" && value.length < 256 && /^https:\/\/[a-z0-9.-]+$/.test(value),
        "invalid_merchant"
      );
      const uri = new URL(value);
      requireThat(
        uri.origin === value && uri.hostname.includes(".") && !uri.hostname.endsWith(".local") && !/^[0-9.]+$/.test(uri.hostname),
        "invalid_merchant"
      );
      return value;
    }
    function policy(p) {
      fields(p, ["assets", "automatic", "merchants", "expires"]);
      fields(p.assets, Object.keys(assets));
      requireThat(
        typeof p.automatic === "boolean" && Number.isSafeInteger(p.expires) && p.expires >= 0,
        "invalid_policy"
      );
      requireThat(
        p.merchants === null || Array.isArray(p.merchants) && p.merchants.length > 0 && p.merchants.length <= 32,
        "invalid_merchant"
      );
      p.merchants?.forEach(merchantOrigin);
      for (const caps of Object.values(p.assets)) {
        fields(caps, ["per", "daily", "total", "count"]);
        const { per, daily, total, count } = caps;
        requireThat(
          units(per) <= units(daily) && units(daily) <= units(total) && Number.isSafeInteger(count) && count >= 0 && count <= 1e4,
          "invalid_caps"
        );
      }
      return structuredClone(p);
    }
    function empty() {
      return { version: 1, epoch: 0, last: 0, grant: null, orders: {}, accounts: {} };
    }
    function configure(state, input, now) {
      fields(input, ["owner", "token", "payer", "client", "fresh", "rules"]);
      for (const key2 of ["owner", "payer", "client"])
        requireThat(typeof input[key2] === "string" && /^[A-Za-z0-9:_-]{6,150}$/.test(input[key2]), "invalid_subject");
      requireThat(
        typeof input.fresh === "boolean" && input.owner !== input.payer && units(input.token) > 0n,
        "invalid_subject"
      );
      const rules = policy(input.rules);
      requireThat(!rules.automatic || input.fresh, "review_only");
      requireThat(!rules.expires || rules.expires > now, "expired");
      requireThat(
        !state.grant || state.grant.owner === input.owner && state.grant.token === input.token && state.grant.payer === input.payer && state.grant.client === input.client,
        "revoke_first"
      );
      stop(state);
      const key = "payer:" + input.payer;
      state.accounts[key] ??= Object.fromEntries(
        Object.keys(assets).map((a) => [a, { spent: "0", today: "0", count: 0, date: day(now), balance: "0" }])
      );
      state.grant = { ...input, rules, paused: false };
    }
    function stop(state) {
      state.epoch += 1;
      for (const o of Object.values(state.orders))
        if (o.status === "pending")
          o.status = "cancelled";
      if (state.grant)
        state.grant.paused = true;
    }
    function ledger(state) {
      return state.grant ? state.accounts["payer:" + state.grant.payer] : null;
    }
    function validateOrder(args) {
      fields(args, ["order", "origin", "asset", "amount"]);
      requireThat(typeof args.order === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(args.order), "invalid_order");
      merchantOrigin(args.origin);
      assetKey(args.asset);
      requireThat(units(args.amount) > 0n, "invalid_units");
    }
    function assess(state, o, now, session) {
      const grant = state.grant;
      requireThat(grant && !grant.paused && o.epoch === state.epoch, "inactive");
      requireThat(now >= state.last && now < o.expires && (!grant.rules.expires || now < grant.rules.expires), "expired");
      requireThat(grant.rules.merchants === null || grant.rules.merchants.includes(o.origin), "merchant_blocked");
      requireThat(
        !Object.values(state.orders).some((x) => x.payer === grant.payer && x.status === "held"),
        "settlement_unknown"
      );
      const cap = grant.rules.assets[o.asset];
      const value = units(o.amount);
      const book = ledger(state)[o.asset];
      const today = day(now) === book.date;
      requireThat(
        value <= units(cap.per) && value + units(book.spent) <= units(cap.total) && value + (today ? units(book.today) : 0n) <= units(cap.daily) && (today ? book.count : 0) < cap.count,
        "over_limit"
      );
      requireThat(value <= units(book.balance), "insufficient_balance");
      if (session)
        requireThat(
          session.epoch === state.epoch && (!session.until || session.until > now) && value <= units(session.remaining[o.asset]),
          "session_limit"
        );
    }
    function propose(state, args, now, session) {
      validateOrder(args);
      const grant = state.grant;
      requireThat(grant && !grant.paused, "inactive");
      const existing = Object.values(state.orders).find((x) => x.order === args.order && x.payer === grant.payer);
      if (existing) {
        requireThat(
          existing.client === grant.client && existing.origin === args.origin && existing.asset === args.asset && existing.amount === args.amount,
          "order_conflict"
        );
        return { order: existing, replay: true };
      }
      requireThat(Object.keys(state.orders).length < 5e3, "journal_full");
      const o = {
        ...args,
        id: randomUUID(),
        epoch: state.epoch,
        payer: grant.payer,
        client: grant.client,
        expires: now + 12e4,
        status: "pending"
      };
      assess(state, o, now, session);
      requireThat(
        !Object.values(state.orders).some((x) => x.payer === grant.payer && x.status === "pending" && x.expires > now),
        "review_pending"
      );
      state.orders[o.id] = o;
      return { order: o, replay: false };
    }
    function reserve(state, o, now, session) {
      requireThat(o.status === "pending", "already_handled");
      assess(state, o, now, session);
      const book = ledger(state)[o.asset];
      const cost = units(o.amount);
      if (book.date !== day(now)) {
        book.date = day(now);
        book.today = "0";
        book.count = 0;
      }
      book.today = String(units(book.today) + cost);
      book.spent = String(units(book.spent) + cost);
      book.balance = String(units(book.balance) - cost);
      book.count += 1;
      if (session)
        session.remaining[o.asset] = String(units(session.remaining[o.asset]) - cost);
      o.status = "held";
    }
    module2.exports = {
      empty,
      configure,
      stop,
      policy,
      merchantOrigin,
      units,
      ledger,
      propose,
      reserve,
      assetKey,
      requireThat,
      fields,
      assets,
      day
    };
  }
});

// agent-companion/runtime.cjs
var require_runtime = __commonJS({
  "agent-companion/runtime.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var os = require("node:os");
    var path = require("node:path");
    var net = require("node:net");
    var crypto = require("node:crypto");
    var { spawn } = require("node:child_process");
    var { requireThat } = require_policy();
    var windows = process.platform === "win32";
    var limit = 32768;
    function base58(bytes) {
      const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
      let value = BigInt("0x" + bytes.toString("hex")), output = "";
      while (value) {
        output = alphabet[Number(value % 58n)] + output;
        value /= 58n;
      }
      return output;
    }
    function runtime({
      directory,
      pipeName,
      name,
      description,
      server: serverInfo,
      instructions,
      banner,
      tools,
      service,
      host,
      entry,
      hints = {}
    }) {
      const home = path.join(os.homedir(), directory);
      const pipe = windows ? "\\\\.\\pipe\\" + pipeName + "-" + crypto.createHash("sha256").update(home).digest("hex").slice(0, 24) : path.join(home, "agent.sock");
      const keyPath = path.join(home, "client.pem");
      function identity() {
        const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath));
        const publicKey = crypto.createPublicKey(privateKey);
        const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
        return { privateKey, publicKey, did: "did:key:z" + base58(Buffer.concat([Buffer.from([237, 1]), raw])) };
      }
      function safeError(error) {
        return /^[a-z_]{1,48}$/.test(error.message) ? error.message : "companion_unavailable";
      }
      function journal() {
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(path.join(home, "orders.sqlite"));
        db.exec(
          "PRAGMA busy_timeout=2000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY, value TEXT NOT NULL)"
        );
        const read = db.prepare("SELECT value FROM journal WHERE id=1");
        const write = db.prepare("INSERT OR REPLACE INTO journal VALUES (1,?)");
        return {
          exclusive: true,
          load: () => JSON.parse(read.get()?.value || "null"),
          save: (s) => write.run(JSON.stringify(s))
        };
      }
      function start(open = journal) {
        if (!windows)
          process.umask(63);
        fs.mkdirSync(home, { recursive: true, mode: 448 });
        const stats = fs.lstatSync(home);
        requireThat(
          stats.isDirectory() && (windows || !(stats.mode & 63) && stats.uid === process.getuid()),
          "private_directory_required"
        );
        if (!fs.existsSync(keyPath)) {
          const key = crypto.generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" });
          fs.writeFileSync(keyPath, key, { flag: "wx", mode: 384 });
        }
        const { publicKey, did } = identity();
        let store;
        try {
          store = open();
        } catch {
          throw new Error("already_running");
        }
        if (store.exclusive && !windows)
          fs.rmSync(pipe, { force: true });
        const server = net.createServer();
        server.on("error", () => {
          console.error("Local service unavailable or already running.");
          process.exitCode = 1;
        });
        server.listen(pipe, () => {
          const shutdown = () => server.close(() => process.exit(0));
          process.once("SIGTERM", shutdown);
          process.once("SIGINT", shutdown);
          const app = service({ client: did, load: store.load, save: store.save });
          console.error(banner + (app.pin ? " Enter this once in the wallet within five minutes: " + app.pin : ""));
          console.error("Local MCP client: " + did);
          console.error("Press Ctrl+C to stop all sessions.");
          server.on("connection", (socket) => {
            socket.setTimeout(1e4, () => socket.destroy());
            socket.on("error", () => socket.destroy());
            const nonce = crypto.randomBytes(32).toString("hex");
            socket.write(nonce + "\n");
            let input = "", used = false;
            socket.setEncoding("utf8");
            socket.on("data", async (chunk) => {
              if (used)
                return;
              input += chunk;
              if (input.length > limit) {
                socket.destroy();
                return;
              }
              if (!input.includes("\n"))
                return;
              used = true;
              try {
                const { request, proof } = JSON.parse(input);
                if (request.role === "agent") {
                  requireThat(
                    crypto.verify(
                      null,
                      Buffer.from(nonce + JSON.stringify(request)),
                      publicKey,
                      Buffer.from(proof, "base64")
                    ),
                    "invalid_client"
                  );
                }
                if (entry && request.role === "agent" && request.op === "shutdown") {
                  socket.end(JSON.stringify({ result: {} }), shutdown);
                  return;
                }
                const result = await app.dispatch(request);
                socket.end(JSON.stringify({ result }));
              } catch (e) {
                socket.end(JSON.stringify({ error: safeError(e) }));
              }
            });
          });
        });
      }
      function connect(request) {
        return new Promise((resolve, reject) => {
          const socket = net.connect(pipe);
          socket.setEncoding("utf8");
          socket.setTimeout(2e4, () => socket.destroy(new Error("timeout")));
          let input = "", sent = false;
          socket.on("error", reject);
          socket.on("data", (chunk) => {
            input += chunk;
            if (input.length > 128 * 1024) {
              socket.destroy(new Error("response_limit"));
              return;
            }
            if (!sent && input.includes("\n")) {
              try {
                const nonce = input.trim();
                requireThat(/^[a-f0-9]{64}$/.test(nonce), "invalid_challenge");
                sent = true;
                input = "";
                const proof = request.role === "agent" ? crypto.sign(null, Buffer.from(nonce + JSON.stringify(request)), identity().privateKey).toString("base64") : void 0;
                socket.write(JSON.stringify({ request, proof }) + "\n");
              } catch (e) {
                socket.destroy(e);
              }
            }
          });
          socket.on("end", () => {
            try {
              resolve(JSON.parse(input));
            } catch {
              reject(new Error("companion_unavailable"));
            }
          });
        });
      }
      async function call(request) {
        const offline = (e) => ["ENOENT", "ECONNREFUSED"].includes(e.code);
        try {
          return await connect(request);
        } catch (e) {
          if (!entry || !offline(e))
            throw e;
        }
        const log = fs.openSync(path.join(home, "companion.log"), "a", 384);
        spawn(process.execPath, [entry, "start"], {
          cwd: home,
          detached: true,
          stdio: ["ignore", "ignore", log],
          windowsHide: true
        }).unref();
        fs.closeSync(log);
        for (let i = 0; ; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          try {
            return await connect(request);
          } catch (e) {
            if (i >= 80 || !offline(e))
              throw e;
          }
        }
      }
      async function mcp() {
        let active = false, initialized = false;
        const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
        async function line(raw) {
          let id = null;
          try {
            const msg = JSON.parse(raw);
            id = msg.id ?? null;
            const { method, params } = msg;
            requireThat(msg.jsonrpc === "2.0" && typeof method === "string", "invalid_request");
            if (id === null) {
              if (method === "notifications/initialized" && initialized)
                active = true;
              return;
            }
            const ok = (result) => out({ jsonrpc: "2.0", id, result });
            if (method === "ping")
              return ok({});
            if (method === "initialize" && !initialized) {
              initialized = true;
              const supported = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
              return ok({
                protocolVersion: supported.includes(params?.protocolVersion) ? params.protocolVersion : supported.at(-1),
                serverInfo,
                capabilities: { tools: {} },
                instructions
              });
            }
            requireThat(active, "initialize_first");
            if (method === "tools/list")
              return ok({ tools });
            if (method !== "tools/call")
              return out({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method" } });
            requireThat(
              tools.some((t) => t.name === params?.name),
              "unknown_tool"
            );
            try {
              const { result, error } = await call({ role: "agent", op: params.name, args: params.arguments });
              return ok({
                isError: Boolean(error),
                content: [
                  { type: "text", text: JSON.stringify(error ? { error, hint: hints[error] } : result) }
                ]
              });
            } catch {
              return ok({ isError: true, content: [{ type: "text", text: "Local companion unavailable" }] });
            }
          } catch (e) {
            out({
              jsonrpc: "2.0",
              id,
              error: { code: e instanceof SyntaxError ? -32700 : -32602, message: safeError(e) }
            });
          }
        }
        let pending = "";
        process.stdin.setEncoding("utf8");
        for await (const chunk of process.stdin) {
          pending += chunk;
          let i = pending.indexOf("\n");
          while (i >= 0) {
            requireThat(i <= limit, "message_limit");
            await line(pending.slice(0, i));
            pending = pending.slice(i + 1);
            i = pending.indexOf("\n");
          }
          requireThat(pending.length <= limit, "message_limit");
        }
      }
      async function native(origin) {
        requireThat(/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin), "invalid_origin");
        let data = Buffer.alloc(0);
        for await (const chunk of process.stdin) {
          data = Buffer.concat([data, chunk]);
          while (data.length >= 4 && data.length >= data.readUInt32LE() + 4) {
            const size = data.readUInt32LE();
            requireThat(size <= limit, "invalid_frame");
            const frame = data.subarray(4, size + 4);
            data = data.subarray(size + 4);
            let response;
            try {
              const { op, args, auth } = JSON.parse(frame.toString("utf8"));
              response = await call({ role: "wallet", op, args, auth });
            } catch {
              response = { error: "companion_unavailable" };
            }
            const payload = Buffer.from(JSON.stringify(response)), prefix = Buffer.alloc(4);
            prefix.writeUInt32LE(payload.length);
            process.stdout.write(Buffer.concat([prefix, payload]));
          }
          requireThat(data.length < 4 || data.readUInt32LE() <= limit, "invalid_frame");
        }
      }
      async function main(mode, arg) {
        if (!windows)
          process.umask(63);
        if (mode === "start")
          return start();
        if (mode === "mcp")
          return mcp();
        if (mode === "manifest") {
          requireThat(/^[a-p]{32}$/.test(arg), "invalid_id");
          console.log(
            JSON.stringify(
              {
                name,
                description,
                path: host,
                type: "stdio",
                allowed_origins: ["chrome-extension://" + arg + "/"]
              },
              null,
              2
            )
          );
          return;
        }
        return native(mode);
      }
      function run() {
        main(...process.argv.slice(2)).catch((e) => {
          console.error(safeError(e));
          process.exitCode = 1;
        });
      }
      return { start, main, run, call, connect, home };
    }
    module2.exports = { runtime };
  }
});

// agent-companion/live-policy.cjs
var require_live_policy = __commonJS({
  "agent-companion/live-policy.cjs"(exports2, module2) {
    "use strict";
    var { Buffer: Buffer2 } = require("node:buffer");
    var { randomUUID, createHash } = require("node:crypto");
    var { requireThat, fields, units, day, merchantOrigin } = require_policy();
    var networks = Object.freeze({
      "9dd9ca4d19e9393877d2c44b70f89acbfc0883c2243e5eeaecc0d1cd0503f478": "mainnet",
      "4221332d34e1694168c2a0c0b3fd0f273809612cb13d000d5c2e00e85f50f796": "testnet"
    });
    var alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    var reviewTime = 6e5;
    var dayTime = 864e5;
    var longestAutomatic = 31 * dayTime;
    var fullJournal = 5e3;
    function address(value) {
      requireThat(typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value), "invalid_address");
      let n = 0n;
      for (const c of value)
        n = n * 58n + BigInt(alphabet.indexOf(c));
      const hex = n.toString(16).padStart(74, "0");
      requireThat(hex.length === 74 && hex.startsWith("01"), "invalid_address");
      const bytes = Buffer2.from(hex, "hex");
      const twice = createHash("sha256").update(createHash("sha256").update(bytes.subarray(0, 33)).digest()).digest();
      requireThat(twice.subarray(0, 4).equals(bytes.subarray(33)), "invalid_address");
      return hex.slice(2, 66);
    }
    var sameAccount = (a, b) => address(a).slice(0, 58) === address(b).slice(0, 58);
    function checkRules(input, now) {
      requireThat(input && typeof input === "object", "invalid_policy");
      const { automatic = false, ...rules } = input;
      fields(rules, ["assets", "recipients", "expires"]);
      requireThat(typeof automatic === "boolean", "invalid_policy");
      requireThat(!automatic || rules.expires > now && rules.expires <= now + longestAutomatic, "invalid_automatic");
      requireThat(Number.isSafeInteger(rules.expires) && (rules.expires === 0 || rules.expires > now), "invalid_policy");
      requireThat(
        rules.recipients === null || Array.isArray(rules.recipients) && rules.recipients.length > 0 && rules.recipients.length <= 32,
        "invalid_recipients"
      );
      rules.recipients?.forEach(address);
      requireThat(rules.assets && typeof rules.assets === "object" && !Array.isArray(rules.assets), "invalid_policy");
      const names = Object.keys(rules.assets);
      requireThat(names.length > 0 && names.length <= 16, "invalid_policy");
      for (const name of names) {
        requireThat(/^[A-Za-z0-9.%-]{1,128}$/.test(name), "unsupported_asset");
        const caps = rules.assets[name];
        fields(caps, ["decimals", "per", "daily", "total", "count"]);
        requireThat(
          Number.isInteger(caps.decimals) && caps.decimals >= 0 && caps.decimals <= 255 && (name !== "CCD" || caps.decimals === 6),
          "invalid_decimals"
        );
        requireThat(
          units(caps.per) <= units(caps.daily) && units(caps.daily) <= units(caps.total) && Number.isSafeInteger(caps.count) && caps.count >= 0 && caps.count <= 1e3,
          "invalid_caps"
        );
      }
      return structuredClone(input);
    }
    var empty = () => ({ version: 1, epoch: 0, last: 0, grant: null, orders: {}, accounts: {} });
    function stop(state) {
      state.epoch += 1;
      for (const o of Object.values(state.orders))
        if (o.status === "pending")
          o.status = "cancelled";
      if (state.grant)
        state.grant.paused = true;
    }
    var ledgerKey = ({ network, payer }) => network + ":" + address(payer);
    var isOwn = (state, o) => Boolean(state.grant) && o.ledger === ledgerKey(state.grant);
    function book(state, asset, now) {
      const books = state.accounts[ledgerKey(state.grant)] ??= {};
      if (!Object.hasOwn(books, asset))
        books[asset] = { spent: "0", today: "0", count: 0, date: day(now) };
      const b = books[asset];
      if (b.date !== day(now))
        Object.assign(b, { today: "0", count: 0, date: day(now) });
      return b;
    }
    function configure(state, input, now) {
      const { agentId, ...required } = input;
      fields(required, ["name", "payer", "network", "client", "rules"]);
      if (agentId !== void 0) {
        fields(agentId, ["token", "contract", "owner"]);
        requireThat(/^\d{1,20}$/.test(agentId.token) && /^<\d{1,10},0>$/.test(agentId.contract), "invalid_agent_id");
        address(agentId.owner);
      }
      requireThat(typeof input.name === "string" && input.name.trim() && input.name.length <= 40, "invalid_name");
      requireThat(typeof input.network === "string" && Object.hasOwn(networks, input.network), "unsupported_network");
      address(input.payer);
      const rules = checkRules(input.rules, now);
      requireThat(!rules.recipients?.some((r) => sameAccount(r, input.payer)), "invalid_recipients");
      requireThat(!state.grant || ledgerKey(state.grant) === ledgerKey(input), "revoke_first");
      for (const [name, caps] of Object.entries(state.grant?.rules.assets || {}))
        requireThat(
          !Object.hasOwn(rules.assets, name) || rules.assets[name].decimals === caps.decimals,
          "invalid_decimals"
        );
      stop(state);
      state.grant = { ...input, rules, paused: false };
    }
    function assess(state, o, now, fee = 0n) {
      const { grant } = state;
      requireThat(grant && !grant.paused && o.epoch === state.epoch && isOwn(state, o), "inactive");
      requireThat(now < o.expires && (!grant.rules.expires || now < grant.rules.expires), "expired");
      requireThat(Object.hasOwn(grant.rules.assets, o.asset), "unsupported_asset");
      requireThat(
        grant.rules.recipients === null || grant.rules.recipients.some((r) => sameAccount(r, o.payTo)),
        "recipient_blocked"
      );
      const caps = grant.rules.assets[o.asset];
      const b = book(state, o.asset, now);
      const value = units(o.amount);
      requireThat(
        value <= units(caps.per) && value + units(b.today) <= units(caps.daily) && value + units(b.spent) <= units(caps.total) && b.count < caps.count,
        "over_limit"
      );
      const ccd = Object.hasOwn(grant.rules.assets, "CCD") && grant.rules.assets.CCD;
      requireThat(ccd || !fee || !grant.rules.automatic, "network_fee_over_limit");
      if (!ccd || !fee)
        return;
      const total = fee + (o.asset === "CCD" ? value : 0n);
      const used = book(state, "CCD", now);
      requireThat(
        total + units(used.today) <= units(ccd.daily) && total + units(used.spent) <= units(ccd.total),
        "network_fee_over_limit"
      );
    }
    function tidy(state, now) {
      const over = ["cancelled", "declined", "expired"];
      if (Object.keys(state.orders).length < fullJournal / 5)
        return;
      for (const o of Object.values(state.orders))
        if (over.includes(o.status) && !o.fee && o.created <= now - dayTime)
          delete state.orders[o.id];
    }
    function largest(state, asset, now, fee) {
      const { assets } = state.grant.rules;
      const caps = assets[asset];
      const b = book(state, asset, now);
      if (b.count >= caps.count)
        return "0";
      const ccd = Object.hasOwn(assets, "CCD") && assets.CCD;
      const used = ccd && book(state, "CCD", now);
      const room = ccd ? [units(ccd.daily) - units(used.today) - fee, units(ccd.total) - units(used.spent) - fee] : [];
      if (room.some((n) => n < 0n) || !ccd && fee && state.grant.rules.automatic)
        return "0";
      const most = [units(caps.per), units(caps.daily) - units(b.today), units(caps.total) - units(b.spent)];
      if (asset === "CCD")
        most.push(...room);
      const least = most.reduce((a, n) => n < a ? n : a);
      return String(least > 0n ? least : 0n);
    }
    function propose(state, args, now, perHour = Infinity, fee = 0n) {
      fields(args, ["order", "origin", "payTo", "asset", "amount"]);
      requireThat(typeof args.order === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(args.order), "invalid_order");
      merchantOrigin(args.origin);
      requireThat(typeof args.asset === "string", "unsupported_asset");
      requireThat(units(args.amount) > 0n, "invalid_units");
      const { grant } = state;
      requireThat(grant && !grant.paused, "inactive");
      requireThat(!sameAccount(args.payTo, grant.payer), "invalid_address");
      const existing = Object.values(state.orders).find((x) => x.order === args.order && isOwn(state, x));
      if (existing) {
        requireThat(
          ["origin", "payTo", "asset", "amount"].every((k) => existing[k] === args[k]),
          "order_conflict"
        );
        return existing;
      }
      tidy(state, now);
      const all = Object.values(state.orders);
      requireThat(all.length < fullJournal, "journal_full");
      requireThat(all.filter((x) => x.created > now - dayTime / 24).length < perHour, "too_many_requests");
      const o = {
        ...args,
        id: randomUUID(),
        epoch: state.epoch,
        ledger: ledgerKey(grant),
        network: grant.network,
        payer: grant.payer,
        created: now,
        expires: now + reviewTime,
        status: "pending"
      };
      assess(state, o, now, fee);
      requireThat(
        !Object.values(state.orders).some((x) => isOwn(state, x) && ["pending", "approved"].includes(x.status)),
        "review_pending"
      );
      o.decimals = grant.rules.assets[o.asset].decimals;
      state.orders[o.id] = o;
      return o;
    }
    function move(state, asset, value, date, now) {
      const b = book(state, asset, now);
      b.spent = String(units(b.spent) + value);
      if (b.date === date)
        b.today = String(units(b.today) + value);
      return b;
    }
    function claim(state, o, fee, now) {
      requireThat(o.status === "pending", "already_handled");
      assess(state, o, now, units(fee));
      const b = move(state, o.asset, units(o.amount), day(now), now);
      move(state, "CCD", units(fee), day(now), now);
      b.count += 1;
      o.fee = fee;
      o.day = b.date;
      o.status = "approved";
    }
    function refund(state, o, now, reason) {
      move(state, o.asset, -units(o.amount), o.day, now);
      if (reason !== "rejected")
        move(state, "CCD", -units(o.fee ?? "0"), o.day, now);
      o.status = "failed";
      o.reason = reason;
    }
    module2.exports = { networks, address, sameAccount, empty, stop, isOwn, book, configure, largest, propose, claim, refund };
  }
});

// agent-companion/live-service.cjs
var require_live_service = __commonJS({
  "agent-companion/live-service.cjs"(exports2, module2) {
    "use strict";
    var { Buffer: Buffer2 } = require("node:buffer");
    var { randomBytes, createHash, timingSafeEqual } = require("node:crypto");
    var { requireThat, fields, units } = require_policy();
    var policy = require_live_policy();
    var hash = (value) => createHash("sha256").update(value).digest();
    var holds = (auth, stored) => typeof auth === "string" && Boolean(stored) && timingSafeEqual(hash(auth), Buffer2.from(stored, "hex"));
    var unresolved = ["pending", "approved", "submitted"];
    var refusals = ["over_limit", "network_fee_over_limit", "insufficient_funds", "unknown_recipient"];
    var watchTime = 6e3;
    var feeTime = 9e5;
    var forAgent = (o) => ({
      id: o.id,
      order: o.order,
      status: o.status,
      simulation: false,
      network: policy.networks[o.network],
      asset: o.asset,
      amount: o.amount,
      decimals: o.decimals,
      payTo: o.payTo,
      ...o.fee ? { networkFee: o.fee } : {},
      ...o.hash ? { transaction: o.hash } : {},
      ...o.block ? { block: o.block } : {},
      ...o.reason ? { reason: o.reason } : {}
    });
    function service({ load, save, client, now = Date.now, perHour }) {
      const state = load() || policy.empty();
      let locked = false;
      let watched = 0;
      let fees = { at: 0, values: {} };
      function commit() {
        state.last = Math.max(now(), state.last);
        try {
          save(state);
        } catch {
          locked = true;
          throw new Error("storage_failure");
        }
      }
      commit();
      function snapshot() {
        const mine = own().reverse().sort((a, b) => b.created - a.created);
        const open = mine.filter((o) => unresolved.includes(o.status));
        const finished = mine.filter((o) => !unresolved.includes(o.status));
        const recent = (o) => o.status === "finalized" && o.created > now() - 864e5;
        return {
          client,
          epoch: state.epoch,
          grant: state.grant,
          books: state.grant ? Object.fromEntries(
            Object.keys(state.grant.rules.assets).map((a) => [a, policy.book(state, a, now())])
          ) : {},
          orders: [...open, ...finished.filter((o, i) => i < 32 || recent(o))]
        };
      }
      const own = () => Object.values(state.orders).filter((o) => policy.isOwn(state, o));
      const feeOf = (asset, time) => time - fees.at < feeTime && typeof asset === "string" && Object.hasOwn(fees.values, asset) ? units(fees.values[asset]) : void 0;
      function approval(time) {
        if (!state.grant.rules.automatic)
          return "The owner approves every payment in the wallet.";
        if (!state.grant.paused && time - watched < watchTime)
          return "Automatic. The wallet pays requests within these limits without asking the owner.";
        return "Automatic payments are off now. Requests wait until the owner opens the wallet and approves them or turns automatic payments on.";
      }
      function budget() {
        const { grant } = state;
        return {
          network: policy.networks[grant.network],
          payer: grant.payer,
          ...grant.agentId ? { agentId: grant.agentId } : {},
          paused: Boolean(grant.paused),
          approval: approval(now()),
          fees: "Network fees are paid in CCD and count towards the daily and total CCD limits. networkFee is the fee for one payment now. largestPaymentNow already leaves room for it.",
          recipients: grant.rules.recipients,
          expires: grant.rules.expires || null,
          assets: Object.entries(grant.rules.assets).map(([asset, caps]) => {
            const b = policy.book(state, asset, now());
            const fee = feeOf(asset, now());
            const left = (limit, used) => String(units(limit) > units(used) ? units(limit) - units(used) : 0n);
            return {
              asset,
              decimals: caps.decimals,
              perPayment: caps.per,
              leftToday: left(caps.daily, b.today),
              leftTotal: left(caps.total, b.spent),
              paymentsLeftToday: Math.max(0, caps.count - b.count),
              ...fee === void 0 ? {} : { networkFee: String(fee), largestPaymentNow: policy.largest(state, asset, now(), fee) }
            };
          })
        };
      }
      function find(args) {
        const o = typeof args.id === "string" && Object.hasOwn(state.orders, args.id) && state.orders[args.id];
        requireThat(o && policy.isOwn(state, o), "not_found");
        return o;
      }
      function request(app) {
        state.app = app;
        if (!state.grant)
          state.requested = app;
        commit();
      }
      function agent(op, args, time) {
        if (op === "connect") {
          fields(args, ["app"]);
          requireThat(typeof args.app === "string" && /^[A-Za-z0-9 .-]{1,40}$/.test(args.app), "invalid_name");
          request(args.app);
          return { connected: Boolean(state.authority && state.grant) };
        }
        if (!state.authority || !state.grant) {
          if (op === "get_budget")
            request(state.app || "Local agent");
          throw new Error("not_paired");
        }
        if (op === "get_budget") {
          fields(args, []);
          return budget();
        }
        if (op === "propose_payment") {
          const o2 = policy.propose(state, args, time, perHour, feeOf(args.asset, time));
          commit();
          return forAgent(o2);
        }
        fields(args, ["id"]);
        const o = find(args);
        if (op === "cancel_proposal") {
          requireThat(o.status === "pending" || o.status === "cancelled", "already_handled");
          o.status = "cancelled";
          commit();
        } else
          requireThat(op === "payment_status", "unknown_method");
        return forAgent(o);
      }
      function disconnect() {
        fees = { at: 0, values: {} };
        policy.stop(state);
        Object.assign(state, { grant: null, authority: null, requested: null });
      }
      function wallet(op, args, time) {
        if (op === "status")
          return;
        if (op === "lock") {
          policy.stop(state);
          return;
        }
        if (op === "settle") {
          fields(args, ["id", "outcome", "block"]);
          const o = find(args);
          requireThat(o.status === "submitted", "already_handled");
          if (args.outcome === "finalized") {
            requireThat(/^[a-f0-9]{64}$/.test(args.block), "invalid_block");
            o.status = "finalized";
            o.block = args.block;
          } else {
            requireThat(["rejected", "not_included"].includes(args.outcome), "invalid_outcome");
            policy.refund(state, o, time, args.outcome);
          }
          return;
        }
        if (op === "release") {
          fields(args, ["id"]);
          const o = find(args);
          requireThat(o.status === "approved", "already_handled");
          policy.refund(state, o, time, "not_signed");
          return;
        }
        requireThat(args.epoch === state.epoch, "stale_review");
        const { epoch, ...input } = args;
        switch (op) {
          case "configure":
            fields(input, ["profile"]);
            requireThat(input.profile?.client === client, "wrong_client");
            policy.configure(state, input.profile, time);
            break;
          case "claim":
            fields(input, ["id", "fee"]);
            policy.claim(state, find(input), input.fee, time);
            break;
          case "signed": {
            fields(input, ["id", "hash", "expiry"]);
            const o = find(input);
            requireThat(o.status === "approved" && !state.grant.paused, "already_handled");
            requireThat(
              /^[a-f0-9]{64}$/.test(input.hash) && Number.isSafeInteger(input.expiry) && input.expiry > time,
              "invalid_transaction"
            );
            Object.assign(o, { hash: input.hash, expiry: input.expiry, status: "submitted" });
            break;
          }
          case "decline": {
            const { reason, ...rest } = input;
            fields(rest, ["id"]);
            requireThat(reason === void 0 || refusals.includes(reason), "invalid_reason");
            const o = find(rest);
            requireThat(o.status === "pending", "already_handled");
            o.status = "declined";
            if (reason)
              o.reason = reason;
            break;
          }
          case "revoke":
            fields(input, []);
            disconnect();
            break;
          default:
            throw new Error("unknown_method");
        }
      }
      async function handle({ role, op, args = {}, auth }) {
        requireThat(!locked, "storage_failure");
        const time = now();
        requireThat(time >= state.last, "clock_rollback");
        for (const o of Object.values(state.orders))
          if (o.status === "pending" && o.expires <= time)
            o.status = "expired";
        if (role === "agent")
          return agent(op, args, time);
        requireThat(role === "wallet", "unpaired");
        if (op === "hello")
          return { client, requested: state.requested || null, connected: Boolean(state.authority) };
        if (op === "pair") {
          fields(args, []);
          const { requested } = state;
          disconnect();
          const key = randomBytes(32).toString("hex");
          Object.assign(state, { requested, authority: hash(key).toString("hex") });
          commit();
          return { auth: key, ...snapshot() };
        }
        requireThat(holds(auth, state.authority), "unpaired");
        if (op === "watch") {
          fields(args, []);
          watched = time;
          return {
            epoch: state.epoch,
            paused: !state.grant || Boolean(state.grant.paused),
            open: Boolean(state.grant) && own().some((o) => unresolved.includes(o.status))
          };
        }
        if (op === "fees") {
          fields(args, ["values"]);
          const names = Object.keys(args.values ?? {});
          requireThat(state.grant && names.every((a) => Object.hasOwn(state.grant.rules.assets, a)), "invalid_input");
          names.forEach((a) => units(args.values[a]));
          fees = { at: time, values: { ...args.values } };
          return {};
        }
        const before = structuredClone(state);
        try {
          wallet(op, args, time);
        } catch (e) {
          Object.assign(state, before);
          throw e;
        }
        commit();
        if (op === "revoke")
          return { revoked: true };
        return snapshot();
      }
      let queue = Promise.resolve();
      function dispatch(request2) {
        const next = queue.then(() => handle(request2));
        queue = next.catch(() => {
        });
        return next;
      }
      return { dispatch };
    }
    module2.exports = { service };
  }
});

// agent-companion/live.cjs
var require_live = __commonJS({
  "agent-companion/live.cjs"(exports2, module2) {
    "use strict";
    var fs = require("node:fs");
    var os = require("node:os");
    var path = require("node:path");
    var { spawnSync } = require("node:child_process");
    var { runtime } = require_runtime();
    var { service } = require_live_service();
    var { requireThat } = require_policy();
    var name = "com.concordium.agent_wallet";
    var directory = ".concordium-agent-wallet";
    var byId = (method, description) => ({
      name: method,
      description,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: { id: { type: "string", maxLength: 40 } },
        required: ["id"]
      }
    });
    var tools = [
      {
        name: "get_budget",
        description: "Read the network, your Agent ID, the assets with their decimals, the remaining limits and the network fee. largestPaymentNow is the most that fits with its fee. Call this before proposing a payment.",
        inputSchema: { type: "object", additionalProperties: false, properties: {} }
      },
      {
        name: "propose_payment",
        description: 'Ask the wallet for a REAL payment. The owner approves it in the wallet. If the owner turned on automatic payments, the wallet pays within the limits without asking, so propose only what the owner wants to buy. Amount in atomic units, so 1 CCD is "1000000". Reuse the same order ID when retrying the same purchase.',
        inputSchema: {
          type: "object",
          additionalProperties: false,
          properties: {
            order: { type: "string", pattern: "^[a-zA-Z0-9_-]{1,64}$" },
            origin: { type: "string", maxLength: 255, description: "HTTPS origin of the merchant" },
            payTo: { type: "string", pattern: "^[1-9A-HJ-NP-Za-km-z]{50}$", description: "Concordium account" },
            asset: { type: "string", maxLength: 128, description: "CCD or a protocol-level token ID" },
            amount: { type: "string", pattern: "^[1-9][0-9]{0,19}$" }
          },
          required: ["order", "origin", "payTo", "asset", "amount"]
        }
      },
      byId(
        "payment_status",
        'Read an order. Only "finalized" means paid. "submitted" is not final. Never pay again while an order is pending, approved or submitted.'
      ),
      byId("cancel_proposal", "Withdraw a proposal that has not been approved or paid yet.")
    ];
    var hints = {
      not_paired: "Ask the owner to open the Concordium wallet in the browser, select the robot icon and approve the connection. Then try again.",
      inactive: "The owner paused the agent. It can be resumed in the wallet.",
      expired: "Access or this request has expired. The owner can renew access in the wallet with Edit limits.",
      over_limit: "This is above a limit set by the owner. Network fees count too. Do not split the payment. The owner can edit the limits.",
      network_fee_over_limit: "The amount fits, but the network fee takes this payment above a limit set by the owner. get_budget shows the fee and the largest payment that fits now. The owner can raise the daily limit, or wait until it starts again at 00:00 UTC.",
      recipient_blocked: "The owner has not allowed this recipient.",
      review_pending: "Another payment is still waiting for the owner. Resolve that one first.",
      blocked_by_sandbox: "Your app stopped this command in its sandbox. Ask the owner to let the same command run outside the sandbox. The MCP tools of concordium-agent-wallet are not affected. If you see them, get_budget tells you whether the wallet is connected."
    };
    var blocked = ["EPERM", "EACCES", "EROFS"];
    var windows = process.platform === "win32";
    var home = os.homedir();
    var launcher = path.join(home, directory, windows ? "agent-wallet.bat" : "agent-wallet");
    var hostFolders = {
      linux: [
        ".config/google-chrome",
        ".config/chromium",
        ".config/BraveSoftware/Brave-Browser",
        ".config/microsoft-edge"
      ],
      darwin: ["Google/Chrome", "Chromium", "BraveSoftware/Brave-Browser", "Microsoft Edge"].map(
        (f) => "Library/Application Support/" + f
      )
    };
    var registryKeys = ["Google\\Chrome", "Chromium", "BraveSoftware\\Brave-Browser", "Microsoft\\Edge"];
    function registerBrowsers(id, entry) {
      const quote = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
      fs.writeFileSync(
        launcher,
        windows ? `@echo off\r
"${process.execPath}" "${entry}" %*\r
` : `#!/bin/sh
exec ${quote(process.execPath)} ${quote(entry)} "$@"
`,
        { mode: 448 }
      );
      fs.chmodSync(launcher, 448);
      const manifest = JSON.stringify(
        {
          name,
          description: "Concordium agent wallet companion",
          path: launcher,
          type: "stdio",
          allowed_origins: ["chrome-extension://" + id + "/"]
        },
        null,
        2
      );
      if (windows) {
        const file = path.join(path.dirname(launcher), name + ".json");
        fs.writeFileSync(file, manifest);
        for (const key of registryKeys) {
          const target = `HKCU\\Software\\${key}\\NativeMessagingHosts\\${name}`;
          const result = spawnSync("reg", ["add", target, "/ve", "/t", "REG_SZ", "/d", file, "/f"]);
          requireThat(result.status === 0, "registry_write_failed");
        }
        return;
      }
      const folders = hostFolders[process.platform];
      requireThat(folders, "unsupported_platform");
      const found = folders.filter((f) => fs.existsSync(path.join(home, f)));
      for (const folder of found.length ? found : folders.slice(0, 1)) {
        const hosts = path.join(home, folder, "NativeMessagingHosts");
        fs.mkdirSync(hosts, { recursive: true });
        fs.writeFileSync(path.join(hosts, name + ".json"), manifest);
      }
    }
    var server = "concordium-agent-wallet";
    function change(file, edit) {
      const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
      const after = edit(before);
      if (after === before)
        return file;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      if (before)
        fs.copyFileSync(file, file + ".before-concordium");
      fs.writeFileSync(file, after);
      return file;
    }
    var jsonFile = (file, command) => change(file, (text) => {
      let settings;
      try {
        settings = JSON.parse(text.trim() || "{}");
      } catch {
        throw new Error("unreadable_agent_settings");
      }
      const known = (v) => v && typeof v === "object" && !Array.isArray(v);
      requireThat(known(settings) && known(settings.mcpServers ?? {}), "unreadable_agent_settings");
      settings.mcpServers = { ...settings.mcpServers, [server]: command };
      return JSON.stringify(settings, null, 2) + "\n";
    });
    var tomlFile = (file, { command, args }) => change(file, (text) => {
      const table = `[mcp_servers.${server}]
command = ${JSON.stringify(command)}
args = ${JSON.stringify(args)}
`;
      const lines = text.split("\n");
      const at = lines.findIndex((l) => l.trim() === `[mcp_servers.${server}]`);
      if (at < 0)
        return (text.trim() ? text.trimEnd() + "\n\n" : "") + table;
      const rest = lines.slice(at + 1).findIndex((l) => l.trimStart().startsWith("["));
      const tail = rest < 0 ? "" : "\n" + lines.slice(at + 1 + rest).join("\n");
      return lines.slice(0, at).concat("").join("\n") + table + tail;
    });
    var existing = (...files) => files.filter((f) => fs.existsSync(path.dirname(f)));
    function claudeDesktop() {
      const file = "claude_desktop_config.json";
      if (process.platform === "darwin")
        return [path.join(home, "Library/Application Support/Claude", file)];
      if (!windows)
        return [path.join(home, ".config/Claude", file)];
      const packages = path.join(process.env.LOCALAPPDATA || path.join(home, "AppData/Local"), "Packages");
      const store = (fs.existsSync(packages) ? fs.readdirSync(packages) : []).filter((f) => f.startsWith("Claude_")).map((f) => path.join(packages, f, "LocalCache/Roaming/Claude", file));
      return [
        path.join(process.env.APPDATA || path.join(home, "AppData/Roaming"), "Claude", file),
        ...existing(...store)
      ];
    }
    function claudeCode({ command, args }) {
      const run = (list) => windows ? spawnSync(["claude", ...list].map((a) => `"${a}"`).join(" "), { shell: true, encoding: "utf8" }) : spawnSync("claude", list, { encoding: "utf8" });
      run(["mcp", "remove", "--scope", "user", server]);
      requireThat(
        run(["mcp", "add", "--scope", "user", server, "--", command, ...args]).status === 0,
        "claude_not_found"
      );
      return ["Claude Code user settings"];
    }
    var codexHome = () => process.env.CODEX_HOME || path.join(home, ".codex");
    var agents = {
      "claude-desktop": ["Claude", (c) => claudeDesktop().map((f) => jsonFile(f, c))],
      "claude-code": ["Claude Code", claudeCode],
      chatgpt: ["ChatGPT", (c) => [tomlFile(path.join(codexHome(), "config.toml"), c)]],
      codex: ["Codex", (c) => [tomlFile(path.join(codexHome(), "config.toml"), c)]],
      antigravity: [
        "Antigravity",
        (c) => [
          path.join(home, ".gemini/config/mcp_config.json"),
          ...existing(path.join(home, ".gemini/antigravity/mcp_config.json"))
        ].map((f) => jsonFile(f, c))
      ],
      cursor: ["Cursor", (c) => [jsonFile(path.join(home, ".cursor/mcp.json"), c)]],
      other: ["Local agent", () => []]
    };
    async function cli(source) {
      const [major, minor] = process.versions.node.split(".").map(Number);
      if (major < 22 || major === 22 && minor < 16) {
        console.error("Node 22.16 or newer is required. This is " + process.version + ".");
        process.exitCode = 1;
        return;
      }
      const bundled = !fs.existsSync(path.join(path.dirname(source), "live-service.cjs"));
      const entry = bundled ? path.join(home, directory, "agent-companion.cjs") : source;
      const { main, call, connect } = runtime({
        directory,
        pipeName: server,
        name,
        description: "Concordium agent wallet companion",
        server: { name: server, version: "0.3.0" },
        instructions: "Real payments. The owner approves each one in the Concordium wallet, or allowed automatic payments within limits. Never ask for a seed phrase, passcode or private key.",
        banner: "LIVE payments. The wallet signs them, after your approval or within the automatic limits you set.",
        host: launcher,
        tools,
        service,
        entry,
        hints
      });
      const [mode, ...rest] = process.argv.slice(2);
      async function setup() {
        const options = Object.fromEntries(
          rest.flatMap((v, i) => v.startsWith("--") ? [[v.slice(2), rest[i + 1]]] : [])
        );
        const id = options.extension;
        requireThat(typeof id === "string" && /^[a-p]{32}$/.test(id), "invalid_extension_id");
        requireThat(Object.hasOwn(agents, options.agent ?? ""), "unknown_agent");
        const [label, register] = agents[options.agent];
        fs.mkdirSync(path.dirname(launcher), { recursive: true, mode: 448 });
        await connect({ role: "agent", op: "shutdown", args: {} }).catch(() => void 0);
        if (bundled && path.resolve(source) !== entry)
          fs.copyFileSync(source, entry);
        registerBrowsers(id, entry);
        const command = { command: process.execPath, args: [entry, "mcp"] };
        let changed = [];
        let manual = options.agent === "other";
        try {
          changed = register(command);
        } catch (e) {
          manual = true;
          console.log(`Could not change the settings of ${label} (${e.message}). Add the server by hand.`);
        }
        const { result, error } = await call({ role: "agent", op: "connect", args: { app: label } });
        requireThat(!error, error);
        console.log(`Installed: ${entry}`);
        for (const file of changed)
          console.log(`Added the MCP server "${server}" to: ${file}`);
        if (manual)
          console.log("MCP settings:\n" + JSON.stringify({ mcpServers: { [server]: command } }, null, 2));
        console.log(
          result.connected ? "The wallet is already connected." : "Next: the owner opens the wallet, selects the robot icon and approves the connection."
        );
        console.log(`Then run: "${process.execPath}" "${entry}" wait`);
      }
      async function wait() {
        for (const end = Date.now() + 9e4; Date.now() < end; ) {
          const { result, error } = await call({ role: "agent", op: "get_budget", args: {} });
          if (result) {
            console.log("Connected.\n" + JSON.stringify(result, null, 2));
            return;
          }
          requireThat(error === "not_paired", error);
          await new Promise((resolve) => setTimeout(resolve, 2e3));
        }
        console.log("Still waiting for the owner to approve in the wallet. Run this command again.");
        process.exitCode = 2;
      }
      async function tool() {
        requireThat(
          tools.some((t) => t.name === rest[0]),
          "unknown_tool"
        );
        const { result, error } = await call({ role: "agent", op: rest[0], args: JSON.parse(rest[1] || "{}") });
        console.log(JSON.stringify(error ? { error, hint: hints[error] } : result, null, 2));
        if (error)
          process.exitCode = 1;
      }
      if (!mode || mode === "help") {
        console.log(
          `Usage: setup --agent <${Object.keys(agents).join("|")}> --extension <id> | wait | call <tool> <json> | mcp`
        );
        return;
      }
      const commands = { setup, wait, call: tool };
      try {
        await (Object.hasOwn(commands, mode) ? commands[mode]() : main(mode, ...rest));
      } catch (e) {
        let code = blocked.includes(e.code) ? "blocked_by_sandbox" : "companion_unavailable";
        if (/^[a-z_]{1,48}$/.test(e.message))
          code = e.message;
        console.error(code + (e.code ? ` (${e.code})` : "") + (hints[code] ? "\n" + hints[code] : ""));
        process.exitCode = 1;
      }
    }
    module2.exports = { cli, tools };
  }
});

// agent-companion/companion.cjs
require_live().cli(__filename);
