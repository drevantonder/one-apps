# One machine holds a WhatsApp link, in every interleaving:
# `ONE_APP=<a checkout of the One App> elixir apps/whatsapp/server/checks/owner.exs`.
#
# Two machines, a and b, run WhatsApp's service. The real app (`WhatsApp`: `move`, `sign_out`, `claim`, `here`,
# `store_session`, `ended`) runs over the model checker's SQLite fake for its database and its bucket, with a Vault
# that's one step a call, and each machine's service does as `WhatsApp.Link` does, by `WhatsApp.Link.Rules`: it starts
# a link only where the app says it's its own (`claim`), looks which are its and makes what runs match, keeps its
# session as its program sends it out, stops it for `move` and signs it out for `sign_out`. The environment may stop
# a request at any step, lose an ask of a machine or of the bucket or its answer, hold one up or send it twice, and
# take a machine down and back (`checks/assumptions.exs`). A session's content says which start of it kept it, and
# how many times, so what each start carried on from is known.
#
# After each interleaving:
# - a copy at the `epoch` its row is at runs only on the machine the row names, and only while it's live; and no copy
#   whose row had moved on keeps its session;
# - the session kept is never older than one the app said it kept, and a link starts from no older than one kept
#   while its row still named the copy that kept it;
# - once each machine that's up has looked which links are its, exactly the machine its row names runs it, if that's
#   up, and no other does;
# - an account signed out is gone for good: no row that starts it, no key in the Vault, and nothing runs it.
root = System.get_env("ONE_APP") || raise "ONE_APP: a checkout of the One App, for its model checker and bucket"
app = Path.expand("..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}, {:exqlite, "~> 0.43"}])

defmodule OneCore.Call do
  defstruct [:own, :subject, :actor, :app, :installed]
  def app(_call, "database"), do: Database
  def app(_call, "vault"), do: Vault
  def tool(_call, "notifications", "send", _inputs), do: Explore.step("notifies") && %{}
end

defmodule Database do
  def transaction(_call, schema, fun, _options \\ []), do: Explore.Database.transaction(nil, schema, fun)
  def query(db, sql, values \\ []), do: Explore.Database.query(db, sql, values)
end

# The Vault: each call one step, as the Vault app's own database is asked.
# Its keys are as the edge makes and uses them: `keep/3` makes one for `:random_key`, and `encrypt/5` uses it.
defmodule Vault do
  def keep(_call, item, fields) do
    Explore.step("vault keeps #{item}", {:write, {:vault, item}})
    :ets.insert(:world, {{:vault, item}, Map.new(fields, fn {field, :random_key} -> {field, :crypto.strong_rand_bytes(32)} end)})
  end

  def encrypt(_call, item, field, data, aad) do
    Explore.step("vault encrypts with #{item}", {:read, {:vault, item}})
    key = with [{_, fields}] <- :ets.lookup(:world, {:vault, item}), do: fields[field], else: (_ -> raise "no #{item} in the Vault")
    iv = :crypto.strong_rand_bytes(12)
    {sealed, tag} = :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, data, aad, true)
    iv <> tag <> sealed
  end

  def decrypt(_call, item, field, <<iv::binary-12, tag::binary-16, sealed::binary>>, aad) do
    Explore.step("vault decrypts with #{item}", {:read, {:vault, item}})
    key = with [{_, fields}] <- :ets.lookup(:world, {:vault, item}), do: fields[field], else: (_ -> raise "no #{item} in the Vault")
    with :error <- :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, sealed, aad, tag, false), do: raise("It doesn't open with #{field}.")
  end

  def state(_call, item, _state, _why \\ nil, _action \\ nil), do: Explore.step("vault says #{item}'s state", {:write, {:vault, :state}})
  def remove(_call, item), do: Explore.step("vault removes #{item}", {:write, {:vault, item}}) && :ets.delete(:world, {:vault, item})
end

# A machine's service, asked across the internet by the app (`OneCore.Service.call/5`): one step, which may be lost
# on the way or its answer lost after it ran; a machine that's down doesn't answer.
defmodule OneCore.Service do
  def name(server), do: server
  def servers(_call, _service), do: ["a", "b"]

  def call(_call, WhatsApp.Link, function, arguments, server) do
    move = Explore.step("asks #{server} to #{function}", {:write, {:machine, server}}, true)
    if move == :dropped or not Machine.get(server).up, do: raise("#{server} isn't answering")
    answer = apply(Machine, function, [server | arguments])
    if move == :lost, do: raise("#{server} didn't answer in time"), else: answer
  end
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex),
      do: Code.require_file(file, root)

  for file <- ~w(whatsapp.ex link/rules.ex), do: Code.require_file(file, app)
end)

Logger.configure(level: :error)
account = "61400000001"
call = struct(OneCore.Call, subject: "users/alice", own: struct(OneCore.Artifact, prefix: "users/alice/own/whatsapp/"))
:persistent_term.put(:call, call)

# What each machine's `WhatsApp.Link` holds: whether it's up, the links running there (each with the start, its
# `epoch`, it is, and how many times it has kept its session) and those waiting to start again. A session is the
# start and keep that made it, `"epoch.times"`.
defmodule Machine do
  alias WhatsApp.Link.Rules
  def get(server), do: :ets.lookup_element(:world, {:machine, server}, 2)
  defp put(server, machine), do: :ets.insert(:world, {{:machine, server}, machine})
  defp call, do: :persistent_term.get(:call)
  defp note(key, value), do: :ets.insert(:world, {key, [value | with([{_, was}] <- :ets.lookup(:world, key), do: was, else: (_ -> []))]})
  def notes(key), do: with([{_, was}] <- :ets.lookup(:world, key), do: was, else: (_ -> []))

  def session(epoch, times), do: Base.encode64("#{epoch}.#{times}")
  def row, do: Explore.Database.query(nil, "select server, epoch, state from links", []) |> hd()

  defp version(session) do
    [epoch, times] = session |> Base.decode64!() |> String.split(".") |> Enum.map(&String.to_integer/1)
    {epoch, times}
  end

  # `Link.reconcile/1`.
  def reconcile(server) do
    owned = WhatsApp.here(call(), server)
    machine = get(server)
    {start, stop} = Rules.reconcile(Map.keys(machine.running), owned)
    put(server, %{machine | running: Map.drop(machine.running, stop), restarting: MapSet.filter(machine.restarting, &(&1 in owned))})
    for account <- start, do: claim(server, account)
    :ok
  end

  # `Link.claim/3`: started only where the app says it's this server's, from the session it gives.
  def claim(server, account) do
    # What was kept before it was this start's: it carries on from no older.
    kept = Enum.max(notes(:kept), fn -> {0, 0} end)

    case WhatsApp.claim(call(), account, server) do
      nil ->
        put(server, %{get(server) | restarting: MapSet.delete(get(server).restarting, account)})

      %{session: session, epoch: epoch} ->
        from = version(session)
        if from < kept, do: note(:broken, "#{server} started at #{epoch} from #{inspect(from)}, older than #{inspect(kept)}, which was kept")
        # The start keeps it again as its own: what it says is the same, and it's sealed as this start's.
        note(:sealed, {epoch, 0})
        machine = get(server)
        if machine.up, do: put(server, %{machine | running: Map.put(machine.running, account, %{epoch: epoch, times: 0}), restarting: MapSet.delete(machine.restarting, account)})
    end

    :ok
  rescue
    _ -> put(server, %{get(server) | restarting: MapSet.put(get(server).restarting, account)})
  end

  # `Link.keep/3`: its program sent its session out.
  def keep(server, account) do
    Explore.step("#{server}'s program sends its session", {:write, {:machine, server}})
    machine = get(server)

    with %{epoch: epoch, times: times} <- machine.running[account] do
      put(server, put_in(machine.running[account].times, times + 1))
      moved = row() != %{"server" => server, "epoch" => epoch, "state" => nil}

      cond do
        not WhatsApp.store_session(call(), account, server, epoch, times + 1, session(epoch, times + 1)) ->
          put(server, %{get(server) | running: Map.delete(get(server).running, account)})

        moved ->
          note(:broken, "#{server} kept its session at #{epoch} after its row had moved on")

        # Kept while it's still its row's: a start after it carries on from it. One a later start superseded as it
        # was kept, its copy not stopped first, is a stale owner's loss.
        row() == %{"server" => server, "epoch" => epoch, "state" => nil} ->
          note(:kept, {epoch, times + 1})
          note(:sealed, {epoch, times + 1})

        true ->
          note(:sealed, {epoch, times + 1})
      end
    end

    :ok
  end

  # Its program stopped by itself: it starts again in a moment, as its machine looks.
  def exits(server, account) do
    Explore.step("#{server}'s program stops", {:write, {:machine, server}})
    machine = get(server)
    if machine.running[account], do: put(server, %{machine | running: Map.delete(machine.running, account), restarting: MapSet.put(machine.restarting, account)})
    :ok
  end

  # Another copy connected: it keeps its session, stops, and starts again if it's still this server's.
  def replaced(server, account) do
    Explore.step("another copy connects, and #{server}'s is replaced", {:write, {:machine, server}})

    if get(server).running[account] do
      keep(server, account)
      exits(server, account)
      reconcile(server)
    end
  end

  def down(server), do: put(server, %{get(server) | up: false, running: %{}, restarting: MapSet.new()})
  def up(server), do: put(server, %{get(server) | up: true}) && reconcile(server)

  # What the app asks of `WhatsApp.Link`.
  def start(server, _who, account) do
    if !get(server).running[account], do: claim(server, account)
    "started"
  end

  def stop(server, account) do
    machine = get(server)

    case machine.running[account] do
      %{} ->
        try do
          keep(server, account)
        rescue
          _ -> :not_kept
        end

        put(server, %{get(server) | running: Map.delete(get(server).running, account)})

      nil ->
        put(server, %{machine | restarting: MapSet.delete(machine.restarting, account)})
    end

    "stopped"
  end

  def sign_out(server, account) do
    machine = get(server)

    case machine.running[account] do
      %{} -> put(server, %{machine | running: Map.delete(machine.running, account)})
      nil -> raise "+#{account} isn't linked here"
    end

    "unlinked"
  end
end

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Database.start()
  if :ets.whereis(:world) != :undefined, do: :ets.delete(:world)
  :ets.new(:world, [:named_table, :public])
  for server <- ~w(a b), do: :ets.insert(:world, {{:machine, server}, %{up: true, running: %{}, restarting: MapSet.new()}})

  # a linked the phone, and its link runs there: it kept its session once.
  Explore.once(fn -> 1 = WhatsApp.store_session(call, account, "a", nil, 1, Machine.session(1, 1)) end)
  :ets.insert(:world, {{:machine, "a"}, %{up: true, running: %{account => %{epoch: 1, times: 1}}, restarting: MapSet.new()}})
  :ets.insert(:world, {:kept, [{1, 1}]})
  :ets.insert(:world, {:sealed, [{1, 1}]})
end

rows = fn -> Explore.Database.query(nil, "select * from links", []) end

always = fn run ->
  broken = Machine.notes(:broken)
  sealed = Enum.max(Machine.notes(:sealed), fn -> {0, 0} end)

  blob =
    case Explore.Bucket.get("users/alice/own/whatsapp/sessions/#{account}") do
      nil -> nil
      blob -> blob |> WhatsApp.Link.Rules.kept() |> then(&{elem(&1, 0), elem(&1, 1)})
    end

  [row] = rows.()
  signed_out = Enum.any?(run.results, &match?({:sign_out, {:ok, _}}, &1))

  # A machine and an `epoch` are one start of it: a copy at the row's `epoch` runs only where the row says, while it's live.
  astray =
    for server <- ~w(a b), %{epoch: epoch} <- [Machine.get(server).running[account]], epoch == row["epoch"], server != row["server"] or row["state"] != nil,
        do: "#{server} runs it at #{epoch}, and its row says #{row["server"]} (#{row["state"] || "live"}) at #{row["epoch"]}"

  # Each machine that's up looks which links are its, as it does every minute.
  for server <- ~w(a b), Machine.get(server).up, do: Machine.reconcile(server)
  runs = for server <- ~w(a b), Machine.get(server).running[account], do: server
  owner = if row["state"] == nil and Machine.get(row["server"]).up, do: [row["server"]], else: []

  cond do
    broken != [] -> hd(broken)
    astray != [] -> hd(astray)
    blob && row["state"] == nil && blob < sealed -> "the session kept is #{inspect(blob)}, older than #{inspect(sealed)}, which was kept"
    runs != owner -> "#{inspect(runs)} run it, and its row says #{row["server"]} (#{row["state"] || "live"}, epoch #{row["epoch"]})"
    signed_out and row["state"] != "signed_out" -> "signed out, and its row is #{row["state"] || "live"}"
    signed_out and :ets.lookup(:world, {:vault, "WhatsApp +#{account}"}) != [] -> "signed out, and its key is still in the Vault"
    true -> nil
  end
end

move = fn to -> fn _world -> WhatsApp.call("move", %{"to" => to}, call) end end
sign_out = fn _world -> WhatsApp.call("sign_out", %{}, call) end
keeps = fn server -> fn _world -> Machine.keep(server, account) end end
restarts = fn server -> fn _world -> Machine.exits(server, account) && Machine.reconcile(server) end end
replaced = fn server -> fn _world -> Machine.replaced(server, account) end end
down_and_back = fn server -> fn _world -> Explore.step("#{server} goes down", {:write, {:machine, server}}) && Machine.down(server) && Explore.step("#{server} is back", {:write, {:machine, server}}) && Machine.up(server) end end

Explore.main([
  %{
    name: "a link moves from a to b as a keeps its session and its program stops and starts again",
    world: world,
    requests: %{move: move.("b"), keeps: keeps.("a"), restarts: restarts.("a")},
    crashes: 1,
    loses: 1,
    preemptions: 2,
    always: always
  },
  %{
    name: "a link moves from a to b as a goes down and comes back, and keeps its session",
    world: world,
    requests: %{move: move.("b"), down: down_and_back.("a"), keeps: keeps.("a")},
    crashes: 1,
    loses: 1,
    preemptions: 2,
    always: always
  },
  %{
    name: "a link moves from a to b and back as a keeps its session",
    world: world,
    requests: %{move: fn world -> move.("b").(world) && move.("a").(world) end, keeps: keeps.("a")},
    crashes: 1,
    loses: 1,
    preemptions: 3,
    always: always
  },
  %{
    name: "a link is signed out as a keeps its session and its program stops and starts again",
    world: world,
    requests: %{sign_out: sign_out, keeps: keeps.("a"), restarts: restarts.("a")},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a link moves from a to b as another copy connects and a's is replaced",
    world: world,
    requests: %{move: move.("b"), replaced: replaced.("a")},
    crashes: 1,
    loses: 1,
    always: always
  }
])
