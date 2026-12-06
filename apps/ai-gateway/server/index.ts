// AI Gateway: an AI gateway, as Cloudflare's AI Gateway, LiteLLM and Agentgateway are. Whoever calls it names the model, as
// `<provider>/<model>`, and asks it in OpenAI's chat completions API, which is sent on to the provider as it is, and
// answered with the provider's chat completion as it is: local model servers, Gemini, Anthropic, OpenRouter, Workers AI
// and Cloudflare's AI Gateway all speak it.
//
// A provider is `local`, the model servers on whoever asks's machines (this app's `placement: "device"` functions), or a
// Vault item switched on for this app, with the provider's `url` and its `api_key`: theirs, or else the network's, which
// serves everyone. The edge fills the key into the request (`env.FETCH` with `vault`), so it's never read here.
import { defineApp, mutation, query, RefusedError, StatusError, type CallContext, type Env, type JsonObject, type JsonValue } from "one";
import { appOf, FREE, used as neuronsUsed, type Usage as Used } from "./neurons.ts";
import { MIGRATIONS, Usage } from "./usage.ts";

// How long a hosted model may take to answer, in milliseconds.
const FETCH_TIMEOUT = 120_000;
// How long a model may take to answer on a machine of the person's, and a model server to say what it has.
const LOCAL_TIMEOUT = 300_000;
const LISTS_WITHIN = 3_000;

// Each model server on the port it listens on as it's installed, and how it says what its models do: that's each one's
// own, from its documentation.
const SERVERS = [
  ["Ollama", 11434],
  ["llama.cpp", 8080],
  ["LM Studio", 1234],
] as const;

type Json = { [key: string]: any };

// ---- On the person's machines ----

// Runs `fetch` for at most `ms`.
async function within(env: Env<"FETCH">, ms: number, url: string, init: RequestInit = {}): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), ms);
  try {
    return await env.FETCH(url, { ...init, signal: abort.signal });
  } finally {
    clearTimeout(timer);
  }
}

const local = (port: number, path: string) => `http://127.0.0.1:${port}${path}`;

async function get(env: Env<"FETCH">, port: number, path: string): Promise<Json | null> {
  try {
    const response = await within(env, LISTS_WITHIN, local(port, path));
    return response.status === 200 ? ((await response.json()) as Json) : null;
  } catch {
    return null;
  }
}

async function post(env: Env<"FETCH">, port: number, path: string, body: JsonObject): Promise<Json> {
  try {
    const response = await within(env, LISTS_WITHIN, local(port, path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return response.status === 200 ? ((await response.json()) as Json) : {};
  } catch {
    return {};
  }
}

interface Listed {
  readonly name: string;
  readonly vision: boolean | null;
  readonly structured: boolean | null;
}

// One model as an endpoint lists it: OpenAI's `id` alone, or with what it takes and gives in OpenRouter's shapes (its
// public API's `architecture` and `supported_parameters`, or the marketplace's modalities, as Workers AI and llama.cpp
// say it). What's not said is `null`. A model that gives no text is none.
function listed(model: Json): Listed | null {
  if (typeof model.id === "string") {
    const types = (list: unknown) => (Array.isArray(list) ? list.map((m: unknown) => (typeof m === "object" && m !== null ? (m as Json).type : m)) : null);
    const takes = types(model.architecture?.input_modalities ?? model.input_modalities);
    const outputs = types(model.architecture?.output_modalities ?? model.output_modalities);
    let parameters: string[] = [];
    if (Array.isArray(model.supported_parameters)) parameters = model.supported_parameters;
    else if (Array.isArray(model.output_modalities)) {
      for (const m of model.output_modalities) if (m?.type === "text" && m.supported_parameters && typeof m.supported_parameters === "object") parameters.push(...Object.keys(m.supported_parameters));
    }
    if (outputs !== null && !outputs.includes("text")) return null;
    return {
      name: model.id,
      vision: takes ? takes.includes("image") : null,
      structured: parameters.length > 0 ? ["structured_outputs", "response_format"].some((p) => parameters.includes(p)) : null,
    };
  }
  if (typeof model.name === "string") return { name: model.name, vision: null, structured: null };
  return null;
}

// A model server's models, or null when it isn't running. Embedding models, which don't chat, are left out.
async function serverModels(env: Env<"FETCH">, name: string, port: number): Promise<{ name: string; vision: boolean }[] | null> {
  if (name === "Ollama") {
    const tags = await get(env, port, "/api/tags");
    if (!Array.isArray(tags?.models)) return null;
    const out: { name: string; vision: boolean }[] = [];
    for (const m of tags!.models as Json[]) {
      if (typeof m.name !== "string") continue;
      const shown = await post(env, port, "/api/show", { model: m.name });
      const capabilities: string[] = shown.capabilities ?? [];
      if (capabilities.includes("completion")) out.push({ name: m.name, vision: capabilities.includes("vision") });
    }
    return out;
  }
  if (name === "llama.cpp") {
    const models = await get(env, port, "/v1/models");
    if (!Array.isArray(models?.data)) return null;
    return (models!.data as Json[]).flatMap((m) => {
      const one = listed(m);
      return one ? [{ name: one.name, vision: one.vision === true }] : [];
    });
  }
  const models = await get(env, port, "/api/v1/models");
  if (!Array.isArray(models?.models)) return null;
  return (models!.models as Json[]).filter((m) => m.type === "llm" && typeof m.key === "string").map((m) => ({ name: m.key, vision: m.capabilities?.vision === true }));
}

/** The model servers running on this machine, and their models: each one's `name`, the `server` it's in, whether it takes images (`vision`), and whether it keeps to a JSON Schema (`structured`), which all three do. */
export const localModels = query({
  internal: true,
  placement: "device",
  args: { type: "object" },
  async handler(_args, env: Env<"FETCH">) {
    const running: [string, { name: string; vision: boolean }[]][] = [];
    for (const [name, port] of SERVERS) {
      const models = await serverModels(env, name, port);
      if (models) running.push([name, models]);
    }
    return {
      running: running.map(([name]) => name),
      models: running.flatMap(([server, models]) => models.map((m) => ({ ...m, server, structured: true }))),
    };
  },
});

/** Sends a chat (OpenAI's chat completions, without `model`) to the model server here that has `model`. Gives what it answered, `status` and `body`, or `down` with why when none has it or it stopped answering. */
export const localChat = mutation({
  internal: true,
  placement: "device",
  args: { type: "object", required: ["model", "body"], properties: { model: { type: "string" }, body: { type: "object" } } },
  async handler(args, env: Env<"FETCH" | "DEVICE">) {
    for (const [name, port] of SERVERS) {
      if (!(await serverModels(env, name, port))?.some((m) => m.name === args.model)) continue;
      try {
        const response = await within(env, LOCAL_TIMEOUT, local(port, "/v1/chat/completions"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...args.body, model: args.model, stream: false }),
        });
        return { status: response.status, body: await response.text() };
      } catch {
        return { down: `${name} stopped answering` };
      }
    }
    return { down: `No model server on ${env.DEVICE.name} has ${args.model}` };
  },
});

// ---- Providers ----

const endpoint = (url: string) => url.trim().replace(/\/+$/, "");

interface Hosted {
  readonly owner: string;
  readonly item: string;
}

// The Vault items switched on for this app: whoever the call is for's, then the network's, whose items by a name of
// theirs they don't see. The network's Vault is read as the network: a key its owners switched on serves every member.
async function hosted(env: Env<"APPS">, ctx: CallContext): Promise<Hosted[]> {
  const owners = ctx.subject === "network" ? ["network"] : [ctx.subject, "network"];
  const all = (
    await Promise.all(
      owners.map(async (owner) => {
        const { items } = await env.APPS.call<{ items: { name: string }[] }>("vault", "items", {}, { subject: owner });
        return items.map((i) => ({ owner, item: i.name }));
      }),
    )
  ).flat();
  const seen = new Set<string>();
  return all.filter(({ item }) => !seen.has(item.toLowerCase()) && !!seen.add(item.toLowerCase()));
}

function provider(all: readonly Hosted[], name: string): Hosted {
  const found = all.find(({ item }) => item.toLowerCase() === name.toLowerCase());
  if (found) return found;
  throw new RefusedError(
    `There's no provider named ${name}: it's a Vault item named ${name}, with its url and api_key, switched on for AI Gateway. \`providers\` lists them.`,
  );
}

const value = async (env: Env<"APPS">, { owner, item }: Hosted, field: string) =>
  (await env.APPS.call<{ value: string }>("vault", "value", { item, field }, { subject: owner })).value;

// A call for a person that names the network's provider is run again as the network, which is the only way its key is
// filled into the request: a member needn't reach the network's Vault themselves, as its key serves everyone.
function forwarded<T extends JsonValue>(env: Env<"APPS">, ctx: CallContext, found: Hosted, tool: string, args: Json): Promise<T> | undefined {
  return found.owner === "network" && ctx.subject !== "network" ? env.APPS.call<T>("ai-gateway", tool, args as JsonObject, { subject: "network" }) : undefined;
}

// A model's id, as Agentgateway, Cloudflare's AI Gateway, OpenCode and LiteLLM write it: its provider, then the provider's
// own name for it, which may have / in it too (OpenRouter's anthropic/claude-sonnet-4.5).
function modelOf(id: string): [string, string] {
  const slash = id.indexOf("/");
  if (slash <= 0 || slash === id.length - 1) throw new RefusedError(`${id} isn't a model's id: it's <provider>/<model>, as \`providers\` lists them.`);
  return [id.slice(0, slash), id.slice(slash + 1)];
}

const modalities = (vision: boolean | null) => (vision === null ? undefined : { input_modalities: vision ? ["text", "image"] : ["text"] });

function modelObject(provider: string, one: Listed): JsonObject {
  const out: { [key: string]: JsonValue } = { id: `${provider}/${one.name}`, object: "model", owned_by: provider };
  const architecture = modalities(one.vision);
  if (architecture) out.architecture = architecture;
  if (one.structured === true) out.supported_parameters = ["response_format"];
  return out;
}

interface Machine {
  readonly name: string;
  readonly device: string;
  readonly up: boolean;
  readonly problem?: string;
}

// The models on whoever asks's machines, by machine: `local`. A machine that's off isn't asked.
async function localProvider(env: Env<"DEVICES">) {
  const machines = (await env.DEVICES.list()).filter((d) => d.online && ["macos", "linux", "windows"].includes(d.os));
  const answers = await Promise.all(
    machines.map(async (d): Promise<{ machine: Machine; models: { name: string; vision: boolean }[] }> => {
      try {
        const said = await env.DEVICES.call<{ running: string[]; models: { name: string; vision: boolean }[] }>(d.id, "localModels");
        if (said.running.length === 0) {
          return { machine: { name: d.name, device: d.id, up: false, problem: "No model server runs on it: Ollama, llama.cpp's llama-server or LM Studio." }, models: [] };
        }
        return { machine: { name: d.name, device: d.id, up: true }, models: said.models };
      } catch (why) {
        return { machine: { name: d.name, device: d.id, up: false, problem: why instanceof Error ? why.message : String(why) }, models: [] };
      }
    }),
  );
  const names = [...new Set(answers.flatMap((a) => a.models.map((m) => m)).map((m) => m.name))];
  const first = (name: string) => answers.flatMap((a) => a.models).find((m) => m.name === name)!;
  return {
    id: "local",
    up: answers.some((a) => a.machine.up),
    machines: answers.map((a) => a.machine),
    models: names.map((name) => {
      const out: { [key: string]: JsonValue } = { id: `local/${name}`, object: "model", owned_by: "local", architecture: modalities(first(name).vision)!, supported_parameters: ["response_format"] };
      return out;
    }),
  };
}

// A Vault item's provider and its models, as it lists them at `/models`. Workers AI lists its own elsewhere, in
// OpenRouter's marketplace shape, which says what each takes and gives. Anthropic's is asked with its own headers, as
// its API takes a key only there.
async function listing(env: Env<"APPS" | "FETCH">, host: Hosted) {
  const { owner, item } = host;
  const base = { id: item, owner };
  const headers = { authorization: "Bearer {{api_key}}", "x-api-key": "{{api_key}}", "anthropic-version": "2023-06-01" };
  try {
    const url = endpoint(await value(env, host, "url"));
    const at = url.endsWith("/ai/v1") ? `${url.slice(0, -"/v1".length)}/models/search?format=openrouter` : `${url}/models`;
    const response = await env.FETCH(at, { headers, vault: item });
    if (response.status < 200 || response.status > 299) return { ...base, url, up: false, models: [], problem: `It answered ${response.status} when asked for its models.` };
    let said: unknown = [];
    try {
      const body = (await response.json()) as Json;
      said = body.data ?? body.result ?? body.models ?? [];
    } catch {
      said = [];
    }
    const models = (Array.isArray(said) ? said : []).flatMap((m) => (typeof m === "object" && m !== null ? [listed(m as Json)] : [])).filter((m): m is Listed => m !== null).map((m) => modelObject(item, m));
    models.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    return { ...base, url, up: true, models };
  } catch (problem) {
    return { ...base, up: false, models: [], problem: problem instanceof Error ? problem.message : String(problem) };
  }
}

type Listing = Awaited<ReturnType<typeof listing>>;

async function providers(env: Env<"APPS" | "FETCH" | "DEVICES">, ctx: CallContext): Promise<Listing[]> {
  const all = await hosted(env, ctx);
  const theirs = all.filter((h) => h.owner === ctx.subject || ctx.subject === "network");
  const network = all.filter((h) => !theirs.includes(h));
  const [here, ...others] = await Promise.all([localProvider(env), ...theirs.map((h) => listing(env, h))]);
  // The network's, as the network lists them (see `forwarded`), the ones a name of theirs doesn't hide.
  const [first] = network;
  const lent = first ? ((await forwarded<{ data: Listing[] }>(env, ctx, first, "providers", {}))?.data ?? []) : [];
  return [here!, ...others, ...lent.filter((p) => p.id !== "local" && network.some((h) => h.item === p.id))];
}

// ---- Completions ----

/** What a provider answered over HTTP, or `status: null` with why where it didn't. */
interface Answer {
  readonly status: number | null;
  readonly body: string;
}

const json = (headers: Record<string, string> = {}) => ({ "content-type": "application/json", ...headers });

async function fetched(env: Env<"FETCH">, item: string, url: string, headers: Record<string, string>, body: unknown): Promise<Answer> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT);
  try {
    const response = await env.FETCH(url, { method: "POST", headers, body: JSON.stringify(body), signal: abort.signal, vault: item });
    return { status: response.status, body: await response.text() };
  } catch (why) {
    return { status: null, body: why instanceof Error ? why.message : String(why) };
  } finally {
    clearTimeout(timer);
  }
}

// Sends a completion to the provider.
async function completion(env: Env<"APPS" | "FETCH" | "DEVICES">, found: Hosted | "local", model: string, body: JsonObject): Promise<Answer> {
  if (found === "local") {
    // The machines that have the model, until one answers.
    const machines = (await env.DEVICES.list()).filter((d) => d.online && ["macos", "linux", "windows"].includes(d.os));
    let down = `No machine of yours that's up has ${model}`;
    for (const d of machines) {
      try {
        const said = await env.DEVICES.call<{ status?: number; body?: string; down?: string }>(d.id, "localChat", { model, body });
        if (said.status !== undefined) return { status: said.status, body: said.body ?? "" };
      } catch (why) {
        down = why instanceof Error ? why.message : String(why);
      }
    }
    return { status: null, body: down };
  }
  const url = endpoint(await value(env, found, "url")) + "/chat/completions";
  return fetched(env, found.item, url, json({ authorization: "Bearer {{api_key}}" }), body);
}

// Takes the image parts out of a decision's `input` when it's a list of parts, as the other parts and the images, each
// image as its mime type and base64. An image is a part in Gemini's shape, `{type: "image", data, mime_type}`, or OpenAI's,
// `{type: "image_url", image_url: {url: "data:<mime type>;base64,<data>"}}`.
function splitImages(input: unknown): [unknown, [string, string][]] {
  if (!Array.isArray(input)) return [input, []];
  const rest: unknown[] = [];
  const images: [string, string][] = [];
  for (const part of input) {
    const found = image(part);
    if (found) images.push(found);
    else rest.push(part);
  }
  return [rest, images];
}

function image(part: Json): [string, string] | null {
  if (part?.type === "image" && "data" in part && "mime_type" in part) return [part.mime_type, part.data];
  if (part?.type === "image_url" && "image_url" in part) {
    const url = String(typeof part.image_url === "object" && part.image_url !== null ? part.image_url.url : part.image_url);
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!match) throw new RefusedError('An image is sent as a data URL, data:image/jpeg;base64,..., or as {type: "image", data, mime_type}.');
    return [match[1]!, match[2]!];
  }
  return null;
}

// Sends a decision request to the provider: translates the differences between Google's Gemini Decisions API (`input` at
// `/decisions`, `x-goog-api-key`, image parts as they are), Cloudflare Workers AI (`state` at `/run/<model>`, images in
// `images`) and Typesafe System One (`state` at `/systemone`, images in `assets`).
async function decision(env: Env<"APPS" | "FETCH">, found: Hosted, model: string, request: Json): Promise<Answer> {
  const { item } = found;
  const url = endpoint(await value(env, found, "url"));
  const bearer = { authorization: "Bearer {{api_key}}" };
  let target: string;
  let headers: Record<string, string>;
  let body: unknown;
  if (url.includes("generativelanguage.googleapis.com")) {
    target = `${url.replace(/\/openai$/, "")}/decisions`;
    headers = json({ "x-goog-api-key": "{{api_key}}" });
    body = { ...request, model };
  } else if (url.endsWith("/ai/v1")) {
    const [rest, images] = splitImages(request.input);
    if (images.length > 4) throw new RefusedError(`Clef takes at most 4 images, and this has ${images.length}.`);
    const { model: _model, input: _input, ...others } = request;
    const state = { ...others, state: rest };
    target = `${url.replace(/\/v1$/, "")}/run/${model}`;
    headers = json(bearer);
    body = images.length === 0 ? state : { ...state, images: images.map(([mime, data]) => ({ content_type: mime, base64: data })) };
  } else {
    const [rest, images] = splitImages(request.input);
    const refs = images.map((_, n) => `image-${n + 1}`);
    const assets = Object.fromEntries(images.map(([mime, data], n) => [refs[n]!, { type: "image", format: mime.replace(/^image\//, ""), data_base64: data }]));
    const { input: _input, ...others } = request;
    const base = { ...others, model };
    target = `${url}/systemone`;
    headers = json({ ...bearer, ...(images.length === 0 ? {} : { "typesafe-danger-zone-images": "true" }) });
    body = images.length === 0 ? { ...base, state: rest } : { ...base, state: [...(Array.isArray(rest) ? rest : [rest]), ...refs], assets };
  }
  return fetched(env, item, target, headers, body);
}

// What a provider said where it gave no completion, for a person: its error's message where it says one.
function problem(providerName: string, status: number | null, body: string): string {
  if (status === null) return `${providerName} didn't answer: ${body}`;
  let said: string;
  try {
    const b = JSON.parse(body) as Json;
    if (typeof b?.error?.message === "string") said = b.error.message;
    else if (typeof b?.error === "string") said = b.error;
    else if (typeof b?.errors?.[0]?.message === "string") said = b.errors[0].message;
    else if ("choices" in (b ?? {})) said = "a completion with no choices";
    else said = body.slice(0, 200);
  } catch {
    said = body.slice(0, 200);
  }
  return `${providerName} answered ${status}: ${said.slice(0, 300)}`;
}

// An HTTP status as the canonical code it maps to (google/rpc/code.proto's table), so a caller knows whether asking again
// may help: a provider that didn't answer, or is overloaded or down, is UNAVAILABLE.
function failure(status: number | null, why: string): Error {
  const status_ = (code: StatusError["code"]) => new StatusError({ code, reason: "PROVIDER_ERROR", message: why });
  if (status === null || status === 502 || status === 503) return status_("unavailable");
  if (status === 429) return status_("resource_exhausted");
  if (status === 504) return status_("deadline_exceeded");
  if (status === 403) return status_("permission_denied");
  if ([400, 401, 404, 409, 501].includes(status)) return new RefusedError(why);
  return new Error(why);
}

// What GreptimeDB keeps: names, sizes and outcomes, never what was asked or answered.
const record = (env: Env<"TELEMETRY">, records: Parameters<Env<"TELEMETRY">["TELEMETRY"]["record"]>[0]) => env.TELEMETRY.record(records);

// What a model said it used: its tokens in and out, and what it cost where the endpoint says, as OpenRouter's does.
// They're what AI Gateway spent, in GreptimeDB.
async function spent(env: Env<"TELEMETRY">, attributes: Record<string, string>, usage: Json | undefined) {
  if (typeof usage !== "object" || usage === null) return;
  const records: { name: string; attributes: Record<string, string>; value: number }[] = [];
  for (const [type, tokens] of [["input", usage.prompt_tokens ?? usage.input_tokens], ["output", usage.completion_tokens ?? usage.output_tokens]] as const) {
    if (Number.isInteger(tokens)) records.push({ name: "gen_ai.client.token.usage", attributes: { ...attributes, "gen_ai.token.type": type }, value: tokens });
  }
  if (typeof usage.cost === "number") records.push({ name: "gen_ai.client.cost", attributes, value: usage.cost });
  if (records.length > 0) await record(env, records);
}

// Counts the Workers AI neurons a response used, across every app (`usage.ts`).
async function meter(env: Env<"DB" | "APPS" | "NOTIFY">, ctx: CallContext, model: string, usage: Used | undefined) {
  const neurons = neuronsUsed(model, usage);
  if (neurons > 0) await usageOf(env).count(appOf(ctx.caller.kind === "person" ? ctx.caller.app : undefined), neurons, FREE);
}

const usageOf = (env: Env<"DB" | "APPS" | "NOTIFY">) =>
  new Usage(env.DB.sql, {
    list: async () => (await env.APPS.call<{ users: `users/${string}`[] }>("permissions", "users", { artifact: "network", relation: "owner" })).users,
    tell: (owner, { title, body }) => env.NOTIFY.send({ title, body, subject: owner }),
  });

// ---- Tools ----

const modelObjectSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "<provider>/<model>, for chat_completions" },
    owned_by: { type: "string" },
    architecture: { type: "object", description: "input_modalities: text, image" },
    supported_parameters: { type: "array", items: { type: "string" } },
  },
  required: ["id"],
} as const;

export const chat_completions = mutation({
  description:
    "Creates a chat completion, as OpenAI's chat completions API does: asks the model you name (an LLM) to read a photo, sort, sum up or write. The request and the response are OpenAI's, whichever provider runs it",
  args: {
    type: "object",
    properties: {
      model: {
        type: "string",
        description:
          "<provider>/<model>, as `providers` lists them: local/<model> runs on your machines, and any other provider is a Vault item, such as google/gemini-flash-latest",
      },
      messages: {
        type: "array",
        items: { type: "object" },
        description:
          `OpenAI's chat messages, each {role, content}. Content is text, or parts: {type: "text", text} and {type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}}`,
      },
      response_format: {
        type: "object",
        description: `OpenAI's: {"type": "json_schema", "json_schema": {"name": "answer", "schema": {...}}} for an answer that keeps to a JSON Schema`,
      },
      max_tokens: { type: "integer", description: "The most the answer may be, in tokens" },
      temperature: { type: "number", description: "0 for the same answer each time, higher for more varied ones" },
      service_tier: {
        type: "string",
        description:
          'OpenAI\'s: the tier the provider runs it on, as it names them. Gemini\'s "flex" is half price, for what nobody waits on: it may take minutes, and fails with UNAVAILABLE where it\'s busy',
      },
    },
    required: ["model", "messages"],
  },
  returns: {
    type: "object",
    description: "OpenAI's chat completion, as the provider answered it",
    properties: {
      id: { type: "string" },
      model: { type: "string" },
      choices: { type: "array", items: { type: "object" }, description: "choices[0].message.content is the answer" },
      usage: { type: "object", description: "prompt_tokens, completion_tokens, and cost where the provider says it" },
    },
    required: ["choices"],
  },
  async handler(args, env: Env<"APPS" | "FETCH" | "DEVICES" | "TELEMETRY" | "DB" | "NOTIFY">, ctx) {
    const [providerName, model] = modelOf(args.model);
    // A tool answers once, so the completion is asked for whole.
    const { stream: _stream, ...request } = args as Json;
    const began = Date.now();
    const found = providerName === "local" ? "local" : provider(await hosted(env, ctx), providerName);
    const lent = found === "local" ? undefined : forwarded(env, ctx, found, "chat_completions", args);
    if (lent) return lent as never;
    const { status, body } = await completion(env, found, model, { ...request, model } as JsonObject);
    const took = Date.now() - began;
    let response: Json | null = null;
    if (status !== null && status >= 200 && status <= 299) {
      try {
        const decoded = JSON.parse(body) as Json;
        if (Array.isArray(decoded?.choices) && decoded.choices.length > 0) response = decoded;
      } catch {
        response = null;
      }
    }
    const why = response === null ? problem(providerName, status, body) : undefined;
    // The tier asked for (`openai.request.service_tier`, OpenTelemetry's), as Gemini's OpenAI-compatible API doesn't say it ran on it.
    const attributes: Record<string, string> = {
      "gen_ai.operation.name": "chat",
      "gen_ai.provider.name": providerName,
      "gen_ai.request.model": args.model,
      ...(args.service_tier === undefined ? {} : { "openai.request.service_tier": args.service_tier }),
    };
    await record(env, [{ name: `chat ${args.model}`, attributes, took, ...(why === undefined ? {} : { error: why }) }]);
    if (response === null) throw failure(status, why!);
    await spent(env, attributes, response.usage);
    await meter(env, ctx, model, response.usage);
    return response as JsonObject;
  },
});

export const decisions = mutation({
  description:
    "Evaluates an input against named yes/no (`noul`), multiple-choice (`choice`), or rubric (`score`) questions using a decision model (Gemini Decision 1, Typesafe Jev, Cloudflare Clef), returning typed answers with probabilities.",
  args: {
    type: "object",
    properties: {
      model: {
        type: "string",
        description: "<provider>/<model>, such as google/gemini-decision-1, typesafe/jev-latest, or workers-ai/@cf/cloudflare/clef-flash",
      },
      input: {
        description:
          'What to evaluate: plain text, a JSON object, or an array of parts: {type: "text", text}, and photos as {type: "image", data: <base64>, mime_type: "image/jpeg"} or OpenAI\'s {type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}}. Clef takes up to 4 images (PNG, JPEG or WebP), each costing up to about 1,000 input tokens, so send each at no more than 1 megapixel',
      },
      questions: {
        type: "object",
        description: 'Named questions to evaluate in parallel, each {type: "noul" | "choice" | "score", instructions, criteria?, levels?}',
      },
    },
    required: ["model", "input", "questions"],
  } as never,
  returns: {
    type: "object",
    description: "Typed decision answers keyed by question name, plus token usage where reported",
    properties: { model: { type: "string" }, answers: { type: "object" }, usage: { type: "object" } },
    required: ["answers"],
  },
  async handler(args: Json, env: Env<"APPS" | "FETCH" | "TELEMETRY" | "DB" | "NOTIFY">, ctx) {
    const [providerName, model] = modelOf(args.model);
    const began = Date.now();
    const found = provider(await hosted(env, ctx), providerName);
    const lent = forwarded(env, ctx, found, "decisions", args);
    if (lent) return lent as never;
    const { status, body } = await decision(env, found, model, args);
    const took = Date.now() - began;
    let response: Json | null = null;
    if (status !== null && status >= 200 && status <= 299) {
      try {
        const decoded = JSON.parse(body) as Json;
        if (decoded?.answers && typeof decoded.answers === "object") response = decoded;
        else if (decoded?.result?.answers && typeof decoded.result.answers === "object") response = decoded.result;
      } catch {
        response = null;
      }
    }
    const why = response === null ? problem(providerName, status, body) : undefined;
    const attributes = { "gen_ai.operation.name": "decisions", "gen_ai.provider.name": providerName, "gen_ai.request.model": args.model };
    await record(env, [{ name: `decisions ${args.model}`, attributes, took, ...(why === undefined ? {} : { error: why }) }]);
    if (response === null) throw failure(status, why!);
    await spent(env, attributes, response.usage);
    await meter(env, ctx, model, response.usage);
    return response as JsonObject;
  },
});

export const neurons = query({
  description:
    "How many Cloudflare Workers AI neurons were used today (UTC), in total and by app, against the 10,000 a day Cloudflare gives free, and whether the owners were told it passed",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      day: { type: "string", description: "The UTC day, YYYY-MM-DD" },
      total: { type: "number", description: "Neurons used today, across every app" },
      free: { type: "integer", description: "The neurons Cloudflare gives free each day" },
      apps: { type: "object", description: "Neurons used today by each app, or by no app where a person or an agent called" },
      alerted: { type: "boolean", description: "Whether the owners were told today's use passed the free allowance" },
    },
    required: ["day", "total", "free", "apps", "alerted"],
  },
  handler: (_args, env: Env<"DB" | "APPS" | "NOTIFY">) => usageOf(env).today(FREE),
});

export const providers_ = query({
  name: "providers",
  description:
    "The providers you can use and the models each has: local, your machines' model servers, and each AI key in the Vault (a Vault item with url and api_key, switched on for AI Gateway, yours or the network's)",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      data: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "What a model's id starts with: local, or the Vault item's name" },
            owner: { type: "string", description: "Whose Vault keeps its key: users/<id>, groups/<name> or network" },
            url: { type: "string", description: "Where its OpenAI-compatible API is" },
            up: { type: "boolean", description: "Whether it answered" },
            problem: { type: "string", description: "Why it isn't up, where it says" },
            machines: { type: "array", items: { type: "object" }, description: "local's: each machine, its name, whether it's up, and why not" },
            models: {
              type: "array",
              description: "OpenAI's model objects, with what each takes as OpenRouter says it, where the provider says",
              items: modelObjectSchema,
            },
          },
          required: ["id", "up", "models"],
        },
      },
    },
    required: ["data"],
  },
  handler: async (_args, env: Env<"APPS" | "FETCH" | "DEVICES">, ctx) => ({ data: await providers(env, ctx) }),
});

export const models = query({
  description: "Every model you can use, as OpenAI's /models lists them, by its id for chat_completions: <provider>/<model>",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      object: { type: "string", enum: ["list"] },
      data: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "<provider>/<model>, for chat_completions" },
            object: { type: "string", enum: ["model"] },
            owned_by: { type: "string", description: "Its provider" },
            architecture: { type: "object", description: "OpenRouter's: input_modalities, text and image" },
            supported_parameters: { type: "array", items: { type: "string" }, description: "OpenRouter's: response_format where it keeps to a JSON Schema" },
          },
          required: ["id", "object", "owned_by"],
        },
      },
    },
    required: ["object", "data"],
  },
  handler: async (_args, env: Env<"APPS" | "FETCH" | "DEVICES">, ctx) => ({
    object: "list" as const,
    data: (await providers(env, ctx)).filter((p) => p.up).flatMap((p) => p.models),
  }),
});

export const app = defineApp({
  name: "ai-gateway",
  title: "AI Gateway",
  subtitle: "Every AI model in one place",
  about: "Use AI models on your own machines or online, all in one place. Add each AI key once, and every app can use it.",
  category: "AI",
  icon: "icon.svg",
  // Its data is the network's: the day's neurons, across every app.
  own: "network",
  requires: {
    vault: "to keep your AI keys",
    notifications: "to tell the owners when a day's use passes Cloudflare's free allowance",
    permissions: "to know who the owners are",
  },
  migrations: MIGRATIONS,
  settings: [{ in: "app", component: "gateway" }],
});
