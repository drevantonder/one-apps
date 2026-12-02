# What AI Gateway tells the owners of a day's Cloudflare neurons, in every interleaving:
# `elixir apps/ai-gateway/server/checks/neurons.exs`.
#
# Three apps use neurons at once against a lowered limit (`AiGateway.Usage.count/4`, over the model checker's SQLite fake
# for its database, `tooling/explore`), and a server may stop at any step, as it does between a day's count being kept
# and the notification being sent. After each interleaving: the owners were told at most once each, a day's total is
# past the limit exactly where the day's alert is kept (one transaction keeps both, so no two uses are both first),
# and where no server stopped, each owner was told exactly when the total passed the limit, naming the app that used the
# most.
root = Path.expand("../../../..", __DIR__)

Mix.install([
  {:explore, git: "https://github.com/drevantonder/the-one-app.git", sparse: "tooling/explore", ref: "f04dd64def2ff075c0858bdfd328f5a847ec16a1", depth: 1},
  {:exqlite, "~> 0.43"}
])

defmodule Db do
  defdelegate transaction(call, schema, fun), to: Explore.Database
  defdelegate query(db, sql, values), to: Explore.Database
end

# What AI Gateway asks of One Core: the database, the network's owners, and a notification sent, which a server may stop
# before.
defmodule OneCore.Call do
  defstruct [:subject, :actor, :caller]
  def app(_call, "database"), do: Db
  def tool(_call, "permissions", "users", _inputs), do: %{"users" => ["users/alice", "users/bob"]}

  def tool(_call, "notifications", "send", %{"to" => owner} = message) do
    Explore.step("send to #{owner}")
    :ets.insert(Explore.Database, {{:sent, owner}, message["text"]})
    %{}
  end
end

Explore.require(root, ~w(apps/ai-gateway/server/ai_gateway/neurons.ex))
Code.with_diagnostics([log: false], fn -> Code.require_file("apps/ai-gateway/server/ai_gateway/usage.ex", root) end)

call = struct(OneCore.Call, subject: "users/carol", actor: "users/carol")
limit = 10
uses = %{claims: 6, board: 5, agent: 4}

requests =
  for {app, neurons} <- uses, into: %{} do
    {app, fn _world -> AiGateway.Usage.count(call, Atom.to_string(app), neurons, limit) end}
  end

run_all = fn crashes ->
  %{
    name: "three apps use neurons at once against a limit of #{limit}, and #{crashes} server stops",
    world: fn -> Explore.Database.start() end,
    requests: requests,
    crashes: crashes,
    always: fn run ->
      rows = Explore.Database.query(nil, "select app, neurons from neurons")
      total = rows |> Enum.map(& &1["neurons"]) |> Enum.sum()
      kept = Explore.Database.query(nil, "select day from neuron_alerts") != []
      sent = for [owner, text] <- :ets.match(Explore.Database, {{:sent, :"$1"}, :"$2"}), do: {owner, text}
      # The most any one app used, as `Explore.Database` kept it.
      top = rows |> Enum.max_by(& &1["neurons"], fn -> %{"app" => nil} end) |> Map.fetch!("app")

      cond do
        kept != (total > limit) ->
          "the day's alert is #{if kept, do: "kept", else: "not kept"} with #{total} neurons counted against a limit of #{limit}"

        length(sent) != length(Enum.uniq(sent)) ->
          "an owner was told twice: #{inspect(sent)}"

        crashes == 0 and total > limit and length(sent) != 2 ->
          "past the limit, each of the 2 owners should be told once, and #{length(sent)} were"

        crashes == 0 and total <= limit and sent != [] ->
          "the owners were told with #{total} neurons counted, which isn't past #{limit}"

        crashes == 0 and sent != [] and Enum.any?(sent, fn {_owner, text} -> not String.contains?(text, "most by ") end) ->
          "a notification doesn't say which app used the most: #{inspect(sent)}"

        crashes == 0 and total > limit and top == nil ->
          "no app counted"

        true ->
          nil
      end
    end
  }
end

Explore.main([run_all.(0), run_all.(1)])
