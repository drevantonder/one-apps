// Device Load: live CPU, GPU, memory, disk and container metrics for each of a person's computers (via each device's
// `load_now` tool) plus charger state (`device.power` / `power`), shown as the Device Load app and Home Screen widget.
//
// Online devices are queried in parallel (falling back to the last cached reading if one times out within `ASKED_MS`);
// offline devices and their `seen` timestamps come directly from `env.DEVICES.list({ user })` (the same edge presence
// data Sign-In uses), never from cached readings.
import { defineApp, mutation, onEvent, query, RefusedError, schedule, type CallContext, type Env, type JsonObject, type ObjectSchema } from "one";
import { layout } from "./widget.ts";

// How long a device has to answer.
const ASKED_MS = 3_000;

interface Space {
  readonly used: number;
  readonly total: number;
}

/** What a device says of itself, and where this puts what it's called and when. */
export interface Reading {
  readonly device: string;
  readonly name: string | null;
  readonly at?: number;
  readonly problem?: string;
  readonly seen?: number;
  readonly os?: string;
  readonly processors?: number;
  readonly load?: readonly (number | null)[];
  readonly container?: string;
  readonly since?: number;
  readonly memory?: Space | null;
  readonly disk?: Space | null;
  readonly cpu?: readonly number[];
  readonly gpu?: readonly number[];
  readonly containers?: readonly { readonly name: string; readonly kind: string; readonly memory: Space }[];
}

const space = {
  anyOf: [
    {
      type: "object",
      properties: { used: { type: "integer", description: "In bytes" }, total: { type: "integer", description: "In bytes" } },
      required: ["used", "total"],
    },
    { type: "null" },
  ],
} as const;
const busy = { type: "array", items: { type: "integer" }, description: "Percent busy every 5 seconds over the last two minutes, oldest first" } as const;

const reading: ObjectSchema = {
  type: "object",
  properties: {
    device: { type: "string", description: "Its device key" },
    name: { type: ["string", "null"] },
    at: { type: "integer", description: "When this reading was taken, in milliseconds since 1970" },
    problem: { type: "string", description: "Why it isn't measured now: it's off, or it couldn't say" },
    seen: { type: "integer", description: "When one that's off was last seen, in milliseconds since 1970" },
    os: { type: "string", description: "linux, macos or windows" },
    processors: { type: "integer" },
    load: { type: "array", items: { type: "number" }, description: "Load average over 1, 5 and 15 minutes" },
    container: { type: "string", description: "If it is a container, its name on its host, which doesn't list it again" },
    since: { type: "integer", description: "When it started, in seconds since 1970" },
    memory: space,
    disk: space,
    cpu: busy,
    gpu: { ...busy, description: "The same of its GPU, if it has one" },
    containers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          kind: { type: "string" },
          memory: { ...space, description: "A total of 0 has no limit of its own" },
        },
        required: ["name", "kind", "memory"],
      },
    },
  },
  required: ["device", "name"],
};

// ---- Readings ----

const METERED = new Set(["linux", "macos", "windows"]);

interface Stored {
  readonly name: string | null;
  readonly at: number;
  readonly measured: JsonObject;
}

function stored(env: Env<"DB">): Map<string, Stored> {
  const rows = env.DB.sql
    .exec<{ device: string; name: string | null; at: number; reading: string }>("select device, name, at, reading from readings")
    .toArray();
  return new Map(rows.map((r) => [r.device, { name: r.name, at: r.at, measured: JSON.parse(r.reading) as JsonObject }]));
}

// What a device says of itself now, or, if it doesn't say, its last reading, with its age, or the problem if it has none.
async function ask(env: Env<"DEVICES">, device: { id: string; name: string | null }): Promise<JsonObject> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      env.DEVICES.call<JsonObject>(device.id, "load_now"),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("It didn't answer.")), ASKED_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function measure(env: Env<"DEVICES">, device: { id: string; name: string | null }, before: Stored | undefined): Promise<Reading> {
  const base = { device: device.id, name: device.name };
  try {
    return { ...(await ask(env, device)), ...base, at: Date.now() } as Reading;
  } catch (why) {
    // A prior good reading, with its age, if the device fails now; the problem only if there's none.
    if (before) return { ...before.measured, ...base, at: before.at } as Reading;
    return { ...base, problem: why instanceof Error ? why.message : String(why) };
  }
}

function userOf(ctx: CallContext): `users/${string}` | undefined {
  return ctx.subject?.startsWith("users/") ? (ctx.subject as `users/${string}`) : undefined;
}

// Lists each of the caller's metered devices (or just `only` by name/key): live readings for online devices,
// and offline devices with their `lastSeen` from edge presence (the same source Sign-In uses).
async function devices(env: Env<"DB" | "DEVICES">, ctx: CallContext, only?: string): Promise<Reading[]> {
  const matches = (key: string, name: string | null) => only === undefined || only === key || (name ?? "").toLowerCase() === only.toLowerCase();
  const user = userOf(ctx);
  // Only computers have a meter (`load_now`): phones and browsers are excluded.
  const all = (await env.DEVICES.list(user ? { user } : undefined)).filter((d) => METERED.has(d.os) && matches(d.id, d.name));
  const kept = stored(env);
  const live = await Promise.all(all.filter((d) => d.online).map((d) => measure(env, d, kept.get(d.id))));
  const off: Reading[] = all
    .filter((d) => !d.online)
    .map((d) => ({ device: d.id, name: d.name, os: d.os, problem: "It's off.", ...(d.lastSeen != null && { seen: d.lastSeen }) }));
  return withoutDevices([...live, ...off]).sort((a, b) => (a.name ?? "").toLowerCase().localeCompare((b.name ?? "").toLowerCase()));
}

// A container that is a device itself is listed as that device, with its own readings, and not again under its host.
// One that's on says it's a container; one that's off, as a server is while it restarts on an update, says nothing, so
// it's known by its name, which is its host name, as the container's is.
function withoutDevices(all: Reading[]): Reading[] {
  const own = new Set(all.map((d) => d.container ?? d.name));
  return all.map((d) => ({ ...d, containers: (d.containers ?? []).filter((c) => !own.has(c.name)) }));
}

/** Each device that says whether it's on its charger. */
function power(env: Env<"DB">) {
  return env.DB.sql
    .exec<{ device: string; name: string | null; charging: number; since: number }>("select device, name, charging, since from power order by name")
    .toArray()
    .map((r) => ({ ...r, charging: r.charging === 1 }));
}

export const now = query({
  maxAge: 5,
  description:
    "Every device of yours that's measured, on or not, and how busy each is now: its memory, CPU, GPU and disk space, and the containers it hosts; and whether each device that says so, as a phone does, is on its charger, and since when. Asks each device for its meter at once, and lists one that doesn't answer in three seconds with its last reading. Use it to pick a device or server with room for a desktop, a model or a build, or to know whether someone's phone is charging.",
  args: {
    type: "object",
    properties: { device: { type: "string", description: "only the device with this name or device key; default every device" } },
  },
  returns: {
    type: "object",
    properties: {
      devices: { type: "array", items: reading },
      power: {
        type: "array",
        items: {
          type: "object",
          properties: {
            device: { type: "string", description: "Its device key" },
            name: { type: ["string", "null"] },
            charging: { type: "boolean", description: "Whether it's on its charger" },
            since: { type: "integer", description: "Since when, in milliseconds since 1970" },
          },
          required: ["device", "name", "charging", "since"],
        },
      },
    },
    required: ["devices", "power"],
  },
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => ({ devices: await devices(env, ctx, args.device), power: power(env) }),
});

function recordPower(env: Env<"DB">, device: string, name: string | null, charging: boolean): number {
  // Since when is kept while it says the same again.
  const { since } = env.DB.sql
    .exec<{ since: number }>(
      `insert into power (device, name, charging, since) values (?, ?, ?, ?)
       on conflict (device) do update set name = excluded.name, charging = excluded.charging,
         since = case when power.charging = excluded.charging then power.since else excluded.since end
       returning since`,
      device, name, charging ? 1 : 0, Date.now(),
    )
    .one();
  return since;
}

/** Records a device's charger state when it publishes the platform `device.power` event. */
export const onDevicePower = onEvent<{ device: string; name?: string | null; charging: boolean }, "DB">({
  event: "device.power",
  handler: (payload, env) => {
    recordPower(env, payload.device, payload.name ?? null, payload.charging);
  },
});

export const power_ = mutation({
  name: "power",
  changes: ["now"],
  description:
    "Says whether the device calling is on its charger, as the One App on an iPhone does when a Shortcuts automation runs its On Charger as it's plugged in or unplugged.",
  args: {
    type: "object",
    properties: {
      charging: { type: "boolean", description: "Whether it's on its charger" },
      name: { type: "string", description: "What the device is called" },
    },
    required: ["charging"],
  },
  returns: {
    type: "object",
    properties: { since: { type: "integer", description: "Since when it has been so, in milliseconds since 1970" } },
    required: ["since"],
  },
  handler: (args, env: Env<"DB">, ctx) => {
    const device = ctx.caller.kind === "person" ? ctx.caller.device : undefined;
    if (!device) throw new RefusedError("Only a device says whether it's on its charger.");
    return { since: recordPower(env, device, args.name ?? null, args.charging) };
  },
});

export const widget = query({
  maxAge: 60,
  description: "Device Load's widget, as a layout: how busy each device is, at a glance",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2", "4x4"] } } },
  returns: { type: "object", properties: { part: { type: "string" } }, required: ["part"] },
  handler: async (args, env: Env<"DB" | "DEVICES">, ctx) => layout(await devices(env, ctx), args.size ?? "4x4"),
});

/** Caches each online computer's latest reading every 10 minutes (used as fallback if a live query times out) and prunes removed devices. */
export const keep = schedule({
  cron: "*/10 * * * *",
  description: "Keeps each device's last reading",
  async handler(env: Env<"DB" | "DEVICES">, ctx: CallContext) {
    const user = userOf(ctx);
    const all = await env.DEVICES.list(user ? { user } : undefined);
    const known = new Set(all.map((d) => d.id));
    for (const row of env.DB.sql.exec<{ device: string }>("select device from readings").toArray()) {
      if (!known.has(row.device)) env.DB.sql.exec("delete from readings where device = ?", row.device);
    }
    const on = all.filter((d) => d.online && METERED.has(d.os));
    await Promise.all(
      on.map(async (device) => {
        const measured = await ask(env, device).catch(() => null);
        if (measured === null) return;
        env.DB.sql.exec(
          "insert into readings (device, name, at, reading) values (?, ?, ?, ?) on conflict (device) do update set name = excluded.name, at = excluded.at, reading = excluded.reading",
          device.id, device.name, Date.now(), JSON.stringify(measured),
        );
      }),
    );
  },
});

export const app = defineApp({
  name: "device-load",
  title: "Device Load",
  subtitle: "How busy your devices are",
  about:
    "See each device's memory, CPU, GPU and disk at a glance, with a widget for your Home Screen. Your AI uses it to pick a device with room for heavy work.",
  category: "Devices",
  icon: "client/icon.svg",
  migrations: [
    "create table power (device text primary key, name text, charging integer not null, since integer not null)",
    // Cached last reading per device, used as a fallback if an online device temporarily times out.
    "create table readings (device text primary key, name text, at integer not null, reading text not null)",
  ],
  widgets: [{ name: "Device Load", query: widget, sizes: ["4x4", "4x2", "2x2"] }],
});
