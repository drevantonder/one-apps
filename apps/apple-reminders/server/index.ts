// Apple Reminders: the user's reminders on their Mac, through the One App there. Its helper is a small app of its own, built and signed with
// a Developer ID by `tooling/mac-helper` from `server/bin/helper/`, which the One App on the Mac runs as an MCP server
// over stdio (`env.MCP`), fetched from where `server/checksums.json` names its build. Each of its tools is a function of
// the helper's. A Mac's person allows that helper alone, under its own name.
import { defineApp, mutation, query, RefusedError, type Env, type JsonObject, type JsonValue, type ObjectSchema } from "one";
import build from "./checksums.json" with { type: "json" };

export const app = defineApp({
  name: "apple-reminders",
  title: "Apple Reminders",
  subtitle: "Your Mac's reminders",
  about: "Your AI adds, changes and ticks off your Apple Reminders, through your Mac, so they're on your iPhone too.",
  category: "Connectors",
  icon: "icon.png",
});

const HELPER = {
  ...build["server/bin/helper/macos-aarch64"],
  program: "Apple Reminders for the One App.app/Contents/MacOS/helper",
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
  if (!mac) throw new RefusedError("None of your Macs has the One App open: Apple Reminders is reached through it.");
  return env.DEVICES.call(mac.id, "helper", { tool, arguments: args });
}

const id = { type: "string", description: "the reminder's id, as apple-reminders_list gives it" } as const;
const priority = { type: "string", enum: ["high", "medium", "low", "none"], description: "high, medium, low or none" } as const;
// A reminder, with only what it has.
const reminder: ObjectSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "For apple-reminders_update or apple-reminders_delete" },
    title: { type: "string" },
    list: { type: "string", description: "Its list's name" },
    due: { type: "string", description: "An ISO 8601 date, or with a time a date-time in the Mac's time zone" },
    priority: { type: "string", enum: ["high", "medium", "low"] },
    notes: { type: "string" },
    completed: { type: "string", description: "When it was done, in ISO 8601, if it was" },
  },
  required: ["id", "title"],
};

export const lists = query({
  description:
    "Every reminder list, and where each syncs (iCloud, Exchange). Use a name as list in apple-reminders_list or apple-reminders_create.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      lists: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            id: { type: "string" },
            account: { type: "string", description: "Where it syncs: iCloud, Exchange" },
            default: { type: "boolean", description: "Whether it's the Mac's default list" },
          },
          required: ["name", "id"],
        },
      },
    },
    required: ["lists"],
  },
  handler: async (_args, env: Env<"DEVICES">) => ({ lists: await ask(env, "lists", {}) }),
});

export const list = query({
  description:
    "Reminders and to-dos not yet done, soonest due first and those with no due date last, from every list or one; completed ones too if asked. Use it to search them, or for one's id to update or delete.",
  args: {
    type: "object",
    properties: {
      list: { type: "string", description: "only this list, by its name as apple-reminders_lists lists them; default every list" },
      until: {
        type: "string",
        description: "only those due by then: an ISO 8601 date (2026-11-01, the whole day) or date-time (2026-11-01T09:00)",
      },
      query: { type: "string", description: "only those whose title or notes contain this text, any case" },
      completed: { type: "boolean", description: "include completed reminders too" },
      limit: { type: "integer", description: "at most this many, the soonest due; default 100. For more, narrow by list, until or query" },
    },
  },
  returns: { type: "object", properties: { reminders: { type: "array", items: reminder } }, required: ["reminders"] },
  handler: async (args, env: Env<"DEVICES">) => ({ reminders: await ask(env, "list", args) }),
});

export const create = mutation({
  description:
    "Add a reminder to a list, which syncs to the user's other Apple devices; a due time alerts them then. Gives back the new reminder as apple-reminders_list gives them, with its id for apple-reminders_update or apple-reminders_delete.",
  args: {
    type: "object",
    required: ["title"],
    properties: {
      title: { type: "string", description: "what to be reminded of, as the list shows it" },
      list: { type: "string", description: "a list's name, as apple-reminders_lists lists them; default the Mac's default list" },
      due: {
        type: "string",
        description:
          "an ISO 8601 date (2026-11-01), or a date-time (2026-11-01T09:00, in the Mac's time zone without an offset) to be alerted then",
      },
      notes: { type: "string", description: "more detail, as plain text" },
      priority,
    },
  },
  returns: reminder,
  handler: (args, env: Env<"DEVICES">) => ask(env, "create", args) as Promise<JsonObject>,
});

export const update = mutation({
  description: "Change a reminder, or mark it done with completed: only the fields given change. Gives back the reminder as it is now.",
  args: {
    type: "object",
    required: ["id"],
    properties: {
      id,
      title: { type: "string", description: "a new title" },
      list: { type: "string", description: "move it to this list, by its name as apple-reminders_lists lists them" },
      due: { type: "string", description: "an ISO 8601 date or date-time, or none to clear it" },
      notes: { type: "string", description: "new notes, in place of the old" },
      priority,
      completed: { type: "boolean", description: "true marks it done; false makes it not done again" },
    },
  },
  returns: reminder,
  handler: (args, env: Env<"DEVICES">) => ask(env, "update", args) as Promise<JsonObject>,
});

export const delete_ = mutation({
  name: "delete",
  description:
    "Delete a reminder from its list, on every Apple device. It can't be undone; to tick one off instead, apple-reminders_update with completed.",
  args: { type: "object", required: ["id"], properties: { id } },
  returns: {
    type: "object",
    properties: { id: { type: "string", description: "The reminder it deleted" } },
    required: ["id"],
  },
  handler: async (args, env: Env<"DEVICES">) => {
    await ask(env, "delete", args);
    return { id: args.id };
  },
});
