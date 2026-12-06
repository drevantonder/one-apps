// Apple Calendar: the user's Apple Calendar on their Mac, through the One App there. Its helper is a small app of its
// own, built and signed with a Developer ID by `tooling/mac-helper` from `server/bin/helper/`, which the One App on the
// Mac runs as an MCP server over stdio (`env.MCP`), fetched from where `server/checksums.json` names its build. Each of
// its tools is a function of the helper's. A Mac's person allows that helper alone, under its own name.
import { defineApp, mutation, query, RefusedError, type Env, type JsonObject, type JsonValue, type ObjectSchema } from "one";
import build from "./checksums.json" with { type: "json" };

export const app = defineApp({
  name: "apple-calendar",
  title: "Apple Calendar",
  subtitle: "Your Mac's calendar",
  about: "Your AI sees what's on in Apple Calendar, and adds, moves or deletes events, through your Mac.",
  category: "Connectors",
  icon: "icon.png",
});

const HELPER = {
  ...build["server/bin/helper/macos-aarch64"],
  program: "Apple Calendar for the One App.app/Contents/MacOS/helper",
};

// ---- On the Mac ----

/** Asks the helper for `tool`: its answer, or a refusal saying what it said. */
export const helper = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["tool", "arguments"], properties: { tool: { type: "string" }, arguments: { type: "object" } } },
  handler: (args, env: Env<"MCP">) => env.MCP.call(HELPER, args.tool, args.arguments as JsonObject),
});

// ---- On the server ----

// The helper's answer, from the caller's first Mac that has the One App open.
async function ask(env: Env<"DEVICES">, tool: string, args: JsonObject): Promise<JsonValue> {
  const mac = (await env.DEVICES.list()).find((d) => d.online && d.os === "macos");
  if (!mac) throw new RefusedError("None of your Macs has the One App open: Apple Calendar is reached through it.");
  return env.DEVICES.call(mac.id, "helper", { tool, arguments: args });
}

const time = "an ISO 8601 date (2026-11-01) or date-time (2026-11-01T09:00); without an offset, in the Mac's time zone";
const id = {
  type: "string",
  description: "the event's id, as apple-calendar_events gives it; a repeating event's names one occurrence",
} as const;
const future = {
  type: "boolean",
  description: "for a repeating event: this occurrence and every later one, not just this one",
} as const;
const fields = {
  title: { type: "string", description: "what it is, as the calendar shows it" },
  start: {
    type: "string",
    description:
      "when it starts: an ISO 8601 date-time (2026-11-01T09:00, in the Mac's time zone without an offset), or a date (2026-11-01) for an all-day event",
  },
  end: {
    type: "string",
    description: "when it ends: an ISO 8601 date-time, or an all-day event's last day; default an hour after start, or the same day",
  },
  all_day: { type: "boolean", description: "an all-day event; a date as start makes one too" },
  calendar: {
    type: "string",
    description: "a calendar's name, as apple-calendar_calendars lists them; default the Mac's default calendar",
  },
  location: { type: "string", description: "where, as text: an address or a room" },
  notes: { type: "string", description: "more detail, as plain text" },
} as const;

// An event as EventKit has it. What it doesn't have is left out.
const event: ObjectSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "For apple-calendar_update or apple-calendar_delete; a repeating event's names this occurrence" },
    title: { type: "string" },
    calendar: { type: "string", description: "Its calendar's name" },
    start: { type: "string", description: "ISO 8601, in the Mac's time zone: a date for an all-day event" },
    end: { type: "string", description: "ISO 8601, in the Mac's time zone: an all-day event's last day" },
    all_day: { type: "boolean" },
    repeats: { type: "boolean" },
    location: { type: "string" },
    notes: { type: "string" },
    url: { type: "string" },
    attendees: { type: "array", items: { type: "string" }, description: "Each one's name, or address" },
  },
  required: ["id", "title", "start", "end"],
};

export const calendars = query({
  description:
    "Every calendar on the Mac, and where each syncs (iCloud, Google, Exchange). Use a name as calendar in apple-calendar_events or apple-calendar_create; only writable ones take new events.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      calendars: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            id: { type: "string" },
            account: { type: "string", description: "Where it syncs: iCloud, Google, Exchange" },
            writable: { type: "boolean", description: "Whether it takes new events" },
            default: { type: "boolean", description: "Whether it's the Mac's default calendar" },
          },
          required: ["name", "id", "writable"],
        },
      },
    },
    required: ["calendars"],
  },
  handler: async (_args, env: Env<"DEVICES">) => ({ calendars: await ask(env, "calendars", {}) }),
});

export const events = query({
  description:
    "Events between from and to, by default the coming week, earliest first, from every calendar or one, as EventKit has them, times in the Mac's time zone. Use it to see what's on today or this week, search for an event, or for an event's id to update or delete.",
  args: {
    type: "object",
    properties: {
      from: { type: "string", description: `the range's start: ${time}; default the start of today` },
      to: { type: "string", description: `the range's end: ${time}; a date includes that whole day; default a week after from` },
      calendar: {
        type: "string",
        description: "only this calendar, by its name as apple-calendar_calendars lists them; default every calendar",
      },
      query: { type: "string", description: "only events whose title, location or notes contain this text, any case" },
      limit: { type: "integer", description: "at most this many, the earliest; default 200. For more, narrow from and to" },
    },
  },
  returns: { type: "object", properties: { events: { type: "array", items: event } }, required: ["events"] },
  handler: async (args, env: Env<"DEVICES">) => ({ events: await ask(env, "events", args) }),
});

export const create = mutation({
  description:
    "Add an event to one of the Mac's calendars, which syncs it to that calendar's account; invitees aren't added. Gives back the new event as apple-calendar_events lists it, with its id for apple-calendar_update or apple-calendar_delete.",
  args: { type: "object", required: ["title", "start"], properties: fields },
  returns: event,
  handler: (args, env: Env<"DEVICES">) => ask(env, "create", args) as Promise<JsonObject>,
});

export const update = mutation({
  description: "Change an event: only the fields given change, and moving start keeps its length unless end is given too. Gives back the event as it is now.",
  args: {
    type: "object",
    required: ["id"],
    properties: {
      ...fields,
      id,
      future,
      calendar: { type: "string", description: "move it to this calendar, by its name as apple-calendar_calendars lists them" },
    },
  },
  returns: event,
  handler: (args, env: Env<"DEVICES">) => ask(env, "update", args) as Promise<JsonObject>,
});

export const delete_ = mutation({
  name: "delete",
  description:
    "Delete an event from its calendar, or one occurrence of a repeating event (with future, every later one too). It can't be undone: the calendar's account deletes it everywhere.",
  args: { type: "object", required: ["id"], properties: { id, future } },
  returns: {
    type: "object",
    properties: { id: { type: "string", description: "The event it deleted" } },
    required: ["id"],
  },
  handler: async (args, env: Env<"DEVICES">) => {
    await ask(env, "delete", args);
    return { id: args.id };
  },
});
