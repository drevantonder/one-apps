// WhatsApp: the user's WhatsApp accounts, each a phone linked as WhatsApp Desktop is linked.
//
// What's kept where:
//
// - Messages and chats, as the link hears them, are rows of this app's database for whoever linked it, so reading and
//   searching need no machine but a server.
// - The link's session, whatsmeow's own database, never touches a disk: its program sends it out, and it's kept as the
//   blob `sessions/<number>` of this app's own artifact, encrypted with AES-256-GCM under a key of the Vault item
//   `WhatsApp +<number>`, which only the network's edge holds and uses (`links.ts`).
// - Each link is a link of the program in `server/image/`, which runs in the app's container (`env.CONTAINER`): a request
//   to it stays open for as long as the link runs, and answers with what it hears, a line of JSON each. The request is
//   held here (`pump`) and its link is kept up by the clock (`reconcile`): one whose request ended by itself starts again
//   from its session a few seconds later, and one nothing has heard from for a while, as when a server stopped, starts
//   again at the next look. A start's `epoch` fences it (`links.ts`).
import { defineApp, mutation, onHook, query, RefusedError, schedule, type CallContext, type Env } from "one";
import { all, type Link, Links, MIGRATIONS, type Ports } from "./links.ts";
import * as rules from "./rules.ts";

export const app = defineApp({
  name: "whatsapp",
  title: "WhatsApp",
  subtitle: "Your WhatsApp chats",
  about: "Your AI reads and searches your WhatsApp chats, and sends a message when you ask. Link your phone as you would WhatsApp Desktop.",
  category: "Connectors",
  icon: "icon.png",
  requires: {
    vault: "to keep your WhatsApp sign-in",
    notifications: "to tell you when WhatsApp unlinks an account",
  },
  migrations: MIGRATIONS,
});

// Each account is an item in its person's Vault, "WhatsApp <account>", which the Vault lists under Accounts.
export const types = onHook({
  hook: "vault.types",
  handler: () => [{ name: "WhatsApp account", section: "Accounts", prefix: "WhatsApp ", component: "account", create: { page: "/" } }],
});

type Dependencies = Env<"DB" | "BLOBS" | "APPS" | "NOTIFY" | "CONTAINER">;
type Json = { [key: string]: any };

const IMAGE = "server/image";
// A container stops once nothing has used it for this long: `reconcile` uses it every minute while a link runs.
const IDLE = 150_000;
// A link whose request ended by itself starts again this long after.
const RESTART_MS = 5_000;
// A running link says so this often; one that hasn't for `STALE` seconds isn't running (its server stopped).
const BEAT_MS = 30_000;
const STALE = 120;

const LINK_STATES = ["connecting", "connected", "disconnected", "restarting", "unlinked"];
const ACCOUNT = { type: "string", description: "which WhatsApp account: its number, as whatsapp_accounts lists them; default the first" } as const;
const CHAT =
  "the chat: its name as whatsapp_chats gives it, or a part of it only one chat has; or a phone number with its country code (+61 400 000 000), or a JID (61400000000@s.whatsapp.net)";
const LIMIT = { type: "integer", description: "at most this many; default 30" } as const;
const TIME = { type: "integer", description: "When, in milliseconds since 1970" } as const;
const MESSAGE = {
  type: "object",
  properties: {
    time: TIME,
    from: { type: "string", description: "Who sent it, or You for the user" },
    chat: { type: "string", description: "With search: the chat it's in" },
    text: { type: "string" },
  },
  required: ["time", "from", "text"],
} as const;

const now = () => Math.floor(Date.now() / 1000);
const digits = (text: string) => text.replace(/\D/g, "");
const NUMBER = /^\+?[\d\s().-]{7,}$/;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// ---- The platform ----

const call = <T>(env: Env<"APPS">, tool: string, args: Json) => env.APPS.call<T>("vault", tool, args);
const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function ports(env: Dependencies): Ports {
  const key = (account: string) => `sessions/${account}`;
  return {
    vault: {
      keep: async (item) => void (await call(env, "keep", { item, random_keys: ["key"] })),
      encrypt: async (item, data, aad) => unb64((await call<{ sealed: string }>(env, "encrypt", { item, field: "key", data: b64(data), aad })).sealed),
      decrypt: async (item, sealed, aad) => unb64((await call<{ data: string }>(env, "decrypt", { item, field: "key", sealed: b64(sealed), aad })).data),
      state: async (item, state, message, action) => void (await call(env, "state", { item, state, ...(message ? { message } : {}), ...(action ? { action } : {}) })),
      remove: async (item) => void (await call(env, "remove", { item })),
    },
    sessions: {
      read: async (account) => {
        const blob = await env.BLOBS.get(key(account));
        return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
      },
      // A write on the condition the blob is as it was read, again where it changed meanwhile.
      update: async (account, next) => {
        for (;;) {
          const was = await env.BLOBS.get(key(account));
          const old = was ? new Uint8Array(await was.arrayBuffer()) : null;
          const blob = next(old);
          if (old && blob === old) return old;
          if (await env.BLOBS.put(key(account), blob, { onlyIf: was ? { etagMatches: was.etag } : { etagDoesNotMatch: "*" } })) return blob;
        }
      },
      remove: async (account) => env.BLOBS.delete(key(account)),
    },
    notify: (title, body) => env.NOTIFY.send({ title, body }),
  };
}

const linksOf = (env: Dependencies) => new Links(env.DB.sql, ports(env));

// ---- The program ----

/** A link of the program: its container, its name there, and what it says as lines. */
interface Open {
  readonly handle: Awaited<ReturnType<Env<"CONTAINER">["CONTAINER"]["start"]>>;
  readonly id: string;
  readonly events: AsyncIterator<Json>;
  close(): void;
}

async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<Json> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    const parts = (rest + decoder.decode(value, { stream: true })).split("\n");
    rest = parts.pop()!;
    for (const line of parts) if (line) yield JSON.parse(line);
  }
}

/** Starts a link in the program with the session to carry on from (a new link's is empty): its request, whose first line names it. */
async function open(env: Env<"CONTAINER">, session: string): Promise<Open> {
  const handle = await env.CONTAINER.start(IMAGE, { idle: IDLE });
  const response = await handle.fetch("/links", { method: "POST", body: JSON.stringify({ session }) });
  if (response.status !== 200 || !response.body) throw new Error(`its program answered ${response.status}`);
  const events = lines(response.body)[Symbol.asyncIterator]();
  const first = await events.next();
  if (first.done || first.value.event !== "link") throw new Error("its program didn't name the link");
  return { handle, id: first.value.id, events, close: () => void response.body!.cancel().catch(() => undefined) };
}

/** Asks a link `command`: what it answers. */
async function ask(live: Pick<Open, "handle" | "id">, command: Json): Promise<any> {
  const response = await live.handle.fetch(`/links/${live.id}`, { method: "POST", body: JSON.stringify(command) });
  if (response.status !== 200) throw new Error((await response.text()).trim());
  const answer = (await response.json()) as Json;
  if ("error" in answer) throw new Error(answer.error);
  return answer.ok;
}

/** The link `account` runs as now, to ask: its container, and the name the program gave it. */
async function running(env: Dependencies, account: string): Promise<Pick<Open, "handle" | "id">> {
  const link = linksOf(env).all().find((l) => l.account === account);
  if (!link?.link_id || now() - link.beat > STALE) throw new Error(`+${account}'s link isn't up right now: it starts again by itself`);
  return { handle: await env.CONTAINER.start(IMAGE, { idle: IDLE }), id: link.link_id };
}

// ---- Linking a phone ----

type Pairing = {
  run: number;
  state: string;
  qr: string | null;
  text: string | null;
  code: string | null;
  account: string | null;
  why: string | null;
  beat: number;
};

const pairingRow = (env: Env<"DB">) => env.DB.sql.exec<Pairing>("select * from pairing where id = 1").toArray()[0];

// Takes linking a phone one step, with `changes`, where it's still start number `run` of it: false where a later start took over.
function pair(env: Env<"DB">, ctx: CallContext, run: number, event: string, changes: Partial<Pairing> = {}): boolean {
  const row = pairingRow(env);
  if (!row || row.run !== run) return false;
  const to = rules.pairing(row.state, event);
  if (to) {
    const next = { ...row, ...changes, state: to, beat: now() };
    env.DB.sql.exec("update pairing set state = ?, qr = ?, text = ?, code = ?, account = ?, why = ?, beat = ? where id = 1", next.state, next.qr, next.text, next.code, next.account, next.why, next.beat);
    ctx.changed();
  }
  return true;
}

const shows = (env: Env<"DB">, ctx: CallContext, run: number, codes: Json) => {
  const row = pairingRow(env)!;
  pair(env, ctx, run, "codes", { qr: codes.png ?? row.qr, text: codes.text ?? row.text, code: codes.code ?? row.code });
};

// ---- A link running ----

/**
 * Holds a link's request open and does what it says, until it ends: `restart` where it ended by itself or another copy of
 * it connected, so it starts again, and otherwise `end`. A link being linked has no `account` or `epoch` until its phone
 * is, and a start of linking a phone is `run`.
 */
async function pump(env: Dependencies, ctx: CallContext, live: Open, who: { account: string | null; epoch: number | null; run: number | null }): Promise<"restart" | "end"> {
  const links = linksOf(env);
  let { account, epoch } = who;
  let times = 0;
  const tick = setInterval(() => {
    const own = account !== null && epoch !== null ? links.beat(account, epoch) : who.run !== null && pairingRow(env)?.run === who.run;
    if (!own) live.close();
    else if (who.run !== null && epoch === null) env.DB.sql.exec("update pairing set beat = ? where id = 1", now());
  }, BEAT_MS);
  // Keeps the session its program sent out, at its `epoch`. A link just linked gets its `epoch` here, and linking the
  // phone is over; one the app no longer keeps it for, as it isn't this start's now, stops.
  const keep = async (data: string): Promise<boolean> => {
    if (account === null) return true;
    if (epoch === null) {
      try {
        epoch = (await links.storeSession(account, null, 1, data)) as number;
        times = 1;
        env.DB.sql.exec("update links set link_id = ? where account = ? and epoch = ?", live.id, account, epoch);
        pair(env, ctx, who.run!, "paired", { account, qr: null, code: null });
      } catch (problem) {
        const why = `+${account} linked on the phone, but wasn't kept here: ${problem instanceof Error ? problem.message : String(problem)}`;
        pair(env, ctx, who.run!, "fail", { why: `${why}. Remove it from the phone's Linked devices, and link it again.` });
        return false;
      }
      return true;
    }
    times += 1;
    try {
      if (await links.storeSession(account, epoch, times, data)) return true;
      ctx.changed();
      return false;
    } catch (problem) {
      console.warn(`WhatsApp: +${account}'s session wasn't kept: ${problem instanceof Error ? problem.message : String(problem)}`);
      return true;
    }
  };
  try {
    for (;;) {
      const next = await live.events.next();
      if (next.done) return "restart";
      const line = next.value;
      const pairing = who.run !== null && epoch === null;
      if (pairing && pairingRow(env)?.run !== who.run) return "end";
      switch (line.event) {
        case "qr":
          if (pairing) shows(env, ctx, who.run!, line);
          break;
        case "unpaired":
          if (pairing) pair(env, ctx, who.run!, line.ran_out ? "ran_out" : "fail", { qr: null, code: null, ...(line.ran_out ? {} : { why: line.why }) });
          if (pairing) return "end";
          break;
        // The phone linked it: it's linked once its session, which comes next, is kept.
        case "paired":
          account = line.account;
          break;
        case "session":
          if (!(await keep(line.data))) return "end";
          break;
        case "connected":
        case "disconnected":
          if (account !== null && epoch !== null) links.beat(account, epoch, line.event);
          if (account !== null) ctx.changed();
          break;
        default:
          if (account === null) break;
          switch (rules.heard(line.event)) {
            // The phone, or WhatsApp, unlinked it: it stops here, and the app keeps that, for the person to see.
            case "ended":
              if (epoch !== null) await links.ended(account, epoch);
              ctx.changed();
              return "end";
            // Another copy of it connected: it keeps its session and starts again if it's still this one's.
            case "restart":
              if (!(await keep(await ask(live, { do: "session" })))) return "end";
              return "restart";
            case "heard":
              links.store(account, line);
              if (epoch !== null) links.beat(account, epoch);
              ctx.changed();
          }
      }
    }
  } catch (problem) {
    if (who.run !== null && epoch === null) pair(env, ctx, who.run, "fail", { why: `WhatsApp's link stopped before the phone linked.\n\nIts program stopped: ${problem instanceof Error ? problem.message : String(problem)}` });
    return epoch === null && account === null ? "end" : "restart";
  } finally {
    clearInterval(tick);
    live.close();
    if (who.run !== null && epoch === null) pair(env, ctx, who.run, "fail", { why: "WhatsApp's link stopped before the phone linked." });
  }
}

/** Runs `account`'s link from its claimed start, and again, from its session, whenever it ended by itself, for as long as it's this server's. */
async function run(env: Dependencies, ctx: CallContext, account: string, start: { epoch: number; session: string }): Promise<void> {
  const links = linksOf(env);
  let current: { epoch: number; session: string } | null = start;
  while (current) {
    let outcome: "restart" | "end" = "end";
    try {
      const live = await open(env, current.session);
      env.DB.sql.exec("update links set link_id = ? where account = ? and epoch = ?", live.id, account, current.epoch);
      outcome = await pump(env, ctx, live, { account, epoch: current.epoch, run: null });
    } catch (problem) {
      console.warn(`WhatsApp: +${account}'s link didn't start: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
    if (outcome === "end") return;
    ctx.changed();
    await sleep(RESTART_MS);
    current = await links.claim(account).catch(() => null);
  }
}

// Each minute: the container is used again while a link runs, so it isn't stopped as idle, and a link nothing has heard
// from for a while, whose server stopped, starts again from its session.
export const reconcile = schedule({
  cron: "* * * * *",
  description: "Keeps WhatsApp's links up: starts again one whose request ended without a word",
  handler: async (env: Dependencies, ctx) => {
    const links = linksOf(env);
    const up = links.running();
    if (up.length === 0) return;
    await env.CONTAINER.start(IMAGE, { idle: IDLE });
    for (const link of up) {
      if (now() - link.beat <= STALE) continue;
      try {
        const claimed = await links.claim(link.account);
        if (claimed) ctx.waitUntil(run(env, ctx, link.account, claimed));
      } catch (problem) {
        console.warn(`WhatsApp: +${link.account}'s link didn't start here: ${problem instanceof Error ? problem.message : String(problem)}`);
      }
    }
  },
});

// ---- Reading what's kept ----

function standing(link: Link): { connected: boolean; state: string; why: string | null; since?: number } {
  if (link.state === "unlinked") {
    return { connected: false, state: "unlinked", since: (link.at ?? 0) * 1000, why: "WhatsApp unlinked it, from the phone or by itself, and what was kept is deleted: link it again" };
  }
  if (now() - link.beat > STALE) return { connected: false, state: "restarting", why: "Its link stopped, and starts again in a moment" };
  if (link.live === "connected") return { connected: true, state: "connected", why: null };
  if (link.live === "disconnected") return { connected: false, state: "disconnected", why: "Not connected right now: it reconnects by itself" };
  return { connected: false, state: "connecting", why: "Connecting" };
}

function accountsOf(env: Env<"DB">) {
  return all(env.DB.sql).map((link) => {
    const { connected, state, why, since } = standing(link);
    // On its way to connected by itself, it needs nothing of its person.
    const ok = connected || ["connecting", "restarting", "disconnected"].includes(state);
    return { account: `+${link.account}`, ok, state, ...(why ? { why } : {}), ...(since ? { since } : {}) };
  });
}

function accountOf(env: Env<"DB">, want: string | undefined, named = false): string {
  const accounts = all(env.DB.sql).map((l) => l.account);
  const number = digits(want ?? "");
  if (accounts.length === 0) throw new RefusedError("No WhatsApp account is linked: whatsapp_sign_in links one.");
  if (number === "" && named && accounts.length > 1) throw new RefusedError(`give account: which of ${accounts.map((a) => "+" + a).join(", ")}`);
  if (number === "") return accounts[0]!;
  const found = accounts.find((a) => a === number || (number.length >= 6 && a.endsWith(number)));
  if (!found) throw new RefusedError(`No WhatsApp account +${number} is linked: whatsapp_accounts lists them.`);
  return found;
}

const namesOf = (env: Env<"DB">, account: string) =>
  new Map(env.DB.sql.exec<{ jid: string; name: string }>("select jid, name from chats where account = ?", account).toArray().map((r) => [r.jid, r.name]));

// What a person or a group is called: as the chats have them, else as they named themselves, else by number.
function nameOf(names: Map<string, string>, jid: string, fallback: string | null): string {
  if ((names.get(jid) ?? "") !== "") return names.get(jid)!;
  if ((fallback ?? "") !== "") return fallback!;
  if (jid.endsWith("@s.whatsapp.net")) return "+" + jid.split("@")[0];
  if (jid.endsWith("@g.us")) return "a group";
  return jid;
}

// A chat by JID, phone number, name, or a part of a name only one chat has.
function find(env: Env<"DB">, account: string, want: string): { jid: string; name: string } | { none: true } {
  want = want.trim();
  const names = namesOf(env, account);
  if (want === "") throw new RefusedError("give a chat");
  if (want.includes("@")) return { jid: want, name: nameOf(names, want, "") };
  if (NUMBER.test(want)) {
    if (!want.startsWith("+") || digits(want).startsWith("0")) throw new RefusedError(`give ${JSON.stringify(want)} with its country code, e.g. +61…`);
    const jid = digits(want) + "@s.whatsapp.net";
    return { jid, name: nameOf(names, jid, "") };
  }
  const w = want.toLowerCase();
  const chats = [...names].filter(([, name]) => name !== "");
  const exact = chats.find(([, name]) => name.toLowerCase() === w);
  if (exact) return { jid: exact[0], name: exact[1] };
  const part = chats.filter(([, name]) => name.toLowerCase().includes(w));
  if (part.length === 1) return { jid: part[0]![0], name: part[0]![1] };
  if (part.length === 0) return { none: true };
  throw new RefusedError(`${JSON.stringify(want)} matches several chats: ${part.map(([, name]) => name).join("; ")}. Give more of the name, or a phone number with its country code`);
}

function find_(env: Env<"DB">, account: string, want: string) {
  const found = find(env, account, want);
  if ("none" in found) throw new RefusedError(`no chat called ${JSON.stringify(want.trim())}: whatsapp_chats lists the chats; anyone else by their phone number with its country code`);
  return found;
}

const page = (args: { limit?: number; skip?: number }) => ({ limit: Math.max(1, args.limit ?? 30), skip: Math.max(0, args.skip ?? 0) });

type Stored = {
  chat: string;
  sender: string;
  sender_name: string | null;
  from_me: number;
  time: number;
  text: string;
};

// A message as the tools give it: when, from whom (You for the user), and what.
const message = (names: Map<string, string>, m: Stored) => ({ time: m.time * 1000, from: m.from_me === 1 ? "You" : nameOf(names, m.sender, m.sender_name), text: m.text });

function messages(env: Env<"DB">, account: string, jid: string | null, text: string | null, limit: number, skip: number): Stored[] {
  const like = text === null ? null : "%" + text.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
  return env.DB.sql
    .exec<Stored>(
      "select * from messages where account = ? and (? is null or chat = ?) and (? is null or text like ? escape '\\') order by time desc, rowid desc limit ? offset ?",
      account, jid, jid, like, like, limit, skip,
    )
    .toArray()
    .reverse();
}

const ACCOUNT_OUT = {
  account: { type: "string", description: "Its number, +61..." },
  ok: { type: "boolean", description: "Whether it's connected, or connecting by itself" },
  state: { type: "string", enum: LINK_STATES, description: "Where its link is" },
  why: { type: "string", description: "Why it isn't connected" },
  since: { type: "integer", description: "Since when it isn't, where that's known, in milliseconds since 1970" },
} as const;

// ---- Tools ----

export const accounts = query({
  description:
    "The WhatsApp accounts linked on any of your devices: each one's number, where it's linked, and why it isn't connected when it isn't. Give account to the others to pick one.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: { accounts: { type: "array", items: { type: "object", properties: ACCOUNT_OUT, required: ["account", "ok", "state"] } } },
    required: ["accounts"],
  },
  handler: (_args, env: Env<"DB">) => ({ accounts: accountsOf(env) }),
});

export const account = query({
  description:
    "One WhatsApp account, by its number as `accounts` lists it: where it's linked and why it isn't connected, when it isn't. It's the Vault's screen of it, where it's signed out of; null once it's gone.",
  args: { type: "object", required: ["account"], properties: { account: { type: "string", description: "Its number, +61..." } } },
  returns: {
    type: "object",
    properties: { account: { type: "object", description: "null once it's gone", properties: ACCOUNT_OUT } },
    required: ["account"],
  },
  handler: (args, env: Env<"DB">) => ({ account: accountsOf(env).find((a) => a.account === args.account) ?? null }),
});

export const status = query({
  description: "Whether each WhatsApp account is linked and connected, on which device, and how many messages are kept. For why chats are missing.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      accounts: {
        type: "array",
        description: "Empty when none is linked: whatsapp_sign_in links one",
        items: {
          type: "object",
          properties: {
            account: { type: "string", description: "Its number, +61..." },
            connected: { type: "boolean" },
            state: { type: "string", enum: LINK_STATES, description: "Where its link is" },
            why: { type: ["string", "null"], description: "Why it isn't connected" },
            since: { type: "integer", description: "Since when it isn't, where that's known, in milliseconds since 1970" },
            messages: { type: "integer", description: "How many messages are kept" },
            chats: { type: "integer", description: "In how many chats" },
          },
          required: ["account", "connected", "state", "why", "messages", "chats"],
        },
      },
    },
    required: ["accounts"],
  },
  handler: (_args, env: Env<"DB">) => {
    const counts = new Map(
      env.DB.sql
        .exec<{ account: string; messages: number; chats: number }>("select account, count(*) as messages, count(distinct chat) as chats from messages group by account")
        .toArray()
        .map((c) => [c.account, c]),
    );
    return {
      accounts: all(env.DB.sql).map((link) => {
        const { connected, state, why, since } = standing(link);
        const count = counts.get(link.account);
        return { account: `+${link.account}`, connected, state, why, ...(since ? { since } : {}), messages: count?.messages ?? 0, chats: count?.chats ?? 0 };
      }),
    };
  },
});

export const sign_in = mutation({
  description:
    "For the user: link a WhatsApp account to one of their devices, as WhatsApp Desktop is linked. Gives a QR code to scan on their phone (WhatsApp > Settings > Linked devices > Link a device) and, given phone, a code to type there instead (Link with phone number instead), for when the QR code shows on the phone itself. Chats arrive over the next few minutes.",
  args: {
    type: "object",
    properties: {
      phone: { type: "string", description: "the account's number with its country code, like +61 400 000 000, for a code to type on the phone" },
    },
  },
  returns: {
    type: "object",
    properties: {
      qr: { type: "string", description: "The QR code to scan on the phone, drawn in text" },
      code: { type: ["string", "null"], description: "The code to type on the phone instead, given phone" },
      how: { type: "string", description: "What to tell the user to do with them, on their phone" },
    },
    required: ["qr", "code", "how"],
  },
  handler: async (args, env: Dependencies, ctx) => {
    let phone = "";
    if (args.phone) {
      const number = args.phone.trim();
      if (!NUMBER.test(number)) throw new RefusedError(`${JSON.stringify(number)} isn't a phone number`);
      if (!number.startsWith("+") || digits(number).startsWith("0")) throw new RefusedError(`give ${JSON.stringify(number)} with its country code, e.g. +61…`);
      phone = digits(number);
    }
    // A start of linking a phone ends the one under way: its request ends where it next hears from it.
    const previous = pairingRow(env)?.run ?? 0;
    const run = previous + 1;
    env.DB.sql.exec(
      "insert into pairing (id, run, state, beat) values (1, ?, 'starting', ?) on conflict (id) do update set run = excluded.run, state = 'starting', qr = null, text = null, code = null, account = null, why = null, beat = excluded.beat",
      run,
      now(),
    );
    ctx.changed();
    let codes: Json;
    let live: Open;
    try {
      live = await open(env, "");
      codes = await ask(live, { do: "pair", phone });
    } catch (problem) {
      const why = problem instanceof Error ? problem.message : String(problem);
      pair(env, ctx, run, "fail", { why });
      throw new Error(`WhatsApp's link didn't start: ${why}`);
    }
    shows(env, ctx, run, codes);
    ctx.waitUntil(pump(env, ctx, live, { account: null, epoch: null, run }));
    const how = "On the phone, open WhatsApp > Settings > Linked devices > Link a device, and scan this within 20 seconds (sign_in again for a new one).";
    return {
      qr: codes.text as string,
      code: (codes.code as string | undefined) ?? null,
      how:
        (codes.code
          ? `${how} Or tap Link with phone number instead and type ${codes.code} within 2 minutes.`
          : `${how} If this is on the phone itself, sign_in with phone instead, for a code to type there.`) + " WhatsApp then sends recent chats, which takes a few minutes.",
    };
  },
});

export const pairing = query({
  description:
    "Where linking a phone that sign_in started is, for the screen: starting, pairing (with the codes), linked (with its account), ran_out (the codes ran out before the phone scanned one), failed (with why), or none (nothing started there since its link last started).",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      state: { type: "string", enum: ["none", "starting", "pairing", "linked", "ran_out", "failed"] },
      qr: { type: ["string", "null"], description: "While pairing: the QR code to scan, as a PNG data URL" },
      text: { type: ["string", "null"], description: "While pairing: the QR code, drawn in text" },
      code: { type: ["string", "null"], description: "While pairing, given phone: the code to type on the phone instead" },
      account: { type: ["string", "null"], description: "Once linked: its number" },
      why: { type: ["string", "null"], description: "Why it failed" },
    },
    required: ["state"],
  },
  handler: (_args, env: Env<"DB">) => {
    const row = pairingRow(env);
    // One whose request nothing has heard from for a while was stopped with its server.
    if (!row || (["starting", "pairing"].includes(row.state) && now() - row.beat > STALE)) return { state: "none" };
    return { state: row.state, qr: row.qr, text: row.text, code: row.code, account: row.account && `+${row.account}`, why: row.why };
  },
});

export const chats = query({
  description:
    "Recent WhatsApp chats, most recent first, to see what's new or unread, or find a chat to read, each with its last message. None yet just after linking: WhatsApp takes a few minutes to send them. Page back with skip.",
  args: {
    type: "object",
    properties: {
      account: ACCOUNT,
      unread: { type: "boolean", description: "only chats with unread messages" },
      limit: LIMIT,
      skip: { type: "integer", description: "leave out this many of the most recent, to page back: 30 for the second page of 30" },
    },
  },
  returns: {
    type: "object",
    properties: {
      chats: {
        type: "array",
        items: {
          type: "object",
          properties: {
            chat: { type: "string", description: "Its name" },
            jid: { type: "string", description: "Its JID" },
            unread: { type: "integer", description: "How many are unread" },
            last: MESSAGE,
          },
          required: ["chat", "jid", "unread", "last"],
        },
      },
    },
    required: ["chats"],
  },
  handler: (args, env: Env<"DB">) => {
    const { limit, skip } = page(args);
    const account = accountOf(env, args.account);
    const rows = env.DB.sql
      .exec<Stored & { jid: string; name: string; unread: number }>(
        `select c.jid, c.name, c.unread, m.sender, m.sender_name, m.from_me, m.time, m.text from chats c
         join messages m on m.rowid = (select rowid from messages where account = c.account and chat = c.jid order by time desc, rowid desc limit 1)
         where c.account = ? and (? = 0 or c.unread > 0) order by m.time desc limit ? offset ?`,
        account, args.unread ? 1 : 0, limit, skip,
      )
      .toArray();
    const names = namesOf(env, account);
    return { chats: rows.map((r) => ({ chat: nameOf(names, r.jid, r.name), jid: r.jid, unread: r.unread, last: message(names, r) })) };
  },
});

export const read = query({
  description:
    "One WhatsApp chat's messages, newest last. WhatsApp isn't told they were read: the sender sees no blue ticks, and the chat stays unread on the phone. Page back with skip.",
  args: {
    type: "object",
    required: ["chat"],
    properties: {
      account: ACCOUNT,
      chat: { type: "string", description: CHAT },
      limit: LIMIT,
      skip: { type: "integer", description: "leave out this many of the newest, to read further back: 30 for the 30 before the latest 30" },
    },
  },
  returns: {
    type: "object",
    properties: { chat: { type: "string", description: "Its name" }, messages: { type: "array", items: MESSAGE } },
    required: ["chat", "messages"],
  },
  handler: (args, env: Env<"DB">) => {
    const { limit, skip } = page(args);
    const account = accountOf(env, args.account);
    const { jid, name } = find_(env, account, args.chat);
    const names = namesOf(env, account);
    return { chat: name, messages: messages(env, account, jid, null, limit, skip).map((m) => message(names, m)) };
  },
});

export const search = query({
  description:
    "WhatsApp messages containing some text, across every chat or in one, newest last, each with its chat: to find something said when you don't know which chat. Page back with skip.",
  args: {
    type: "object",
    required: ["query"],
    properties: {
      account: ACCOUNT,
      query: { type: "string", description: "text to look for, any case" },
      chat: { type: "string", description: "only in this chat: " + CHAT },
      limit: LIMIT,
      skip: { type: "integer", description: "leave out this many of the newest matches, to page back" },
    },
  },
  returns: { type: "object", properties: { messages: { type: "array", items: MESSAGE } }, required: ["messages"] },
  handler: (args, env: Env<"DB">) => {
    if (args.query.trim() === "") throw new RefusedError("give a query");
    const { limit, skip } = page(args);
    const account = accountOf(env, args.account);
    const jid = args.chat ? find_(env, account, args.chat).jid : null;
    const names = namesOf(env, account);
    return { messages: messages(env, account, jid, args.query, limit, skip).map((m) => ({ ...message(names, m), chat: nameOf(names, m.chat, "") })) };
  },
});

export const send = mutation({
  description:
    "Send a WhatsApp message, as the linked account, to a chat, a contact or a phone number. It sends a real message to a real person and can't be taken back: only what the user asked to send, to whom they asked. Says to whom it went.",
  args: {
    type: "object",
    required: ["chat", "text"],
    properties: {
      account: ACCOUNT,
      chat: { type: "string", description: CHAT + "; or a contact's exact name, for someone with no chat yet" },
      text: { type: "string", description: "the message, exactly as the user approved it" },
    },
  },
  returns: { type: "object", properties: { to: { type: "string", description: "Whom it went to, by name" } }, required: ["to"] },
  handler: async (args, env: Dependencies) => {
    if (args.text.trim() === "") throw new RefusedError("give the text to send");
    const account = accountOf(env, args.account);
    const found = find(env, account, args.chat);
    const to = "none" in found ? args.chat.trim() : found.jid;
    const sent = await ask(await running(env, account), { do: "send", to, text: args.text });
    return { to: sent.name as string };
  },
});

export const sign_out = mutation({
  description:
    "Unlink a WhatsApp account: removes it from the phone's linked devices and deletes its messages kept here. It can't be undone: linking again needs the phone, and the deleted messages don't come back. Only when the user asks to sign out.",
  args: {
    type: "object",
    properties: { account: { type: "string", description: "the account's number, as whatsapp_accounts lists them; needed when several are linked" } },
  },
  returns: { type: "object", properties: { account: { type: "string", description: "The number it signed out of, +61..." } }, required: ["account"] },
  handler: async (args, env: Dependencies) => {
    const links = linksOf(env);
    const number = accountOf(env, args.account, true);
    const link = links.all().find((l) => l.account === number)!;
    if (link.state === null) {
      try {
        await ask(await running(env, number), { do: "logout" });
      } catch (problem) {
        throw new Error(`Not signed out, and nothing deleted: ${problem instanceof Error ? problem.message : String(problem)}`);
      }
    }
    if (!(await links.signedOut(number, link.epoch))) throw new RefusedError(`+${number} started again as it was signed out: sign it out again`);
    return { account: `+${number}` };
  },
});
