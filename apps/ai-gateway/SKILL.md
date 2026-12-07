---
name: ai-gateway
description: Read before asking an AI model something for a person or an app (reading a photo, sorting, summing up), or when someone wants to add an AI provider or key, or to know which models they can use.
metadata:
  title: "AI Gateway"
  subtitle: "Every AI model in one place"
  about: "Use AI models on your own machines or online, all in one place. Add each AI key once, and every app can use it."
  category: AI
---

AI Gateway is an AI gateway, as Cloudflare's AI Gateway, LiteLLM and Agentgateway are: one OpenAI-compatible API for
every provider, with the provider's key in the Vault. Whoever calls it names the model; it never picks one.

- `chat_completions` is OpenAI's chat completions API: the request (`model`, `messages`, `response_format`,
  `max_tokens`, `temperature`, any other parameter the provider takes) is sent on as it is, and the answer is the
  provider's chat completion as it is: `choices[0].message.content` is the answer, `usage` what it used. An image
  is a part, `{type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}}`. For an answer that keeps to a
  JSON Schema, `response_format: {type: "json_schema", json_schema: {name: "answer", schema: {...}}}`, and read the
  content as JSON. It answers once: no `stream`.
- `decisions` evaluates an `input` (text, JSON object, or multimodal parts) against named `questions` (`noul` yes/no, `choice` multiple-choice, or `score` rubric) using a decision model (`google/gemini-decision-1`, `typesafe/jev-latest`, `workers-ai/@cf/cloudflare/clef-flash`), returning typed `answers` with calibrated probabilities and `usage`.
  A photo is a part of `input`, `{type: "image", data: <base64>, mime_type: "image/jpeg"}` or OpenAI's `{type: "image_url",
  image_url: {url: "data:image/jpeg;base64,..."}}`, beside `{type: "text", text}` parts, and goes to each provider in
  its own field. Clef takes up to 4 images, and each costs up to about 1,000 input tokens (an image is cut into 32 px
  squares), within a context of 24,576, so send a photo at 1 megapixel or less.
- `model` is `<provider>/<model>`, as OpenCode and LiteLLM write it: `google/gemini-flash-latest`,
  `anthropic/claude-sonnet-4-5`, `openrouter/anthropic/claude-sonnet-4.5`, `local/gemma4:12b`. What follows the
  first `/` is the provider's own name for it.
- Where a provider doesn't answer, says no, or is missing, it raises, saying what the provider said, with the
  canonical code its HTTP status maps to (`UNAVAILABLE` for one that's down or overloaded, `RESOURCE_EXHAUSTED` for
  a rate limit, `NOT_FOUND` for no such provider). Nothing is tried in its place.
- `providers` lists the providers whoever asks can use, each with its models, as OpenAI's `/models` lists them (`id`,
  `owned_by`, and OpenRouter's `architecture.input_modalities` and `supported_parameters` where the provider says),
  whose Vault keeps its key (`owner`), and whether it's up. Choose a model from it, or ask the person which.

A provider is one of two kinds:

- `local`: the model servers on the person's machines, Ollama, llama.cpp's llama-server or LM Studio, already
  running there. AI Gateway's service `AiGateway.Local` talks to them, so it runs on that machine (`services`, then
  `install_service`). They cost nothing.
- Any other is a Vault item named as the provider, switched on for `ai-gateway`, with two fields: `url`, where its
  OpenAI-compatible API is (its chat completions are at `<url>/chat/completions`), not secret, and `api_key`, secret,
  with the API's host as its site. Name it as models.dev names the provider: `google`, `anthropic`, `openai`,
  `openrouter`. It's looked for in the Vault of whoever the call is for (a person's, or a group's or the network's
  where the call is for them), then the network's: a key the network keeps serves every app and agent in it, and a
  person's own, by the same name, is used for them first. Ask for one with `vault_request`, `app: "ai-gateway"`, and
  the `url` filled in:

| Provider | `url` | Site |
|---|---|---|
| `google` (Gemini API) | `https://generativelanguage.googleapis.com/v1beta/openai` | `generativelanguage.googleapis.com` |
| `anthropic` | `https://api.anthropic.com/v1` | `api.anthropic.com` |
| `openai` | `https://api.openai.com/v1` | `api.openai.com` |
| `openrouter` | `https://openrouter.ai/api/v1` | `openrouter.ai` |
| `cloudflare` (AI Gateway) | `https://gateway.ai.cloudflare.com/v1/<account id>/<gateway>/compat` | `gateway.ai.cloudflare.com` |
| `workers-ai` | `https://api.cloudflare.com/client/v4/accounts/<account id>/ai/v1` | `api.cloudflare.com` |
| `typesafe` (Jev) | `https://api.typesafe.ai/v1` | `api.typesafe.ai` |

Hosted models cost money per use: use one the person named, or one their app already uses, and say which.

An app asks a model by requiring this app, and names the model it was written for:

    def requires, do: %{"ai-gateway" => "to sort your photos"}

    ai = OneCore.Call.app(call, "ai-gateway")
    %{"choices" => [%{"message" => %{"content" => content}} | _]} =
      ai.chat_completions(call, %{"model" => "google/gemini-flash-latest", "messages" => messages, "response_format" => format})
    %{"answers" => answers} =
      ai.decisions(call, %{"model" => "typesafe/jev-latest", "input" => text, "questions" => questions})

- `chat_completions(call, request)` and `decisions(call, request)` take the tool's inputs by string keys and give their answer, or raise. A
  provider may have no key yet, or be down, so whatever uses it keeps working without an answer.
- What a model says is its guess. Show it as one, and let the person change it.
- Cloudflare gives 10,000 Workers AI neurons a day free (the UTC day, per account) and charges past that. Nothing is
  refused or slowed. AI Gateway counts each day's neurons across every app (`neurons` says how many, by app), from what
  Cloudflare's response says it used, or else from a decision model's input tokens at the rate Cloudflare publishes
  for it, and the first time a day's total passes 10,000 it notifies the network's owners, once a day, saying which app
  used the most.
- Each completion is a span in the network's telemetry (`chat <model>`), and its tokens and cost, where the provider says,
  are AI Gateway's spending there (`gen_ai.client.token.usage`, `gen_ai.client.cost`).
