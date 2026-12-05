// Apple Contacts: the user's contacts on their Mac, through the One App there. Its helper is a small app of its own, built and signed with
// a Developer ID by `tooling/mac-helper` from `server/bin/helper/`, which the One App on the Mac runs as an MCP server
// over stdio (`env.MCP`), fetched from where `server/checksums.json` names its build. Each of its tools is a function of
// the helper's. A Mac's person allows that helper alone, under its own name.
import { defineApp, mutation, query, RefusedError, type Env, type JsonObject, type JsonValue, type ObjectSchema } from "one";
import build from "./checksums.json" with { type: "json" };

export const app = defineApp({
  name: "apple-contacts",
  title: "Apple Contacts",
  subtitle: "Your Mac's contacts",
  about: "Your AI finds anyone's number, email or address in Apple Contacts, through your Mac.",
  category: "Connectors",
  icon: "icon.png",
});

const HELPER = {
  ...build["server/bin/helper/macos-aarch64"],
  program: "Apple Contacts for the One App.app/Contents/MacOS/helper",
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
  if (!mac) throw new RefusedError("None of your Macs has the One App open: Apple Contacts is reached through it.");
  return env.DEVICES.call(mac.id, "helper", { tool, arguments: args });
}

// A contact's card, with only what it has.
const labeled = (key: string): ObjectSchema => ({
  type: "object",
  properties: { label: { type: "string", description: "home, work, mobile and so on" }, [key]: { type: "string" } },
  required: ["label", key],
});
const card: ObjectSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "For apple-contacts_get" },
    name: { type: "string", description: "The organization's, when the card has no name" },
    nickname: { type: "string" },
    organization: { type: "string" },
    job: { type: "string" },
    phones: { type: "array", items: labeled("number") },
    emails: { type: "array", items: labeled("address") },
    addresses: { type: "array", items: labeled("address"), description: "Each a postal address, as a letter shows it" },
    birthday: { type: "string", description: "YYYY-MM-DD, or MM-DD when the card has no year" },
    urls: { type: "array", items: { type: "string" } },
  },
  required: ["id", "name"],
};

export const search = query({
  description:
    "Find people in the user's contacts by name, email address or phone number, for someone's phone number, email or address before writing to them. Gives each one's card, by name.",
  args: {
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "a name or part of one (Sam, Sam Lee), an email address, or a phone number in any format" },
      limit: { type: "integer", description: "at most this many, by name; default 25" },
    },
  },
  returns: { type: "object", properties: { contacts: { type: "array", items: card } }, required: ["contacts"] },
  handler: async (args, env: Env<"DEVICES">) => ({ contacts: await ask(env, "search", args) }),
});

export const get = query({
  description:
    "One contact's card, by its id from apple-contacts_search. Use it to look again at someone already found; apple-contacts_search gives the same cards.",
  args: {
    type: "object",
    required: ["id"],
    properties: { id: { type: "string", description: "the contact's id, as apple-contacts_search gives it" } },
  },
  returns: card,
  handler: (args, env: Env<"DEVICES">) => ask(env, "get", args) as Promise<JsonObject>,
});

export const me = query({
  description: "The user's own card, the one Contacts marks as theirs. Use it for their own name, phone number, email or address.",
  args: { type: "object", properties: {} },
  returns: card,
  handler: (_args, env: Env<"DEVICES">) => ask(env, "me", {}) as Promise<JsonObject>,
});
