// Server Load: how busy a person's computers and the network's servers are, each as it says itself (the device's own
// tool `load_now`, which the One App on a computer and `one` on a server answer), and whether a device is on its
// charger, as it says with `power`; said in words, and shown as the app Device Activity and its widget.
//
// A device is asked for its meter when someone asks, all at once, and one that doesn't answer in `ASKED_MS` is listed
// with its last reading. A reading is kept in the database only every ten minutes, by the schedule, so a device that's
// off is listed with when it last answered, and a server that starts again knows each device's last: a write for each
// reading kept a transaction in the bucket for each, about 8,000 a day (4 Dec). Asking only reads.
import { defineApp, mutation, onEvent, query, RefusedError, schedule, type Env, type JsonObject, type ObjectSchema } from "one";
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

// Every device of the caller's, or the one named `only` (by name or key): what it says now, and for one that's off, when
// it last said, as Task Manager and Activity Monitor show the device they run on and a person doesn't wonder where one went.
async function devices(env: Env<"DB" | "DEVICES">, only?: string): Promise<Reading[]> {
  const matches = (key: string, name: string | null) => only === undefined || only === key || (name ?? "").toLowerCase() === only.toLowerCase();
  // Only a computer or a server has a meter (`load_now`): a phone or a browser isn't asked, nor waited on.
  const on = (await env.DEVICES.list()).filter((d) => d.online && METERED.has(d.os) && matches(d.id, d.name));
  const kept = stored(env);
  const keys = new Set(on.map((d) => d.id));
  const live = await Promise.all(on.map((d) => measure(env, d, kept.get(d.id))));
  const off: Reading[] = [...kept]
    .filter(([key, s]) => !keys.has(key) && matches(key, s.name))
    .map(([key, s]) => ({ device: key, name: s.name, problem: "It's off.", seen: s.at }));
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
  handler: async (args, env: Env<"DB" | "DEVICES">) => ({ devices: await devices(env, args.device), power: power(env) }),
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
  description: "Device Activity's widget, as a layout: how busy each device is, at a glance",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2", "4x4"] } } },
  returns: { type: "object", properties: { part: { type: "string" } }, required: ["part"] },
  handler: async (args, env: Env<"DB" | "DEVICES">) => layout(await devices(env), args.size ?? "4x4"),
});

/** Keeps each device's reading in the database every ten minutes, for one that's off to be listed with when it last answered. */
export const keep = schedule({
  cron: "*/10 * * * *",
  description: "Keeps each device's last reading",
  async handler(env: Env<"DB" | "DEVICES">) {
    const on = (await env.DEVICES.list()).filter((d) => d.online);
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
  name: "server-load",
  title: "Device Activity",
  subtitle: "How busy your devices are",
  about:
    "See each device's memory, CPU, GPU and disk at a glance, with a widget for your Home Screen. Your AI uses it to pick a device with room for heavy work.",
  category: "Devices",
  icon: "client/icon.svg",
  migrations: [
    "create table power (device text primary key, name text, charging integer not null, since integer not null)",
    // Each device's last reading, by its device key, with its name, so one that's off is still listed.
    "create table readings (device text primary key, name text, at integer not null, reading text not null)",
  ],
  widgets: [{ name: "Device Activity", query: widget, sizes: ["4x4", "4x2", "2x2"] }],
});
