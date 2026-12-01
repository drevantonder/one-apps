defmodule AiGateway do
  @moduledoc """
  AI Gateway: how apps and agents use AI models, in one shape whatever runs them. A request is OpenAI's chat
  completions' messages, text and images, with a JSON Schema for the answer if it wants one; the answer is the
  model's text, and that text read as JSON when a schema was given. OpenAI's shape is what's sent on, since local
  model servers, Workers AI and most hosts speak it.

  A model runs in one of two kinds of place. On a machine of whoever asks, through the service `AiGateway.Local`,
  which talks to the model server running there: its id is `local/<model>`. Or at a hosted endpoint, Workers AI
  among them: a Vault item switched on for this app, with the endpoint's `url` and its `api_key`, whose id is
  `<item>/<model>`. The Vault fills the key into the request, so it's never read here.

  Which model a job uses is an ordered list, whoever asks's own or the network's (`set`), and the first in it
  that's up answers. With no list, a model on their own machines does: nothing hosted, which is paid for by the
  token, is used unless they set it up and named it.
  """
  @behaviour OneCore.App
  alias AiGateway.Local
  alias OneCore.{Artifact, Call, Service}

  # How long a model may take to answer, in seconds.
  @timeout 300
  # How long a hosted one may, which is as long as the Vault waits for a site.
  @fetch_timeout 120

  @impl true
  def icon, do: "icon.svg"

  # Its data is everyone's together: the network's models and jobs, and each person's own beside them (`jobs/<who>`).
  @impl true
  def own, do: :installed

  @impl true
  def requires, do: %{"core" => ">= 0.37.329", "vault" => "to keep your AI keys"}

  # What a person can see and change of it is on its page in Settings: which model each job uses, where models run and
  # which keys are set.
  @impl true
  def settings, do: [%{in: "app", component: "gateway"}]

  @impl true
  def tools do
    model = %{
      type: "string",
      description: "A model's id, as `models` lists them: local/<model> or <Vault item>/<model>"
    }

    job = %{type: "string", description: "What it's for, such as chat or vision: lowercase letters, digits and -"}
    maybe = &%{type: ["boolean", "null"], description: &1}

    [
      %{
        name: "chat",
        description:
          "Asks an AI model (an LLM) a question, to read a photo, sort, sum up or write: answers with its text, the model that answered and where it runs. With a schema, json is the answer read as JSON",
        inputs: %{
          type: "object",
          properties: %{
            messages: %{
              type: "array",
              items: %{type: "object"},
              description:
                ~s(OpenAI's chat messages, each {role, content}. Content is text, or parts: {type: "text", text} and {type: "image_url", image_url: {url: "data:image/jpeg;base64,..."}})
            },
            model: model,
            job: %{
              job
              | description:
                  "The job whose models to try, in order. Left out, vision when there's an image and chat otherwise"
            },
            schema: %{type: "object", description: "A JSON Schema the answer keeps to"},
            max_tokens: %{type: "integer", description: "The most the answer may be, in tokens"},
            temperature: %{type: "number", description: "0 for the same answer each time, higher for more varied ones"}
          },
          required: ["messages"]
        },
        outputs: %{
          type: "object",
          properties: %{
            text: %{type: "string", description: "What the model answered"},
            json: %{description: "With schema: the answer read as JSON, as the schema says"},
            model: %{type: "string", description: "The model that answered, by its id"},
            runs_on: %{type: "string", description: "Where it ran: a machine's name, or the Vault item of an endpoint"}
          },
          required: ["text", "model", "runs_on"]
        }
      },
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
            temperature: %{type: "number", description: "0 for the same answer each time, higher for more varied ones"}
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
        name: "models",
        read_only: true,
        description:
          "Every model you can use, by where it runs, with whether that's up and what each does (vision, structured answers), and which models each job tries, in order",
        inputs: %{type: "object", properties: %{}},
        outputs: %{
          type: "object",
          properties: %{
            places: %{
              type: "array",
              description: "Where models run: a machine of yours, or a hosted endpoint",
              items: %{
                type: "object",
                properties: %{
                  name: %{type: "string", description: "The machine's name, or the endpoint's Vault item"},
                  kind: %{type: "string", enum: ["machine", "hosted"]},
                  server: %{type: "string", description: "A machine's server key"},
                  up: %{type: "boolean", description: "Whether it's answering"},
                  seen: %{type: "integer", description: "When a machine that's off was last seen, in milliseconds since 1970"},
                  problem: %{type: "string", description: "Why it isn't up, where it says"},
                  models: %{
                    type: "array",
                    items: %{
                      type: "object",
                      properties: %{
                        id: %{type: "string", description: "Its id, for chat's model and set"},
                        name: %{type: "string"},
                        vision: maybe.("Whether it reads images, where it says"),
                        structured: maybe.("Whether it keeps to a schema, where it says")
                      },
                      required: ["id", "name"]
                    }
                  }
                },
                required: ["name", "kind", "up", "models"]
              }
            },
            jobs: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  job: %{type: "string"},
                  models: %{type: "array", items: %{type: "string"}, description: "The models it tries, in order"},
                  whose: %{type: "string", enum: ["yours", "everyone's"]}
                },
                required: ["job", "models", "whose"]
              }
            }
          },
          required: ["places", "jobs"]
        }
      },
      %{
        name: "set",
        description:
          "Sets the models a job tries, in order: the first that's up answers. Yours, or everyone's when asked for the network. No models clears it",
        inputs: %{
          type: "object",
          properties: %{job: job, models: %{type: "array", items: model}},
          required: ["job", "models"]
        },
        outputs: %{
          type: "object",
          properties: %{
            job: %{type: "string"},
            models: %{type: "array", items: %{type: "string"}, description: "The models it tries now, in order"},
            whose: %{type: "string", enum: ["yours", "everyone's"]}
          },
          required: ["job", "models", "whose"]
        }
      }
    ]
  end

  @doc """
  Asks a model, for an app that uses this one: `request` is the `chat` tool's inputs, by string keys, and the
  answer is its answer. Raises when no model answered, saying why for each it tried.

      ai = OneCore.Call.app(call, "ai-gateway")
      ai.chat(call, %{"messages" => [%{"role" => "user", "content" => "Hello"}]})["text"]
  """
  def chat(%Call{} = call, request), do: Call.tool(call, "ai-gateway", "chat", request)

  @impl true
  def call("chat", %{"messages" => messages} = inputs, call) do
    images? = Enum.any?(messages, &image?/1)
    job = inputs["job"] || if(images?, do: "vision", else: "chat")

    tries =
      cond do
        model = inputs["model"] ->
          [model]

        list = mine(call)[job] || everyone(call)[job] ->
          list

        true ->
          for %{"id" => id, "vision" => vision} <- own_models(call), vision == true or not images?, uniq: true, do: id
      end

    if tries == [],
      do: raise("No model on your machines can do that, and no models are set for #{job}. `models` lists them.")

    body =
      Map.merge(
        Map.take(inputs, ["messages", "max_tokens", "temperature"]),
        if(schema = inputs["schema"],
          do: %{
            "response_format" => %{"type" => "json_schema", "json_schema" => %{"name" => "answer", "schema" => schema}}
          },
          else: %{}
        )
      )

    Enum.reduce_while(tries, [], fn id, why ->
      case request(call, id, body, inputs["schema"] != nil) do
        {:ok, result} -> {:halt, result}
        {:down, reason} -> {:cont, why ++ ["#{id}: #{reason}"]}
      end
    end)
    |> case do
      %{} = result -> result
      why -> raise "No model answered. " <> Enum.map_join(why, "; ", &String.trim_trailing(&1, ".")) <> "."
    end
  end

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
    attributes = %{"gen_ai.operation.name" => "chat", "gen_ai.provider.name" => provider, "gen_ai.request.model" => id}
    record(call, [%{"name" => "chat #{id}", "attributes" => attributes, "took" => took, "error" => why}])

    if response == nil,
      do:
        raise(OneCore.Status.Error,
          code: code(status),
          reason: "PROVIDER_ERROR",
          domain: "ai-gateway",
          metadata: %{"provider" => provider, "status" => to_string(status)},
          message: why
        )

    used(call, id, response["usage"])
    response
  end

  def call("providers", _inputs, call) do
    # The Vault first: a server that can't open it passes the whole call to one that can.
    hosted = for {owner, item} <- hosted(call), do: listing(owner(call, owner), item)
    %{data: [local(call) | hosted]}
  end

  def call("models", _inputs, call) do
    # The Vault first: a server that can't open it passes the whole call to one that can.
    hosted = for item <- items(call), do: hosted(call, item)
    machines = Task.async_stream(Service.servers(call, Local), &machine(call, &1), timeout: :infinity)
    mine = mine(call)

    jobs =
      for {job, models} <- Map.merge(everyone(call), mine),
          do: %{job: job, models: models, whose: if(Map.has_key?(mine, job), do: "yours", else: "everyone's")}

    %{places: for({:ok, place} <- machines, do: place) ++ hosted, jobs: Enum.sort_by(jobs, & &1.job)}
  end

  def call("set", %{"job" => job, "models" => models}, call) do
    if not (job =~ ~r/^[a-z0-9-]+$/), do: raise("A job's name is lowercase letters, digits and -.")

    for model <- models,
        not String.contains?(model, "/"),
        do: raise("#{model} isn't a model's id: they're local/<model> or <Vault item>/<model>.")

    changed(call.own, "jobs/" <> call.subject, fn jobs ->
      if models == [], do: Map.delete(jobs, job), else: Map.put(jobs, job, Enum.uniq(models))
    end)

    %{job: job, models: Enum.uniq(models), whose: if(call.subject == "network", do: "everyone's", else: "yours")}
  end

  @doc """
  Creates a chat completion, for an app that uses this one: `request` is OpenAI's chat completions request, by string
  keys, with `model` as `<provider>/<model>`, and the answer is OpenAI's chat completion. Raises with what the provider
  said where it didn't answer.

      ai = OneCore.Call.app(call, "ai-gateway")
      ai.chat_completions(call, %{"model" => "google/gemini-flash-latest", "messages" => [%{"role" => "user", "content" => "Hello"}]})
  """
  def chat_completions(%Call{} = call, request), do: Call.tool(call, "ai-gateway", "chat_completions", request)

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
    |> Enum.flat_map(fn owner -> for name <- items(owner(call, owner)), do: {owner, name} end)
    |> Enum.uniq_by(fn {_owner, name} -> String.downcase(name) end)
  end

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
      machines: for(place <- machines, do: Map.drop(place, [:models, :kind])),
      models: Enum.uniq_by(models, & &1["id"])
    }
  end

  # A Vault item's provider and its models, as it lists them at `/models`. Workers AI lists its own elsewhere, in
  # OpenRouter's marketplace shape, which says what each takes and gives.
  defp listing(call, item) do
    place = hosted(call, item)
    provider = %{id: item, owner: call.subject, up: place.up, models: for(m <- place.models, do: model(item, m))}
    provider = if place[:problem], do: Map.put(provider, :problem, place.problem), else: provider

    try do
      Map.put(provider, :url, endpoint(Call.app(call, "vault").value(call, item, "url")))
    rescue
      RuntimeError -> provider
    end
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

  # Each model asked is a span of the call, as OpenTelemetry's conventions for AI name it: Telemetry shows how long
  # each took, and what each used.
  defp request(call, id, body, json?) do
    began = System.monotonic_time(:microsecond)
    response = ask(call, id, body, json?)
    took = (System.monotonic_time(:microsecond) - began) / 1000
    attributes = %{"gen_ai.operation.name" => "chat", "gen_ai.request.model" => id}
    error = if match?({:down, _why}, response), do: elem(response, 1)
    record(call, [%{"name" => "chat #{id}", "attributes" => attributes, "took" => took, "error" => error}])
    response
  end

  # What Telemetry keeps, where it's added: names, sizes and outcomes, never what was asked or answered.
  defp record(call, records) do
    if Enum.any?(Call.apps(call), &(&1.name == "telemetry")),
      do:
        Call.tool(call, "telemetry", "record", %{
          "records" => Enum.map(records, &Map.reject(&1, fn {_, v} -> v == nil end))
        })
  end

  # Asks one model: `{:ok, answer}`, or `{:down, why}` when it isn't up, said no, or answered with what isn't an
  # answer, so the next is asked.
  defp ask(call, "local/" <> model, body, json?) do
    servers = Service.servers(call, Local)

    if servers == [],
      do: {:down, "No machine of yours runs AiGateway.Local"},
      else: ask_machines(call, servers, model, body, json?)
  end

  defp ask(call, id, body, json?) do
    [item, model] = String.split(id, "/", parts: 2)
    vault = Call.app(call, "vault")

    sent =
      try do
        request = %{
          "item" => item,
          "url" => endpoint(vault.value(call, item, "url")) <> "/chat/completions",
          "method" => "post",
          "headers" => %{"authorization" => "Bearer {{api_key}}", "content-type" => "application/json"},
          "body" => JSON.encode!(Map.put(body, "model", model)),
          "timeout" => @timeout
        }

        Call.tool(call, "vault", "fetch", request)
      rescue
        problem in RuntimeError -> {:down, problem.message}
      end

    with %{"status" => status, "body" => body} <- sent, do: handle_response(call, id, item, status, body, json?)
  end

  defp ask_machines(_call, [], _model, _body, _json?), do: {:down, "No machine of yours that's up has it"}

  defp ask_machines(call, [server | rest], model, body, json?) do
    case (try do
            Service.call(call, Local, :chat, [model, body], server)
          rescue
            problem in RuntimeError -> %{"down" => problem.message}
          end) do
      %{"status" => status, "body" => body} ->
        handle_response(call, "local/" <> model, Service.name(server), status, body, json?)

      %{"down" => _why} ->
        ask_machines(call, rest, model, body, json?)
    end
  end

  # What a model said, as an answer: its text, and that read as JSON when a schema was asked for.
  defp handle_response(call, id, runs_on, status, body, json?) when status in 200..299 do
    case JSON.decode(body) do
      {:ok, %{"choices" => [%{"message" => %{"content" => content}} = choice | _]} = decoded} ->
        used(call, id, decoded["usage"])
        text = text(content)
        json = if json?, do: JSON.decode(text), else: {:ok, nil}

        cond do
          text == "" and choice["finish_reason"] == "length" ->
            {:down, "It ran out of room before it answered: give it more max_tokens"}

          match?({:error, _}, json) ->
            {:down, "It answered with what isn't JSON: #{String.slice(text, 0, 200)}"}

          true ->
            {:ok, json} = json
            {:ok, Map.merge(%{model: id, runs_on: runs_on, text: text}, if(json?, do: %{json: json}, else: %{}))}
        end

      _ ->
        {:down, "It answered with what isn't an answer"}
    end
  end

  defp handle_response(_call, _id, _runs_on, status, body, _json?) do
    why =
      case JSON.decode(body) do
        {:ok, %{"error" => %{"message" => message}}} -> message
        {:ok, %{"error" => message}} when is_binary(message) -> message
        {:ok, %{"errors" => [%{"message" => message} | _]}} -> message
        _ -> String.slice(body, 0, 200)
      end

    {:down, "It answered #{status}: #{String.slice(why, 0, 200)}"}
  end

  # What a model said it used: its tokens in and out, and what it cost where the endpoint says, as OpenRouter's
  # does. Telemetry reads them as AI Gateway's spending.
  defp used(call, id, %{} = usage) do
    model = %{"gen_ai.request.model" => id}

    tokens =
      for {type, tokens} <- [{"input", usage["prompt_tokens"]}, {"output", usage["completion_tokens"]}],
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

  defp used(_call, _id, _usage), do: :ok

  # Some servers answer with the content's parts rather than its text.
  defp text(parts) when is_list(parts), do: Enum.map_join(parts, &(&1["text"] || ""))
  defp text(text), do: text || ""

  defp image?(%{"content" => parts}) when is_list(parts), do: Enum.any?(parts, &(&1["type"] == "image_url"))
  defp image?(_message), do: false

  # The models on whoever asks's machines that are up, this machine's first.
  defp own_models(call) do
    servers = Service.servers(call, Local)
    here = Enum.filter(servers, &(&1 == call.server))

    for server <- here ++ (servers -- here),
        %{up: true, models: models} <- [machine(call, server)],
        model <- models,
        do: model
  end

  # A machine that's off says when it was last seen, which its screen says in its grey line, and isn't asked.
  defp machine(call, server) do
    place = %{name: Service.name(server), kind: "machine", server: server}

    with at when is_integer(at) <- Service.seen(server) do
      Map.merge(place, %{up: false, models: [], seen: at})
    else
      _ -> models(call, server, place)
    end
  end

  defp models(call, server, place) do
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

  # A hosted endpoint's models, as it lists them. Workers AI lists its own elsewhere than the rest, in
  # OpenRouter's marketplace shape, which says what each takes and gives.
  defp hosted(call, item) do
    place = %{name: item, kind: "hosted"}
    vault = Call.app(call, "vault")

    try do
      url = endpoint(vault.value(call, item, "url"))

      listing =
        if String.ends_with?(url, "/ai/v1"),
          do: String.replace_suffix(url, "/v1", "/models/search?format=openrouter"),
          else: url <> "/models"

      case Call.tool(call, "vault", "fetch", %{"item" => item, "url" => listing, "headers" => %{"authorization" => "Bearer {{api_key}}"}}) do
        %{"status" => status, "body" => body} when status in 200..299 ->
          listed =
            with {:ok, %{} = response} <- JSON.decode(body), do: response["data"] || response["result"] || [], else: (_ -> [])

          models =
            for model <- listed,
                is_map(model),
                model = listed(model),
                model != nil,
                do: Map.put(model, "id", "#{item}/#{model["name"]}")

          Map.merge(place, %{up: true, models: Enum.sort_by(models, & &1["name"])})

        %{"status" => status} ->
          Map.merge(place, %{up: false, models: [], problem: "It answered #{status} when asked for its models."})
      end
    rescue
      problem in RuntimeError -> Map.merge(place, %{up: false, models: [], problem: problem.message})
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

  def listed(_model), do: nil

  defp endpoint(url), do: String.trim_trailing(String.trim(url), "/")

  # The Vault's items switched on for this app: the hosted endpoints whoever asks set up.
  defp items(call), do: for(%{name: name} <- Call.app(call, "vault").items(call), do: name)

  # The lists of models each job tries: whoever asks's own, and the network's, which are everyone's.
  defp mine(%Call{subject: "network"}), do: %{}
  defp mine(call), do: jobs(call, call.subject)
  defp everyone(call), do: jobs(call, "network")

  defp jobs(call, who) do
    case Artifact.read(call.own, "jobs/" <> who) do
      {:ok, data, _tag} -> JSON.decode!(data)
      :absent -> %{}
    end
  end

  # Changes a blob of JSON, again if another call changed it first.
  defp changed(own, name, change) do
    written =
      case Artifact.read(own, name) do
        {:ok, data, tag} -> Artifact.replace(own, name, JSON.encode!(change.(JSON.decode!(data))), tag)
        :absent -> Artifact.write(own, name, JSON.encode!(change.(%{})))
      end

    if written == :ok, do: :ok, else: changed(own, name, change)
  end
end
