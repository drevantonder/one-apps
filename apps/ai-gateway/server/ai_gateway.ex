defmodule AiGateway do
  @moduledoc """
  AI Gateway: an AI gateway, as Cloudflare's AI Gateway, LiteLLM and Agentgateway are. Whoever calls it names the model,
  as `<provider>/<model>`, and asks it in OpenAI's chat completions API, which is sent on to the provider as it is,
  and answered with the provider's chat completion as it is: local model servers, Gemini, Anthropic, OpenRouter,
  Workers AI and Cloudflare's AI Gateway all speak it.

  A provider is `local`, the model servers on whoever asks's machines, through the service `AiGateway.Local`, or a
  Vault item switched on for this app, with the provider's `url` and its `api_key`: theirs, or else the network's,
  which serves everyone. The Vault fills the key into the request, so it's never read here.
  """
  @behaviour OneCore.App
  alias AiGateway.{Local, Neurons, Usage}
  alias OneCore.{Call, Service}

  # How long a hosted model may take to answer, in seconds, which is as long as the Vault waits for a site.
  @fetch_timeout 120

  @impl true
  def icon, do: "icon.svg"

  @impl true
  def requires do
    %{
      "core" => ">= 0.37.329",
      "vault" => "to keep your AI keys",
      "database" => "to count each day's Cloudflare AI use",
      "notifications" => "to tell the owners when a day's use passes Cloudflare's free allowance",
      "permissions" => "to know who the owners are"
    }
  end

  # What a person can see of it is on its page in Settings: the providers they can use, whose key each is, and the
  # models each has.
  @impl true
  def settings, do: [%{in: "app", component: "gateway"}]

  @impl true
  def tools do
    [
      %{
        name: "chat_completions",
        description:
          "Creates a chat completion, as OpenAI's chat completions API does: asks the model you name (an LLM) to read a photo, sort, sum up or write. The request and the response are OpenAI's, whichever provider runs it",
        inputs: %{
          type: "object",
          properties: %{
            model: %{
              type: "string",
              description:
                "<provider>/<model>, as `providers` lists them: local/<model> runs on your machines, and any other provider is a Vault item, such as google/gemini-flash-latest"
            },
            messages: %{
              type: "array",
              items: %{type: "object"},
              description:
                ~s(OpenAI's chat messages, each {role, content}. Content is text, or parts: {type: "text", text} and {type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}})
            },
            response_format: %{
              type: "object",
              description:
                ~s(OpenAI's: {"type": "json_schema", "json_schema": {"name": "answer", "schema": {...}}} for an answer that keeps to a JSON Schema)
            },
            max_tokens: %{type: "integer", description: "The most the answer may be, in tokens"},
            temperature: %{type: "number", description: "0 for the same answer each time, higher for more varied ones"},
            service_tier: %{
              type: "string",
              description:
                "OpenAI's: the tier the provider runs it on, as it names them. Gemini's \"flex\" is half price, for what nobody waits on: it may take minutes, and fails with UNAVAILABLE where it's busy"
            }
          },
          required: ["model", "messages"]
        },
        outputs: %{
          type: "object",
          description: "OpenAI's chat completion, as the provider answered it",
          properties: %{
            id: %{type: "string"},
            model: %{type: "string"},
            choices: %{type: "array", items: %{type: "object"}, description: "choices[0].message.content is the answer"},
            usage: %{type: "object", description: "prompt_tokens, completion_tokens, and cost where the provider says it"}
          },
          required: ["choices"]
        }
      },
      %{
        name: "decisions",
        description:
          "Evaluates an input against named yes/no (`noul`), multiple-choice (`choice`), or rubric (`score`) questions using a decision model (Gemini Decision 1, Typesafe Jev, Cloudflare Clef), returning typed answers with probabilities.",
        inputs: %{
          type: "object",
          properties: %{
            model: %{
              type: "string",
              description:
                "<provider>/<model>, such as google/gemini-decision-1, typesafe/jev-latest, or workers-ai/@cf/cloudflare/clef-flash"
            },
            input: %{
              description:
                "What to evaluate: plain text, a JSON object, or an array of parts: {type: \"text\", text}, and photos as {type: \"image\", data: <base64>, mime_type: \"image/jpeg\"} or OpenAI's {type: \"image_url\", image_url: {url: \"data:image/jpeg;base64,...\"}}. Clef takes up to 4 images (PNG, JPEG or WebP), each costing up to about 1,000 input tokens, so send each at no more than 1 megapixel"
            },
            questions: %{
              type: "object",
              description:
                "Named questions to evaluate in parallel, each {type: \"noul\" | \"choice\" | \"score\", instructions, criteria?, levels?}"
            }
          },
          required: ["model", "input", "questions"]
        },
        outputs: %{
          type: "object",
          description: "Typed decision answers keyed by question name, plus token usage where reported",
          properties: %{
            model: %{type: "string"},
            answers: %{type: "object"},
            usage: %{type: "object"}
          },
          required: ["answers"]
        }
      },
      %{
        name: "providers",
        read_only: true,
        description:
          "The providers you can use and the models each has: local, your machines' model servers, and each AI key in the Vault (a Vault item with url and api_key, switched on for AI Gateway, yours or the network's)",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            data: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  id: %{type: "string", description: "What a model's id starts with: local, or the Vault item's name"},
                  owner: %{type: "string", description: "Whose Vault keeps its key: users/<id>, groups/<name> or network"},
                  url: %{type: "string", description: "Where its OpenAI-compatible API is"},
                  up: %{type: "boolean", description: "Whether it answered"},
                  problem: %{type: "string", description: "Why it isn't up, where it says"},
                  machines: %{type: "array", items: %{type: "object"}, description: "local's: each machine, its name, whether it's up, when one that's off was last seen"},
                  models: %{
                    type: "array",
                    description: "OpenAI's model objects, with what each takes as OpenRouter says it, where the provider says",
                    items: %{
                      type: "object",
                      properties: %{
                        id: %{type: "string", description: "<provider>/<model>, for chat_completions"},
                        owned_by: %{type: "string"},
                        architecture: %{type: "object", description: "input_modalities: text, image"},
                        supported_parameters: %{type: "array", items: %{type: "string"}}
                      },
                      required: ["id"]
                    }
                  }
                },
                required: ["id", "up", "models"]
              }
            }
          },
          required: ["data"]
        }
      },
      %{
        name: "neurons",
        read_only: true,
        description:
          "How many Cloudflare Workers AI neurons were used today (UTC), in total and by app, against the 10,000 a day Cloudflare gives free, and whether the owners were told it passed",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            day: %{type: "string", description: "The UTC day, YYYY-MM-DD"},
            total: %{type: "number", description: "Neurons used today, across every app"},
            free: %{type: "integer", description: "The neurons Cloudflare gives free each day"},
            apps: %{type: "object", description: "Neurons used today by each app, or by no app where a person or an agent called"},
            alerted: %{type: "boolean", description: "Whether the owners were told today's use passed the free allowance"}
          },
          required: ["day", "total", "free", "apps", "alerted"]
        }
      },
      %{
        name: "models",
        read_only: true,
        description: "Every model you can use, as OpenAI's /models lists them, by its id for chat_completions: <provider>/<model>",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            object: %{type: "string", enum: ["list"]},
            data: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  id: %{type: "string", description: "<provider>/<model>, for chat_completions"},
                  object: %{type: "string", enum: ["model"]},
                  owned_by: %{type: "string", description: "Its provider"},
                  architecture: %{type: "object", description: "OpenRouter's: input_modalities, text and image"},
                  supported_parameters: %{type: "array", items: %{type: "string"}, description: "OpenRouter's: response_format where it keeps to a JSON Schema"}
                },
                required: ["id", "object", "owned_by"]
              }
            }
          },
          required: ["object", "data"]
        }
      }
    ]
  end

  @impl true
  def call("chat_completions", %{"model" => id} = request, call) do
    {provider, model} = model!(id)
    # A tool answers once, so the completion is asked for whole.
    body = request |> Map.delete("stream") |> Map.put("model", model)
    began = System.monotonic_time(:microsecond)
    {status, answered} = completion(call, provider, model, body)
    took = (System.monotonic_time(:microsecond) - began) / 1000

    response =
      with true <- status in 200..299, {:ok, %{"choices" => [_ | _]} = response} <- JSON.decode(answered),
           do: response,
           else: (_ -> nil)

    why = if response == nil, do: problem(provider, status, answered)
    # The tier asked for (`openai.request.service_tier`, OpenTelemetry's), as Gemini's OpenAI-compatible API doesn't say it ran on it.
    attributes =
      Map.reject(
        %{"gen_ai.operation.name" => "chat", "gen_ai.provider.name" => provider, "gen_ai.request.model" => id, "openai.request.service_tier" => request["service_tier"]},
        &(elem(&1, 1) == nil)
      )

    record(call, [%{"name" => "chat #{id}", "kind" => "client", "attributes" => attributes, "took" => took, "error" => why}])

    if response == nil,
      do:
        raise(OneCore.Status.Error,
          code: code(status),
          reason: "PROVIDER_ERROR",
          domain: "ai-gateway",
          metadata: %{"provider" => provider, "status" => to_string(status)},
          message: why
        )

    used(call, attributes, response["usage"])
    meter(call, model, response["usage"])
    response
  end

  def call("decisions", %{"model" => id} = request, call) do
    {provider, model} = model!(id)
    began = System.monotonic_time(:microsecond)
    {status, answered} = decision(call, provider, model, request)
    took = (System.monotonic_time(:microsecond) - began) / 1000

    response =
      with true <- status in 200..299, {:ok, decoded} <- JSON.decode(answered) do
        case decoded do
          %{"answers" => %{} = _} = resp -> resp
          %{"result" => %{"answers" => %{} = _} = resp} -> resp
          _ -> nil
        end
      else
        _ -> nil
      end

    why = if response == nil, do: problem(provider, status, answered)
    attributes = %{"gen_ai.operation.name" => "decisions", "gen_ai.provider.name" => provider, "gen_ai.request.model" => id}
    record(call, [%{"name" => "decisions #{id}", "kind" => "client", "attributes" => attributes, "took" => took, "error" => why}])

    if response == nil,
      do:
        raise(OneCore.Status.Error,
          code: code(status),
          reason: "PROVIDER_ERROR",
          domain: "ai-gateway",
          metadata: %{"provider" => provider, "status" => to_string(status)},
          message: why
        )

    used(call, attributes, response["usage"])
    meter(call, model, response["usage"])
    response
  end

  def call("neurons", _inputs, call), do: Usage.today(call)

  def call("providers", _inputs, call), do: %{data: providers(call)}

  def call("models", _inputs, call),
    do: %{object: "list", data: for(%{up: true, models: models} <- providers(call), model <- models, do: model)}

  # The Vault first: a server that can't open it passes the whole call to one that can.
  defp providers(call) do
    hosted = for {owner, item} <- hosted(call), do: listing(owner(call, owner), item)
    [local(call) | hosted]
  end

  @doc """
  Creates a chat completion, for an app that uses this one: `request` is OpenAI's chat completions request, by string
  keys, with `model` as `<provider>/<model>`, and the answer is OpenAI's chat completion. Raises with what the provider
  said where it didn't answer.

      ai = OneCore.Call.app(call, "ai-gateway")
      ai.chat_completions(call, %{"model" => "google/gemini-flash-latest", "messages" => [%{"role" => "user", "content" => "Hello"}]})
  """
  def chat_completions(%Call{} = call, request), do: Call.tool(call, "ai-gateway", "chat_completions", request)

  @doc """
  Evaluates structured yes/no, multiple-choice, or rubric questions with a decision model (Gemini Decision 1,
  Typesafe Jev, or Cloudflare Workers AI Clef): `request` has `"model"` (`<provider>/<model>`), `"input"`, and
  `"questions"`, and returns `%{"answers" => ..., "usage" => ...}`.

      ai = OneCore.Call.app(call, "ai-gateway")
      ai.decisions(call, %{"model" => "typesafe/jev-latest", "input" => text, "questions" => questions})
  """
  def decisions(%Call{} = call, request), do: Call.tool(call, "ai-gateway", "decisions", request)

  # A model's id, as Agentgateway, Cloudflare's AI Gateway, OpenCode and LiteLLM write it: its provider, then the
  # provider's own name for it, which may have / in it too (OpenRouter's anthropic/claude-sonnet-4.5).
  defp model!(id) do
    case String.split(id, "/", parts: 2) do
      [provider, model] when provider != "" and model != "" ->
        {provider, model}

      _ ->
        raise OneCore.Status.Error,
          code: :invalid_argument,
          reason: "MODEL_ID",
          domain: "ai-gateway",
          message: "#{id} isn't a model's id: it's <provider>/<model>, as `providers` lists them."
    end
  end

  # Sends a completion to the provider: `{status, body}`, its HTTP status and what it said, or `{nil, why}` where it
  # didn't answer.
  defp completion(call, "local", model, body) do
    case ask_machines(Service.servers(call, Local), call, model, body) do
      %{"status" => status, "body" => answered} -> {status, answered}
      %{"down" => why} -> {nil, why}
    end
  end

  defp completion(call, provider, _model, body) do
    {owner, item} = provider!(call, provider)
    on = owner(call, owner)

    request = %{
      "item" => item,
      "url" => endpoint(Call.app(on, "vault").value(on, item, "url")) <> "/chat/completions",
      "method" => "post",
      "headers" => %{"authorization" => "Bearer {{api_key}}", "content-type" => "application/json"},
      "body" => JSON.encode!(body),
      "timeout" => @fetch_timeout
    }

    %{"status" => status, "body" => answered} = Call.tool(on, "vault", "fetch", request)
    {status, answered}
  end

  # Sends a decision request to the provider: translates the differences between Google's Gemini Decisions API
  # (`input` at `/decisions`, `x-goog-api-key`, image parts as they are), Cloudflare Workers AI (`state` at
  # `/run/<model>`, images in `images`) and Typesafe System One (`state` at `/systemone`, images in `assets`).
  defp decision(call, provider, model, request) do
    {owner, item} = provider!(call, provider)
    on = owner(call, owner)
    url = endpoint(Call.app(on, "vault").value(on, item, "url"))

    {target, headers, body} =
      cond do
        String.contains?(url, "generativelanguage.googleapis.com") ->
          {
            String.replace_suffix(url, "/openai", "") <> "/decisions",
            %{"x-goog-api-key" => "{{api_key}}", "content-type" => "application/json"},
            Map.put(request, "model", model)
          }

        String.ends_with?(url, "/ai/v1") ->
          {rest, images} = split_images(request["input"])
          state = Map.put(Map.drop(request, ["model", "input"]), "state", rest)

          if length(images) > 4,
            do:
              raise(OneCore.Status.Error,
                code: :invalid_argument,
                reason: "TOO_MANY_IMAGES",
                domain: "ai-gateway",
                message: "Clef takes at most 4 images, and this has #{length(images)}."
              )

          {
            String.replace_suffix(url, "/v1", "") <> "/run/" <> model,
            %{"authorization" => "Bearer {{api_key}}", "content-type" => "application/json"},
            if(images == [],
              do: state,
              else: Map.put(state, "images", for({mime, data} <- images, do: %{"content_type" => mime, "base64" => data}))
            )
          }

        true ->
          {rest, images} = split_images(request["input"])
          refs = for {_image, n} <- Enum.with_index(images, 1), do: "image-#{n}"

          assets =
            for {{mime, data}, ref} <- Enum.zip(images, refs), into: %{} do
              {ref, %{"type" => "image", "format" => String.replace_prefix(mime, "image/", ""), "data_base64" => data}}
            end

          body = request |> Map.delete("input") |> Map.put("model", model)

          {
            url <> "/systemone",
            Map.merge(
              %{"authorization" => "Bearer {{api_key}}", "content-type" => "application/json"},
              if(images == [], do: %{}, else: %{"typesafe-danger-zone-images" => "true"})
            ),
            if(images == [],
              do: Map.put(body, "state", rest),
              else: body |> Map.put("state", List.wrap(rest) ++ refs) |> Map.put("assets", assets)
            )
          }
      end

    fetch = %{
      "item" => item,
      "url" => target,
      "method" => "post",
      "headers" => headers,
      "body" => JSON.encode!(body),
      "timeout" => @fetch_timeout
    }

    %{"status" => status, "body" => answered} = Call.tool(on, "vault", "fetch", fetch)
    {status, answered}
  end

  # Takes the image parts out of a decision's `input` when it's a list of parts, as `{the other parts, images}`,
  # each image as `{mime type, base64}`. An image is a part in Gemini's shape, `{type: "image", data, mime_type}`,
  # or OpenAI's, `{type: "image_url", image_url: {url: "data:<mime type>;base64,<data>"}}`.
  defp split_images(parts) when is_list(parts) do
    parts = Enum.map(parts, &{&1, image(&1)})
    {for({part, nil} <- parts, do: part), for({_part, image} when image != nil <- parts, do: image)}
  end

  defp split_images(input), do: {input, []}

  defp image(%{"type" => "image", "data" => data, "mime_type" => mime}), do: {mime, data}

  defp image(%{"type" => "image_url", "image_url" => image_url}) do
    url = if is_map(image_url), do: image_url["url"], else: image_url

    case Regex.run(~r/\Adata:([^;,]+);base64,(.*)\z/s, to_string(url)) do
      [_, mime, data] ->
        {mime, data}

      nil ->
        raise OneCore.Status.Error,
          code: :invalid_argument,
          reason: "IMAGE_NOT_DATA",
          domain: "ai-gateway",
          message: "An image is sent as a data URL, data:image/jpeg;base64,..., or as {type: \"image\", data, mime_type}."
    end
  end

  defp image(_part), do: nil

  # The machines that have the model, this one first, until one answers.
  defp ask_machines(servers, call, model, body) do
    here = Enum.filter(servers, &(&1 == call.server))

    Enum.reduce_while(here ++ (servers -- here), %{"down" => "No machine of yours that's up has #{model}"}, fn server, down ->
      case (try do
              Service.call(call, Local, :chat, [model, body], server)
            rescue
              problem in RuntimeError -> %{"down" => problem.message}
            end) do
        %{"status" => _} = answered -> {:halt, answered}
        %{"down" => _} -> {:cont, down}
      end
    end)
  end

  # The provider named `name`: a Vault item switched on for this app, by that name, whatever its case, in the Vault
  # of whoever the call is for, or else the network's, as `{owner, item}`.
  defp provider!(call, name) do
    Enum.find(hosted(call), fn {_owner, item} -> String.downcase(item) == String.downcase(name) end) ||
      raise OneCore.Status.Error,
        code: :not_found,
        reason: "NO_PROVIDER",
        domain: "ai-gateway",
        message:
          "There's no provider named #{name}: it's a Vault item named #{name}, with its url and api_key, switched on for AI Gateway. `providers` lists them."
  end

  # The Vault items switched on for this app, as `{owner, item}`: whoever the call is for's, then the network's,
  # whose items by a name of theirs they don't see.
  defp hosted(call) do
    Enum.uniq([call.subject, "network"])
    |> Enum.flat_map(fn owner -> for name <- items(call, owner), do: {owner, name} end)
    |> Enum.uniq_by(fn {_owner, name} -> String.downcase(name) end)
  end

  # The Vault items `owner` switched on for this app. The network's Vault opens only on a server that acts for the
  # network, which its keys are handed to, so a call on another, a person's own, is run by one of the network's
  # instead, still as theirs. That's only where the network switched an item on for this app, which reaching its
  # Vault as an editor says (`vault`'s skill), so one with no keys there runs where it is.
  defp items(call, "network" = owner) do
    network = owner(call, owner)

    cond do
      not Call.reaches?(network, "network/made/vault/items", "editor") -> []
      call.subject == owner or OneCore.Servers.here?(owner) -> items(network)
      true -> Call.forward(call, owner)
    end
  end

  defp items(call, owner), do: items(owner(call, owner))

  # The call as it reaches `owner`'s Vault. The network's is reached as the network, as one of its scheduled jobs
  # would: a key its owners switched on for AI Gateway serves everyone in it, as the network's OAuth clients do in
  # the Vault, though its members don't reach its Vault themselves.
  defp owner(call, "network"), do: %{call | subject: "network", actor: nil}
  defp owner(call, owner), do: %{call | subject: owner}

  # The models on whoever asks's machines, by machine: `local`.
  defp local(call) do
    machines =
      Task.async_stream(Service.servers(call, Local), &machine(call, &1), timeout: :infinity)
      |> Enum.map(fn {:ok, place} -> place end)

    models =
      for %{models: models} <- machines, %{"name" => name} = model <- models, uniq: true do
        modalities = if is_boolean(model["vision"]), do: %{"input_modalities" => if(model["vision"], do: ["text", "image"], else: ["text"])}
        Map.reject(%{"id" => "local/" <> name, "object" => "model", "owned_by" => "local", "architecture" => modalities, "supported_parameters" => ["response_format"]}, &(elem(&1, 1) == nil))
      end

    %{
      id: "local",
      up: Enum.any?(machines, & &1.up),
      machines: for(place <- machines, do: Map.delete(place, :models)),
      models: Enum.uniq_by(models, & &1["id"])
    }
  end

  defp model(provider, listed) do
    modalities = if is_boolean(listed["vision"]), do: %{"input_modalities" => if(listed["vision"], do: ["text", "image"], else: ["text"])}
    parameters = if listed["structured"] == true, do: ["response_format"]

    Map.reject(
      %{"id" => "#{provider}/#{listed["name"]}", "object" => "model", "owned_by" => provider, "architecture" => modalities, "supported_parameters" => parameters},
      &(elem(&1, 1) == nil)
    )
  end

  # What a provider said where it gave no completion, for a person: its error's message where it says one.
  defp problem(provider, nil, why), do: "#{provider} didn't answer: #{why}"

  defp problem(provider, status, body) do
    said =
      case JSON.decode(body) do
        {:ok, %{"error" => %{"message" => message}}} -> message
        {:ok, %{"error" => message}} when is_binary(message) -> message
        {:ok, %{"errors" => [%{"message" => message} | _]}} -> message
        {:ok, %{"choices" => _}} -> "a completion with no choices"
        _ -> String.slice(body, 0, 200)
      end

    "#{provider} answered #{status}: #{String.slice(said, 0, 300)}"
  end

  # An HTTP status as the canonical code it maps to (google/rpc/code.proto's table), so a caller knows whether asking
  # again may help: a provider that didn't answer, or is overloaded or down, is UNAVAILABLE.
  defp code(nil), do: :unavailable
  defp code(400), do: :invalid_argument
  defp code(401), do: :unauthenticated
  defp code(403), do: :permission_denied
  defp code(404), do: :not_found
  defp code(409), do: :aborted
  defp code(429), do: :resource_exhausted
  defp code(501), do: :unimplemented
  defp code(504), do: :deadline_exceeded
  defp code(status) when status in [502, 503], do: :unavailable
  defp code(status) when status in 200..299, do: :internal
  defp code(status) when status >= 500, do: :internal
  defp code(_status), do: :failed_precondition

  # What GreptimeDB keeps, where it's installed: names, sizes and outcomes, never what was asked or answered.
  defp record(call, records) do
    if Enum.any?(Call.apps(call), &(&1.name == "greptimedb")),
      do:
        Call.tool(call, "greptimedb", "record", %{
          "records" => Enum.map(records, &Map.reject(&1, fn {_, v} -> v == nil end))
        })
  end

  # Counts the Workers AI neurons a response used, across every app (`AiGateway.Usage`).
  defp meter(call, model, usage) do
    neurons = Neurons.used(model, usage)
    if neurons > 0, do: Usage.count(call, Neurons.app(call.caller), neurons, Neurons.free())
  end

  # What a model said it used: its tokens in and out, and what it cost where the endpoint says, as OpenRouter's
  # does. They're what AI Gateway spent, in GreptimeDB.
  defp used(call, model, %{} = usage) do
    tokens =
      for {type, tokens} <- [
            {"input", usage["prompt_tokens"] || usage["input_tokens"]},
            {"output", usage["completion_tokens"] || usage["output_tokens"]}
          ],
          is_integer(tokens),
          do: %{
            "name" => "gen_ai.client.token.usage",
            "attributes" => Map.put(model, "gen_ai.token.type", type),
            "value" => tokens
          }

    cost =
      if is_number(usage["cost"]),
        do: [%{"name" => "gen_ai.client.cost", "attributes" => model, "value" => usage["cost"]}],
        else: []

    if tokens ++ cost != [], do: record(call, tokens ++ cost)
  end

  defp used(_call, _model, _usage), do: :ok

  # A machine that's off says when it was last seen, which its screen says in its grey line, and isn't asked.
  defp machine(call, server) do
    place = %{name: Service.name(server), server: server}

    with at when is_integer(at) <- Service.seen(server) do
      Map.merge(place, %{up: false, models: [], seen: at})
    else
      _ -> machine_models(call, server, place)
    end
  end

  defp machine_models(call, server, place) do
    try do
      case Service.call(call, Local, :models, [], server) do
        %{"running" => []} ->
          Map.merge(place, %{
            up: false,
            models: [],
            problem: "No model server runs on it: Ollama, llama.cpp's llama-server or LM Studio."
          })

        %{"models" => models} ->
          Map.merge(place, %{up: true, models: for(m <- models, do: Map.put(m, "id", "local/" <> m["name"]))})
      end
    rescue
      problem in RuntimeError -> Map.merge(place, %{up: false, models: [], problem: problem.message})
    end
  end

  # A Vault item's provider and its models, as it lists them at `/models`. Workers AI lists its own elsewhere, in
  # OpenRouter's marketplace shape, which says what each takes and gives. Anthropic's is asked with its own headers,
  # as its API takes a key only there.
  defp listing(call, item) do
    provider = %{id: item, owner: call.subject}
    headers = %{"authorization" => "Bearer {{api_key}}", "x-api-key" => "{{api_key}}", "anthropic-version" => "2023-06-01"}

    try do
      url = endpoint(Call.app(call, "vault").value(call, item, "url"))
      at = if String.ends_with?(url, "/ai/v1"), do: String.replace_suffix(url, "/v1", "/models/search?format=openrouter"), else: url <> "/models"

      case Call.tool(call, "vault", "fetch", %{"item" => item, "url" => at, "headers" => headers}) do
        %{"status" => status, "body" => body} when status in 200..299 ->
          said = with {:ok, %{} = response} <- JSON.decode(body), do: response["data"] || response["result"] || response["models"] || [], else: (_ -> [])
          models = for model <- said, is_map(model), model = listed(model), model != nil, do: model(item, model)
          Map.merge(provider, %{url: url, up: true, models: Enum.sort_by(models, & &1["id"])})

        %{"status" => status} ->
          Map.merge(provider, %{url: url, up: false, models: [], problem: "It answered #{status} when asked for its models."})
      end
    rescue
      problem in RuntimeError -> Map.merge(provider, %{up: false, models: [], problem: problem.message})
    end
  end

  @doc false
  # One model as an endpoint lists it: OpenAI's `id` alone, or with what it takes and gives in OpenRouter's
  # shapes (its public API's `architecture` and `supported_parameters`, or the marketplace's modalities, as
  # Workers AI and llama.cpp say it). What's not said is `nil`. A model that gives no text is none.
  def listed(%{"id" => id} = model) do
    types = fn list -> list && Enum.map(list, &if(is_map(&1), do: &1["type"], else: &1)) end
    takes = types.(get_in(model, ["architecture", "input_modalities"]) || model["input_modalities"])
    outputs = types.(get_in(model, ["architecture", "output_modalities"]) || model["output_modalities"])

    parameters =
      case model["supported_parameters"] do
        list when is_list(list) ->
          list

        _ ->
          for %{"type" => "text", "supported_parameters" => %{} = parameters} <- model["output_modalities"] || [],
              {name, _} <- parameters,
              do: name
      end

    if outputs == nil or "text" in outputs do
      %{
        "name" => id,
        "vision" => takes && "image" in takes,
        "structured" =>
          if(parameters != [], do: Enum.any?(["structured_outputs", "response_format"], &(&1 in parameters)))
      }
    end
  end

  def listed(%{"name" => name}) when is_binary(name), do: %{"name" => name, "vision" => nil, "structured" => nil}
  def listed(_model), do: nil

  defp endpoint(url), do: String.trim_trailing(String.trim(url), "/")

  # The Vault's items switched on for this app: the hosted endpoints whoever asks set up.
  defp items(call), do: for(%{name: name} <- Call.app(call, "vault").items(call), do: name)
end
