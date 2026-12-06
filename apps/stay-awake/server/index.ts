// Stay Awake: a Mac it's on for doesn't sleep while it's plugged in, even with its lid shut and its display off, so its
// person's other devices and their agents can still reach it. On battery it sleeps as usual. Each of its person's Macs
// where the One App is open does it itself, in this app's `placement: "device"` functions (`env.SHELL`).
//
// `caffeinate -s` keeps a Mac from sleeping, lid shut or not, and macOS honours that only on power. It runs as a launchd
// agent of the Mac's user (`~/Library/LaunchAgents/app.theone.stay-awake.plist`, kept alive by launchd), not as a
// program of the app's: so the Mac stays held while the app restarts or updates, and it can still be reached to fix
// it. Stay Awake is on for a Mac while the agent's there.
import { defineApp, mutation, query, RefusedError, type Env, type ObjectSchema } from "one";

const LABEL = "app.theone.stay-awake";

// A Mac that goes off or comes back says nothing, and "Seen 2 minutes ago" ages, so the Home Screen asks again this
// often (seconds) while the widget shows.
const REFRESH = 60;

// Says, a word a line, whether the agent is there (`on`), whether its caffeinate asserts PreventSystemSleep, as
// `pmset -g assertions` lists it, "pid 123(caffeinate): [0x…] 00:01:02 PreventSystemSleep named: …" (`holding`), and
// whether the Mac is on power, which pmset's first line of `-g ps` names: "Now drawing from 'AC Power'".
const STATUS = `agent=gui/$(id -u)/${LABEL}
if launchctl print "$agent" >/dev/null 2>&1; then
  echo on
  pid=$(launchctl print "$agent" | awk '/^[[:space:]]*pid = /{print $3; exit}')
  [ -n "$pid" ] && pmset -g assertions | grep -q "pid $pid(caffeinate):.*PreventSystemSleep" && echo holding
fi
pmset -g ps | head -1 | grep -q "AC Power" && echo plugged_in
exit 0`;

// The agent is left as it is when it's there already, so the Mac is never held twice, nor let go meanwhile.
const ON = `plist=~/Library/LaunchAgents/${LABEL}.plist
if ! launchctl print gui/$(id -u)/${LABEL} >/dev/null 2>&1; then
  mkdir -p ~/Library/LaunchAgents
  cat > "$plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/caffeinate</string>
    <string>-s</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
</dict>
</plist>
PLIST
  launchctl bootstrap gui/$(id -u) "$plist"
fi`;

const OFF = `launchctl bootout gui/$(id -u)/${LABEL} 2>/dev/null
rm -f ~/Library/LaunchAgents/${LABEL}.plist
exit 0`;

/** How Stay Awake stands on a Mac. */
interface Standing {
  readonly on: boolean;
  readonly holding: boolean;
  readonly plugged_in: boolean;
}

const standing: ObjectSchema = {
  type: "object",
  properties: {
    on: { type: "boolean", description: "Whether Stay Awake is on for it" },
    holding: { type: "boolean", description: "Whether it's keeping it from sleeping now" },
    plugged_in: { type: "boolean", description: "Whether it's plugged in: on battery it sleeps as usual" },
  },
  required: ["on", "holding", "plugged_in"],
};

const deviceArg = {
  type: "string",
  description: "the Mac, by name, as `macs` names it; else the first of yours with the One App open",
} as const;

// ---- On the Mac ----

async function run(env: Env<"SHELL" | "DEVICE">, script: string): Promise<string> {
  const ran = await env.SHELL.run(script, { timeout: 30 });
  if (ran.exit !== 0) throw new Error(`${env.DEVICE.name} couldn't do it: ${ran.stderr.trim()}`);
  return ran.stdout;
}

async function standingOn(env: Env<"SHELL" | "DEVICE">): Promise<Standing> {
  const said = (await run(env, STATUS)).split(/\s+/);
  return { on: said.includes("on"), holding: said.includes("holding"), plugged_in: said.includes("plugged_in") };
}

/** How Stay Awake stands on this Mac. */
export const macStatus = query({
  internal: true,
  placement: "device",
  args: { type: "object" },
  handler: (_args, env: Env<"SHELL" | "DEVICE">) => standingOn(env),
});

/** Turns Stay Awake on or off on this Mac, and gives how it stands after. */
export const macSet = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["on"], properties: { on: { type: "boolean" } } },
  handler: async (args, env: Env<"SHELL" | "DEVICE">) => {
    await run(env, args.on ? ON : OFF);
    return standingOn(env);
  },
});

// ---- On the server ----

interface Mac {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
}

const macs_ = async (env: Env<"DEVICES">): Promise<Mac[]> => (await env.DEVICES.list()).filter((d) => d.os === "macos");

// The caller's Mac called `name`, or the first of theirs with the One App open.
async function pick(env: Env<"DEVICES">, name: string | undefined): Promise<Mac> {
  const open = (await macs_(env)).filter((d) => d.online);
  if (open.length === 0) throw new RefusedError("None of your Macs has the One App open.");
  if (name === undefined) return open[0]!;
  const found = open.find((d) => d.name.toLowerCase() === name.toLowerCase());
  if (found) return found;
  throw new RefusedError(`None of your Macs with the One App open is called ${name}: they're ${open.map((d) => d.name).join(", ")}.`);
}

export const status = query({
  description:
    "Whether Stay Awake is on for a Mac, whether it's keeping it from sleeping now, and whether it's plugged in: a Mac on battery sleeps as usual.",
  args: { type: "object", properties: { device: deviceArg } },
  returns: standing,
  handler: async (args, env: Env<"DEVICES">) => env.DEVICES.call<Standing>((await pick(env, args.device)).id, "macStatus"),
});

export const set = mutation({
  description:
    "Turn Stay Awake on or off for a Mac. On, it doesn't sleep while it's plugged in, even with its lid shut; off, it sleeps as usual. Gives how it stands after.",
  args: { type: "object", required: ["on"], properties: { on: { type: "boolean" }, device: deviceArg } },
  returns: standing,
  handler: async (args, env: Env<"DEVICES">) => env.DEVICES.call<Standing>((await pick(env, args.device)).id, "macSet", { on: args.on }),
});

interface MacStanding extends Partial<Standing> {
  readonly name: string;
  readonly device: string;
  readonly problem?: string;
}

// Each of the caller's Macs, asked together: one that's off, or doesn't answer, says why.
async function macStandings(env: Env<"DEVICES">): Promise<MacStanding[]> {
  return Promise.all(
    (await macs_(env)).map(async (mac): Promise<MacStanding> => {
      const named = { name: mac.name, device: mac.id };
      if (!mac.online) return { ...named, problem: "off" };
      try {
        return { ...named, ...(await env.DEVICES.call<Standing>(mac.id, "macStatus")) };
      } catch (why) {
        return { ...named, problem: why instanceof Error ? why.message : String(why) };
      }
    }),
  );
}

export const macs = query({
  description:
    "Every Mac Stay Awake is installed on, by name, and how each stands, as stay-awake_status says it; a Mac that's off has a problem saying so, and one that can't be asked has what went wrong.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      macs: {
        type: "array",
        items: {
          type: "object",
          properties: {
            ...standing.properties,
            name: { type: ["string", "null"] },
            device: { type: "string", description: "The Mac's device id" },
            problem: { type: "string", description: "Why it couldn't be asked: off, or what went wrong" },
          },
          required: ["name"],
        },
      },
    },
    required: ["macs"],
  },
  handler: async (_args, env: Env<"DEVICES">) => ({ macs: await macStandings(env) }),
});

// Each Mac's switch, with a grey line saying how it stands.
export const widget = query({
  description: "Stay Awake's widget, as a layout: each Mac it's on for, with a switch",
  args: { type: "object", properties: { size: { type: "string", enum: ["2x2", "4x2"] } } },
  returns: { type: "object", properties: { part: { type: "string" } }, required: ["part"] },
  handler: async (_args, env: Env<"DEVICES">) => {
    const rows = (await macStandings(env)).map((mac) => {
      const says = mac.problem
        ? null
        : !mac.on
          ? "Sleeps as usual"
          : mac.plugged_in
            ? "Awake while plugged in"
            : "On battery, so it sleeps as usual";
      const switch_ = { part: "switch", label: mac.name, on: mac.on === true, tool: "set", inputs: { device: mac.name } };
      const line = { part: "text", text: says, size: "sm", tone: "muted", lines: 1 };
      return { part: "column", gap: 2, dim: mac.problem !== undefined, parts: says ? [switch_, line] : [switch_] };
    });
    return rows.length === 0
      ? { part: "text", text: "No Mac has Stay Awake yet.", size: "sm", tone: "muted", refresh: REFRESH }
      : { part: "column", gap: 8, refresh: REFRESH, parts: rows };
  },
});

export const app = defineApp({
  name: "stay-awake",
  title: "Stay Awake",
  subtitle: "Keep a Mac online",
  about: "Keeps a Mac awake while it's plugged in, even with its lid shut, so your other devices and your AI can reach it. On battery it sleeps as usual.",
  category: "Devices",
  icon: "client/icon.svg",
  // Its switch is a group on a device's page in Settings, which shows it where the device is a Mac.
  settings: [{ in: "device", component: "mac", kinds: ["app"] }],
  widgets: [{ name: "Stay Awake", query: widget, sizes: ["2x2", "4x2"] }],
});
