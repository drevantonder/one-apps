// WhatsApp: the user's WhatsApp accounts, each a phone linked as WhatsApp Desktop is linked.
//
// What's kept where:
//
// - Messages and chats, as the link hears them, are rows of this app's database for whoever linked it, so reading and
//   searching need no machine but a server.
// - The link's session, whatsmeow's own database, never touches a disk: its program sends it out, and it's kept as the
//   blob `sessions/<number>` of this app's own artifact, encrypted with AES-256-GCM under a key of the Vault item
//   `WhatsApp +<number>`, which only the network's edge holds and uses (`links.ts`).
// - Each link is the program in `server/link/` (Go, with whatsmeow), run on one of its person's own devices
//   (`env.PROGRAM.start`, by `link_start`): a build for the device's system, fetched from where `checksums.json` names it
//   and checked against its SHA-256. What it hears is read here by a round of the database's alarm (`round`, from
//   `link_events`), and its commands are answered by its local port (`link_ask`). The alarm is set by a call and by the
//   clock (`reconcile`): a link whose program ended by itself starts again from its session a few seconds later, and one
//   nothing has heard from for a while, as when a server stopped, starts again at the next look. Each link is on one device
//   at a time, which `move` changes, and a start's `epoch` fences it (`links.ts`). A program ends with the One App that
//   started it, so a device that comes back has none from before.
//
// A build is made, for each system a person runs it on, and published as a file of a GitHub Release of this repo:
//
//     cd server/link && GOOS=darwin GOARCH=arm64 CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o macos-aarch64 .
//
//     (and GOOS=linux with GOARCH=amd64, as linux-x86_64, and arm64, as linux-aarch64)
//
// then `checksums.json` names each by its path here (`server/link/<system>`), its URL and its SHA-256.
import { Actor, defineApp, mutation, onHook, query, RefusedError, schedule, type Env } from "one";
import builds from "./checksums.json" with { type: "json" };
import { all, type Link, Links, MIGRATIONS, type Ports } from "./links.ts";
import * as rules from "./rules.ts";

/** The app's database: its alarm follows the links, as a Durable Object's does what it was asked to do later. */
export class Whatsapp extends Actor<Env<"BLOBS" | "APPS" | "NOTIFY" | "DEVICES">> {
  override async alarm() {
    const env = { ...this.env, DB: this.ctx.storage } as unknown as Dependencies;
    if (await round(env)) await this.ctx.storage.setAlarm(Date.now() + 1000);
  }
}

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
  database: Whatsapp,
});

// Each account is an item in its person's Vault, "WhatsApp <account>", which the Vault lists under Accounts.
export const types = onHook({
  hook: "vault.types",
  handler: () => [{ name: "WhatsApp account", section: "Accounts", prefix: "WhatsApp ", component: "account", create: { page: "/" } }],
});

type Dependencies = Env<"DB" | "BLOBS" | "APPS" | "NOTIFY" | "DEVICES">;
type Json = { [key: string]: any };

// A running link says so this often; one that hasn't for `STALE` seconds isn't running (its server stopped).
const STALE = 120;

const LINK_STATES = ["connecting", "connected", "disconnected", "restarting", "unreachable", "unlinked"];
const ACCOUNT = { type: "string", description: "which WhatsApp account: its number, as whatsapp_accounts lists them; default the first" } as const;
const DEVICE = {
  type: "string",
  description: "which of your devices that run WhatsApp to link it on, by name, as whatsapp_devices lists them; default the first",
} as const;
const CHAT =
  "the chat: its name as whatsapp_chats gives it, or a part of it only one chat has; or a phone number with its country code (+61 400 000 000), or a JID (61400000000@s.whatsapp.net)";
const LIMIT = { type: "integer", description: "at most this many; default 30" } as const;
const TIME = { type: "integer", description: "When, in milliseconds since 1970" } as const;
const MESSAGE = {
  type: "object",
  properties: {
    id: { type: "string", description: "Its id, for whatsapp_delete_message" },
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

// ---- The platform ----

const call = <T>(env: Env<"APPS">, tool: string, args: Json) => env.APPS.call<T>("vault", tool, args);
const b64 = (data: Uint8Array) => btoa(String.fromCharCode(...data));
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

function ports(env: Dependencies): Ports {
  const key = (account: string) => `sessions/${account}`;
  return {
    vault: {
      keep: async (item) => void (await call(env, "keep", { item, random: ["key"] })),
      encrypt: async (item, data, aad) => unb64((await call<{ data: string }>(env, "encrypt", { item, field: "key", data: b64(data), aad })).data),
      decrypt: async (item, sealed, aad) => unb64((await call<{ data: string }>(env, "decrypt", { item, field: "key", data: b64(sealed), aad })).data),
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

// ---- On the device ----

type DeviceEnv = Env<"FETCH" | "FILES" | "PROGRAM">;
const BUILD = { type: "object", required: ["url", "sha256"], properties: { url: { type: "string" }, sha256: { type: "string" } } } as const;
const NAME = { type: "object", required: ["name"], properties: { name: { type: "string" } } } as const;

const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The link's program for this device's system, fetched once and checked: kept as a file named for its SHA-256, so one there was checked. */
async function program(env: DeviceEnv, build: { url: string; sha256: string }): Promise<string> {
  const path = `${env.FILES.folder}/link-${build.sha256.slice(0, 16)}`;
  try {
    await (await env.FILES.read(path)).body.cancel();
    return path;
  } catch (problem) {
    if (!(problem instanceof RefusedError)) throw problem;
  }
  const response = await env.FETCH(build.url);
  if (!response.ok) throw new RefusedError(`WhatsApp's link couldn't be fetched: ${build.url} answered ${response.status}`);
  const bytes = await response.arrayBuffer();
  if (hex(await crypto.subtle.digest("SHA-256", bytes)) !== build.sha256) throw new RefusedError("WhatsApp's link isn't the build its app says: it wasn't run");
  const body = new ReadableStream<Uint8Array>({ start: (c) => (c.enqueue(new Uint8Array(bytes)), c.close()) });
  await env.FILES.write(path, body, { kind: "file", name: path.split("/").pop()!, mode: 0o755 });
  return path;
}

/** Starts a link of the program on this device as `name`, with the session to carry on from, and ends the one it replaces; gives its port. */
export const link_start = mutation({
  internal: true,
  placement: "device",
  args: {
    type: "object",
    required: ["name", "build", "session"],
    properties: { name: { type: "string" }, build: BUILD, session: { type: "string" }, replaces: { type: "string" } },
  },
  handler: async (args, env: DeviceEnv) => {
    if (args.replaces) await env.PROGRAM.stop(args.replaces);
    const { port } = await env.PROGRAM.start(args.name, await program(env, args.build));
    await env.PROGRAM.write(args.name, JSON.stringify({ session: args.session }) + "\n");
    return { port };
  },
});

/** What the link `name` printed since it was last read, as base64, waiting for it to print (it says it's up every 20 seconds); its exit code once it ended. */
export const link_events = mutation({
  internal: true,
  placement: "device",
  args: NAME,
  handler: async (args, env: Env<"PROGRAM">) => {
    const read = await env.PROGRAM.read(args.name);
    let text = "";
    for (let i = 0; i < read.stdout.length; i += 0x8000) text += String.fromCharCode(...read.stdout.subarray(i, i + 0x8000));
    return { data: btoa(text), ...(read.code === undefined ? {} : { code: read.code, stderr: read.stderr ?? "" }) };
  },
});

/** Gives a command to the link on its port: what it answers. */
export const link_ask = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["port", "command"], properties: { port: { type: "integer" }, command: { type: "object" } } },
  handler: async (args, env: Env<"FETCH">) => {
    const response = await env.FETCH(`http://127.0.0.1:${args.port}/`, { method: "POST", body: JSON.stringify(args.command) });
    if (response.status !== 200) throw new RefusedError((await response.text()).trim());
    return (await response.json()) as Json;
  },
});

export const link_stop = mutation({
  internal: true,
  placement: "device",
  args: NAME,
  handler: async (args, env: Env<"PROGRAM">) => env.PROGRAM.stop(args.name),
});

// ---- The program ----

/** A link of the program on a device: its name there, and the port its commands go to. */
interface Live {
  readonly device: string;
  readonly name: string;
  readonly port: number;
}

const concat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

/**
 * What the program printed since it was last read, as the lines it finished (what's left of the last, and any before
 * `rest`, is `rest`, as bytes in base64, for the next read), waiting for it to print; or why it ended.
 */
async function readLink(env: Dependencies, live: Pick<Live, "device" | "name">, rest: string): Promise<{ lines: Json[]; rest: string; ended: string | null }> {
  const got = await env.DEVICES.call<{ data: string; code?: number; stderr?: string }>(live.device, "link_events", { name: live.name });
  const bytes = concat(unb64(rest), unb64(got.data));
  const end = bytes.lastIndexOf(10) + 1;
  return {
    lines: new TextDecoder().decode(bytes.subarray(0, end)).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Json),
    rest: b64(bytes.subarray(end)),
    ended: got.code === undefined ? null : `it ended with ${got.code}${got.stderr ? `: ${got.stderr.trim().split("\n").pop()}` : ""}`,
  };
}

/** Starts a link of the program on `device` with the session to carry on from (a new link's is empty), ending `replaces`, a start of it there before. */
async function open(env: Dependencies, device: string, session: string, replaces: string | null): Promise<Live & { rest: string }> {
  const target = (await env.DEVICES.list()).find((d) => d.id === device)?.target;
  const build = (builds as Record<string, { url: string; sha256: string }>)[`server/link/${target}`];
  if (!build) throw new RefusedError(`WhatsApp has no link for ${target ?? "that device"}'s system.`);
  const name = `link-${crypto.randomUUID()}`;
  const { port } = await env.DEVICES.call<{ port: number }>(device, "link_start", { name, build, session, ...(replaces ? { replaces } : {}) });
  const live = { device, name, port };
  try {
    // Its first line says its port answers.
    const got = await readLink(env, live, "");
    if (got.ended) throw new Error(got.ended);
    if (got.lines[0]?.event !== "link") throw new Error("its program didn't say it was up");
    const later = got.lines.slice(1).map((line) => JSON.stringify(line) + "\n").join("");
    return { ...live, rest: b64(concat(new TextEncoder().encode(later), unb64(got.rest))) };
  } catch (problem) {
    void env.DEVICES.call(device, "link_stop", { name }).catch(() => undefined);
    throw problem;
  }
}

/** Asks a link `command`: what it answers. */
async function ask(env: Dependencies, live: Pick<Live, "device" | "port">, command: Json): Promise<any> {
  const answer = await env.DEVICES.call<Json>(live.device, "link_ask", { port: live.port, command });
  if ("error" in answer) throw new Error(answer.error);
  return answer.ok;
}

const stop = (env: Dependencies, live: Pick<Live, "device" | "name">) => void env.DEVICES.call(live.device, "link_stop", { name: live.name }).catch(() => undefined);

/** The link `account` runs as now, to ask: its device, and its program's name and port there. */
function running(env: Dependencies, account: string): Live {
  const link = linksOf(env).all().find((l) => l.account === account);
  if (!link?.link_id || !link.port || now() - link.beat > STALE) throw new Error(`+${account}'s link isn't up right now: it starts again by itself`);
  return { device: link.device, name: link.link_id, port: link.port };
}

// ---- The devices ----

type Device = Awaited<ReturnType<Env<"DEVICES">["DEVICES"]["list"]>>[number];

/** The devices that can run WhatsApp's link: those with a build for their system. */
async function runners(env: Env<"DEVICES">): Promise<Device[]> {
  return (await env.DEVICES.list()).filter((d) => d.target && `server/link/${d.target}` in builds);
}

/** The device called `name`, or the first that's up. */
async function deviceOf(env: Env<"DEVICES">, name: string | undefined): Promise<Device> {
  const devices = await runners(env);
  if (devices.length === 0) throw new RefusedError("WhatsApp isn't on any of your devices yet: its link runs on a Mac with the One App, or a Linux computer with it.");
  if (!name) return devices.find((d) => d.online) ?? devices[0]!;
  const found = devices.find((d) => (d.name ?? "").toLowerCase() === name.toLowerCase());
  if (!found) throw new RefusedError(`No device called ${name} runs WhatsApp. It's on ${devices.map((d) => d.name ?? "a device").join(", ")}.`);
  return found;
}

// ---- Linking a phone ----

type Pairing = {
  device: string;
  run: number;
  state: string;
  qr: string | null;
  text: string | null;
  code: string | null;
  account: string | null;
  why: string | null;
  link_id: string | null;
  port: number | null;
  rest: string;
  beat: number;
};

const pairingRow = (env: Env<"DB">, device: string) => env.DB.sql.exec<Pairing>("select * from pairing where device = ?", device).toArray()[0];

// Takes linking a phone one step, with `changes`, where it's still start number `run` of it on `device`: false where a later start took over.
function pair(env: Env<"DB">, device: string, run: number, event: string, changes: Partial<Pairing> = {}): boolean {
  const row = pairingRow(env, device);
  if (!row || row.run !== run) return false;
  const to = rules.pairing(row.state, event);
  if (to) {
    const next = { ...row, ...changes, state: to, beat: now() };
    env.DB.sql.exec("update pairing set state = ?, qr = ?, text = ?, code = ?, account = ?, why = ?, beat = ? where device = ?", next.state, next.qr, next.text, next.code, next.account, next.why, next.beat, device);
  }
  return true;
}

const shows = (env: Env<"DB">, device: string, run: number, codes: Json) => {
  const row = pairingRow(env, device)!;
  pair(env, device, run, "codes", { qr: codes.png ?? row.qr, text: codes.text ?? row.text, code: codes.code ?? row.code });
};

// ---- A link running ----

/** A program being followed: a phone being linked on a device (`run`), or a link of an account at its `epoch`. */
type Source = Live & { account: string | null; epoch: number | null; run: number | null; rest: string };

const SOURCE = {
  pairing: (s: Source) => ["pairing", "device = ? and run = ?", [s.device, s.run]] as const,
  link: (s: Source) => ["links", "account = ? and epoch = ?", [s.account, s.epoch]] as const,
};
const where = (s: Source) => (s.epoch === null ? SOURCE.pairing(s) : SOURCE.link(s));

/** Ends a link's program where it ended by itself or was lost: linking a phone fails, and a link starts again, from its session, in a few seconds. */
function lost(env: Dependencies, src: Source, why: string): "end" | "restart" {
  stop(env, src);
  if (src.epoch === null) {
    pair(env, src.device, src.run!, "fail", { why: `WhatsApp's link stopped before the phone linked.\n\nIts program stopped: ${why}` });
    return "end";
  }
  console.warn(`WhatsApp: +${src.account}'s link stopped (${why}) It starts again in ${RESTART}s.`);
  env.DB.sql.exec("update links set link_id = null, port = null, rest = '', beat = ? where account = ? and epoch = ?", now() - NEXT + RESTART, src.account, src.epoch);
  return "restart";
}

/** Does what one line the program said means, `end` or `restart` where it ends the link. */
async function heard(env: Dependencies, src: Source, line: Json): Promise<"end" | "restart" | undefined> {
  const links = linksOf(env);
  // Keeps the session its program sent out, at its `epoch`. A link just linked gets its `epoch` here, and linking the
  // phone is over; one the app no longer keeps it for, as it isn't this start's now, stops.
  const keep = async (data: string): Promise<boolean> => {
    if (src.account === null) return true;
    if (src.epoch === null) {
      try {
        const epoch = (await links.storeSession(src.account, src.device, null, 1, data)) as number;
        env.DB.sql.exec("update links set link_id = ?, port = ?, rest = ? where account = ? and epoch = ?", src.name, src.port, src.rest, src.account, epoch);
        pair(env, src.device, src.run!, "paired", { account: src.account, qr: null, code: null });
        src.epoch = epoch;
      } catch (problem) {
        const why = `+${src.account} linked on the phone, but wasn't kept here: ${problem instanceof Error ? problem.message : String(problem)}`;
        pair(env, src.device, src.run!, "fail", { why: `${why}. Remove it from the phone's Linked devices, and link it again.` });
        return false;
      }
      return true;
    }
    try {
      return await links.storeSession(src.account, src.device, src.epoch, null, data) as boolean;
    } catch (problem) {
      console.warn(`WhatsApp: +${src.account}'s session wasn't kept: ${problem instanceof Error ? problem.message : String(problem)}`);
      return true;
    }
  };
  const pairing = src.epoch === null;
  switch (line.event) {
    case "beat":
      return undefined;
    case "qr":
      if (pairing) shows(env, src.device, src.run!, line);
      return undefined;
    case "unpaired":
      if (!pairing) return undefined;
      pair(env, src.device, src.run!, line.ran_out ? "ran_out" : "fail", { qr: null, code: null, ...(line.ran_out ? {} : { why: line.why }) });
      stop(env, src);
      return "end";
    // The phone linked it: it's linked once its session, which comes next, is kept.
    case "paired":
      src.account = line.account;
      return undefined;
    case "session":
      if (await keep(line.data)) return undefined;
      stop(env, src);
      return "end";
    case "connected":
    case "disconnected":
      if (src.account !== null && src.epoch !== null) links.beat(src.account, src.epoch, line.event);
      return undefined;
    default:
      if (src.account === null) return undefined;
      switch (rules.heard(line.event)) {
        // The phone, or WhatsApp, unlinked it: it stops here, and the app keeps that, for the person to see.
        case "ended":
          if (src.epoch !== null) await links.ended(src.account, src.epoch);
          stop(env, src);
          return "end";
        // Another copy of it connected: it keeps its session and starts again if it's still this one's.
        case "restart":
          if (!(await keep(await ask(env, src, { do: "session" })))) {
            stop(env, src);
            return "end";
          }
          stop(env, src);
          env.DB.sql.exec("update links set link_id = null, port = null, rest = '', beat = ? where account = ? and epoch = ?", now() - NEXT + RESTART, src.account, src.epoch);
          return "restart";
        case "heard":
          links.store(src.account, line);
          return undefined;
      }
  }
}

/** Reads the program once and does what it said. */
async function follow(env: Dependencies, src: Source): Promise<"more" | "end" | "restart"> {
  let got: Awaited<ReturnType<typeof readLink>>;
  try {
    got = await readLink(env, src, src.rest);
  } catch (problem) {
    return lost(env, src, problem instanceof Error ? problem.message : String(problem));
  }
  src.rest = got.rest;
  const [table, key, values] = where(src);
  env.DB.sql.exec(`update ${table} set rest = ?, beat = ? where ${key}`, got.rest, now(), ...values);
  for (const line of got.lines) {
    const outcome = await heard(env, src, line);
    if (outcome) return outcome;
  }
  if (src.epoch !== null) env.DB.sql.exec("update links set rest = ? where account = ? and epoch = ?", src.rest, src.account, src.epoch);
  return got.ended === null ? "more" : lost(env, src, got.ended);
}

/** Starts `account`'s link from its session, on its device, where it's due. */
async function start(env: Dependencies, account: string): Promise<void> {
  try {
    const claimed = await linksOf(env).claim(account);
    if (!claimed) return;
    const live = await open(env, claimed.device, claimed.session, claimed.replaces);
    env.DB.sql.exec("update links set link_id = ?, port = ?, rest = ?, beat = ? where account = ? and epoch = ?", live.name, live.port, live.rest, now(), account, claimed.epoch);
  } catch (problem) {
    console.warn(`WhatsApp: +${account}'s link didn't start: ${problem instanceof Error ? problem.message : String(problem)}`);
  }
}

// How long a link whose start failed or whose program ended waits to start again, and how soon after it ended one starts.
const NEXT = 60;
const RESTART = 5;
// How long one round follows the programs: each is read as it prints, until it's over.
const ROUND_MS = 25_000;

/**
 * One round of the app's links, from its database's alarm: those due start, then every program is followed for the round
 * as it prints. Whether any is left to follow, which sets the alarm again.
 */
async function round(env: Dependencies): Promise<boolean> {
  const links = linksOf(env);
  for (const link of links.running()) {
    if (link.link_id === null ? now() - link.beat >= NEXT : now() - link.beat > STALE) await start(env, link.account);
  }
  const sources: Source[] = [
    ...links.running().filter((l) => l.link_id && l.port).map((l) => ({ device: l.device, name: l.link_id!, port: l.port!, account: l.account, epoch: l.epoch, run: null, rest: l.rest })),
    ...env.DB.sql
      .exec<Pairing>("select * from pairing where state in ('starting', 'pairing') and link_id is not null")
      .toArray()
      .map((p) => ({ device: p.device, name: p.link_id!, port: p.port!, account: p.account, epoch: null, run: p.run, rest: p.rest })),
  ];
  const until = Date.now() + ROUND_MS;
  await Promise.all(
    sources.map(async (src) => {
      while (Date.now() < until && (await follow(env, src)) === "more");
    }),
  );
  return links.running().length > 0 || env.DB.sql.exec("select 1 from pairing where state in ('starting', 'pairing')").toArray().length > 0;
}

// Each minute the alarm is set, so links carry on after a server stopped, and one whose device was off starts again.
export const reconcile = schedule({
  cron: "* * * * *",
  description: "Keeps WhatsApp's links up: sets the alarm that follows them",
  handler: async (env: Dependencies) => {
    if (linksOf(env).running().length > 0) await env.DB.setAlarm(Date.now());
  },
});

// ---- Reading what's kept ----

function standing(link: Link, devices: readonly Device[]): { connected: boolean; state: string; why: string | null; since?: number } {
  if (link.state === "unlinked") {
    return { connected: false, state: "unlinked", since: (link.at ?? 0) * 1000, why: "WhatsApp unlinked it, from the phone or by itself, and what was kept is deleted: link it again" };
  }
  const device = devices.find((d) => d.id === link.device);
  const name = device?.name ?? "a device";
  if (!device?.online) return { connected: false, state: "unreachable", why: `${name} isn't up, so it isn't connected now` };
  if (now() - link.beat > STALE) return { connected: false, state: "restarting", why: `Its link on ${name} stopped, and starts again in a moment` };
  if (link.live === "connected") return { connected: true, state: "connected", why: null };
  if (link.live === "disconnected") return { connected: false, state: "disconnected", why: `Not connected on ${name} right now: it reconnects by itself` };
  return { connected: false, state: "connecting", why: `Connecting on ${name}` };
}

async function accountsOf(env: Env<"DB" | "DEVICES">) {
  const devices = await env.DEVICES.list();
  return all(env.DB.sql).map((link) => {
    const { connected, state, why, since } = standing(link, devices);
    // On its way to connected by itself, it needs nothing of its person.
    const ok = connected || ["connecting", "restarting", "disconnected"].includes(state);
    return { account: `+${link.account}`, ok, state, device: devices.find((d) => d.id === link.device)?.name ?? "a device", ...(why ? { why } : {}), ...(since ? { since } : {}) };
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
  id: string;
  chat: string;
  sender: string;
  sender_name: string | null;
  from_me: number;
  time: number;
  text: string;
};

// A message as the tools give it: when, from whom (You for the user), and what.
const message = (names: Map<string, string>, m: Stored) => ({ id: m.id, time: m.time * 1000, from: m.from_me === 1 ? "You" : nameOf(names, m.sender, m.sender_name), text: m.text });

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
  device: { type: "string", description: "Where it's linked" },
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
    properties: { accounts: { type: "array", items: { type: "object", properties: ACCOUNT_OUT, required: ["account", "device", "ok", "state"] } } },
    required: ["accounts"],
  },
  handler: async (_args, env: Env<"DB" | "DEVICES">) => ({ accounts: await accountsOf(env) }),
});

export const account = query({
  description:
    "One WhatsApp account, by its number as `accounts` lists it: where it's linked and why it isn't connected, when it isn't. It's the Vault's screen of it, where it's signed out of; null once it's gone.",
  args: { type: "object", required: ["account"], properties: { account: { type: "string", description: "Its number, +61..." } } },
  returns: {
    type: "object",
    properties: { account: { anyOf: [{ type: "object", properties: ACCOUNT_OUT }, { type: "null" }] } },
    required: ["account"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">) => ({ account: (await accountsOf(env)).find((a) => a.account === args.account) ?? null }),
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
            device: { type: "string", description: "Where it's linked" },
            connected: { type: "boolean" },
            state: { type: "string", enum: LINK_STATES, description: "Where its link is" },
            why: { type: ["string", "null"], description: "Why it isn't connected" },
            since: { type: "integer", description: "Since when it isn't, where that's known, in milliseconds since 1970" },
            messages: { type: "integer", description: "How many messages are kept" },
            chats: { type: "integer", description: "In how many chats" },
          },
          required: ["account", "device", "connected", "state", "why", "messages", "chats"],
        },
      },
    },
    required: ["accounts"],
  },
  handler: async (_args, env: Env<"DB" | "DEVICES">) => {
    const devices = await env.DEVICES.list();
    const counts = new Map(
      env.DB.sql
        .exec<{ account: string; messages: number; chats: number }>("select account, count(*) as messages, count(distinct chat) as chats from messages group by account")
        .toArray()
        .map((c) => [c.account, c]),
    );
    return {
      accounts: all(env.DB.sql).map((link) => {
        const { connected, state, why, since } = standing(link, devices);
        const count = counts.get(link.account);
        return { account: `+${link.account}`, device: devices.find((d) => d.id === link.device)?.name ?? "a device", connected, state, why, ...(since ? { since } : {}), messages: count?.messages ?? 0, chats: count?.chats ?? 0 };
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
      device: DEVICE,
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
  handler: async (args, env: Dependencies) => {
    const device = (await deviceOf(env, args.device)).id;
    let phone = "";
    if (args.phone) {
      const number = args.phone.trim();
      if (!NUMBER.test(number)) throw new RefusedError(`${JSON.stringify(number)} isn't a phone number`);
      if (!number.startsWith("+") || digits(number).startsWith("0")) throw new RefusedError(`give ${JSON.stringify(number)} with its country code, e.g. +61…`);
      phone = digits(number);
    }
    // A start of linking a phone ends the one under way.
    const before = pairingRow(env, device);
    if (before?.link_id && ["starting", "pairing"].includes(before.state)) stop(env, { device, name: before.link_id });
    const run = (before?.run ?? 0) + 1;
    env.DB.sql.exec(
      "insert into pairing (device, run, state, beat) values (?, ?, 'starting', ?) on conflict (device) do update set run = excluded.run, state = 'starting', qr = null, text = null, code = null, account = null, why = null, link_id = null, port = null, rest = '', beat = excluded.beat",
      device,
      run,
      now(),
    );
    let codes: Json;
    try {
      const live = await open(env, device, "", null);
      env.DB.sql.exec("update pairing set link_id = ?, port = ?, rest = ? where device = ? and run = ?", live.name, live.port, live.rest, device, run);
      // Its program is followed by the database's alarm.
      await env.DB.setAlarm(Date.now());
      codes = await ask(env, live, { do: "pair", phone });
    } catch (problem) {
      const why = problem instanceof Error ? problem.message : String(problem);
      pair(env, device, run, "fail", { why });
      throw new Error(`WhatsApp's link didn't start: ${why}`);
    }
    shows(env, device, run, codes);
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
  args: { type: "object", properties: { device: DEVICE } },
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
  handler: async (args, env: Env<"DB" | "DEVICES">) => {
    const row = pairingRow(env, (await deviceOf(env, args.device)).id);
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
    const sent = await ask(env, running(env, account), { do: "send", to, text: args.text });
    return { to: sent.name as string };
  },
});

export const delete_message = mutation({
  description:
    "Delete one message from the user's own WhatsApp, as Delete for me does: it goes from their phone and linked devices and from what's kept here, and can't be taken back. Nobody else's copy is touched, and it isn't reported: WhatsApp's linked-device protocol has no report. Only a message the user asked to delete. The message is named by its id, as whatsapp_read and whatsapp_search give it, in its chat, so it's never another. Needs the device holding the link to be up.",
  args: {
    type: "object",
    required: ["chat", "id"],
    properties: { account: ACCOUNT, chat: { type: "string", description: CHAT }, id: { type: "string", description: "the message's id, as whatsapp_read gives it" } },
  },
  returns: { type: "object", properties: { chat: { type: "string", description: "The chat it was deleted from, by name" } }, required: ["chat"] },
  handler: async (args, env: Dependencies) => {
    const account = accountOf(env, args.account);
    const { jid, name } = find_(env, account, args.chat);
    const stored = env.DB.sql.exec<Stored>("select * from messages where account = ? and chat = ? and id = ?", account, jid, args.id).toArray()[0];
    if (!stored) throw new RefusedError(`${name} has no message with id ${JSON.stringify(args.id)}: whatsapp_read gives each message's id.`);
    await ask(env, running(env, account), { do: "delete", chat: jid, id: stored.id, sender: stored.sender, from_me: stored.from_me === 1, time: stored.time });
    env.DB.sql.exec("delete from messages where account = ? and chat = ? and id = ?", account, jid, args.id);
    return { chat: name };
  },
});

export const devices = query({
  description: "Your devices that run WhatsApp, by name: where a phone can be linked, or a link moved to.",
  args: { type: "object", properties: {} },
  returns: { type: "object", properties: { devices: { type: "array", items: { type: ["string", "null"] } } }, required: ["devices"] },
  handler: async (_args, env: Env<"DEVICES">) => ({ devices: (await runners(env)).map((d) => d.name) }),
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
        await ask(env, running(env, number), { do: "logout" });
      } catch (problem) {
        throw new Error(`Not signed out, and nothing deleted: ${problem instanceof Error ? problem.message : String(problem)}`);
      }
    }
    if (!(await links.signedOut(number, link.epoch))) throw new RefusedError(`+${number} started again as it was signed out: sign it out again`);
    return { account: `+${number}` };
  },
});

export const move = mutation({
  description:
    "Move a WhatsApp link to another of your devices that runs WhatsApp, without linking again: the phone's Linked devices list doesn't change, and its messages stay. Works when the device it's on is off, where nothing runs it anyway. Says where it went.",
  args: {
    type: "object",
    required: ["to"],
    properties: {
      account: ACCOUNT,
      to: { type: "string", description: "the device to move it to, by its name as whatsapp_devices lists it" },
    },
  },
  returns: {
    type: "object",
    properties: {
      account: { type: "string", description: "Its number, +61..." },
      device: { type: ["string", "null"], description: "Where it is now" },
      stopped: { type: "boolean", description: "Whether it stopped where it was; one that wasn't up had stopped with it" },
    },
    required: ["account", "device", "stopped"],
  },
  handler: async (args, env: Dependencies) => {
    const links = linksOf(env);
    const to = await deviceOf(env, args.to);
    const number = accountOf(env, args.account);
    const link = links.all().find((l) => l.account === number)!;
    if (link.device === to.id) throw new RefusedError(`+${number} is linked on ${to.name ?? "a device"} already`);
    // Stopped where it was first, with its session kept. A device that isn't up can't be asked: it ended its link with itself.
    let stopped = link.state !== null;
    if (!stopped) {
      try {
        const live = running(env, number);
        await links.storeSession(number, link.device, link.epoch, null, await ask(env, live, { do: "session" }));
        await env.DEVICES.call(link.device, "link_stop", { name: live.name });
        stopped = true;
      } catch {
        stopped = false;
      }
    }
    if (!links.move(number, link.epoch, to.id)) throw new RefusedError(`+${number} changed on its device as it moved: nothing moved, so move it again`);
    // The alarm starts it on its device, which is looked for again each minute if it isn't up now.
    await env.DB.setAlarm(Date.now());
    return { account: `+${number}`, device: to.name, stopped };
  },
});
