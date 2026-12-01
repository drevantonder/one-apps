# One machine holds a Messenger account's browser, in every interleaving:
# `ONE_APP=<a checkout of the One App> elixir apps/messenger/server/checks/owner.exs`.
#
# Two machines, a and b, run Messenger's browser. The real app (`Messenger`: its commands, `sign_out`, `claim`,
# `store_session`) runs over the model checker's SQLite fake for its database and its bucket, with a Vault that's one
# step a call, and each machine's service does as `Messenger.Browser` does, by `Messenger.Browser.Rules`: a command
# runs on the account's browser open there at the `epoch` its row is at, or opens it from what's kept, which makes it
# that machine's (`claim`); a browser left alone closes and hands its session back. The environment may stop a
# request at any step, lose an ask of a machine or of the bucket or its answer, hold one up or send it twice, and take
# a machine down and back (`checks/assumptions.exs`). A session's content says which opening of it kept it.
#
# After each interleaving:
# - a browser at the `epoch` its account's row is at is open only on the machine the row names, and a command runs on a
#   browser opened at the `epoch` the app read; one opened earlier, on a machine that didn't answer, keeps nothing once
#   it closes;
# - the session kept is never older than one the app said it kept, and a browser opens from no older one;
# - an account signed out is gone for good: its row says so, its key is out of the Vault, and nothing is kept again. A
#   read that opened it as it was signed out may leave its browser open till it's left alone, keeping nothing.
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

defmodule Vault do
  def value(_call, item, field) do
    Explore.step("vault reads #{item}", {:read, {:vault, item}})
    with [{_, fields}] <- :ets.lookup(:world, {:vault, item}), do: fields[field], else: (_ -> raise "no #{item} in the Vault")
  end

  def keep(_call, item, fields), do: Explore.step("vault keeps #{item}", {:write, {:vault, item}}) && :ets.insert(:world, {{:vault, item}, fields})
  def state(_call, item, _state, _why \\ nil, _action \\ nil), do: Explore.step("vault says #{item}'s state", {:write, {:vault, :state}})
  def remove(_call, item), do: Explore.step("vault removes #{item}", {:write, {:vault, item}}) && :ets.delete(:world, {:vault, item})
end

defmodule OneCore.Service do
  def name(server), do: server
  def servers(_call, _service), do: ["a", "b"]

  def call(_call, Messenger.Browser, function, arguments, server) do
    move = Explore.step("asks #{server} to #{function}", {:write, {:machine, server}}, true)
    if move == :dropped or not Machine.get(server).up, do: raise("#{server} isn't answering")
    answer = apply(Machine, function, [server | arguments])
    if move == :lost, do: raise("#{server} didn't answer in time"), else: answer
  end
end

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex core/server/lib/one_core/artifact.ex),
      do: Code.require_file(file, root)

  for file <- ~w(messenger.ex rules.ex), do: Code.require_file(file, app)
end)

Logger.configure(level: :error)
account = "Personal"
call = struct(OneCore.Call, subject: "users/alice", own: struct(OneCore.Artifact, prefix: "users/alice/own/messenger/"))
:persistent_term.put(:call, call)

# What each machine's `Messenger.Browser` holds: whether it's up, and each account's browser open there, with the
# `epoch` it was opened at and its session, `"epoch"` of the opening that kept what it opened from, then `+` once used.
defmodule Machine do
  alias Messenger.Browser.Rules
  def get(server), do: :ets.lookup_element(:world, {:machine, server}, 2)
  defp put(server, machine), do: :ets.insert(:world, {{:machine, server}, machine})
  defp call, do: :persistent_term.get(:call)
  defp note(key, value), do: :ets.insert(:world, {key, [value | notes(key)]})
  def notes(key), do: with([{_, was}] <- :ets.lookup(:world, key), do: was, else: (_ -> []))
  def row, do: Explore.Database.query(nil, "select server, epoch, signed_out from accounts", []) |> hd()

  # `Browser.handle_call({:run, ...})`.
  def run(server, _who, account, _command, epoch) do
    kept = Enum.max(notes(:kept), fn -> 0 end)

    open = get(server).open[account]

    if Rules.serves?(open, epoch) do
      # It runs on the browser opened at the `epoch` the app read, which was this machine's.
      if open != epoch, do: note(:broken, "a command for #{epoch} ran on #{server}'s browser opened at #{open}")
    else
      %{epoch: epoch, session: session} = Messenger.claim(call(), account, server)
      # Its program opens nothing from no session (`no_session`).
      if session == nil, do: raise("no session")
      from = String.to_integer(session)
      if from < kept and row()["signed_out"] == 0, do: note(:broken, "#{server} opened it at #{epoch} from #{from}, older than #{kept}, which was kept")
      machine = get(server)
      if machine.up, do: put(server, %{machine | open: Map.put(machine.open, account, epoch)})
    end

    %{"ok" => []}
  end

  # Its browser was left alone, or `close`: it hands its session back as it closes.
  def close(server, account) do
    Explore.step("#{server}'s browser closes", {:write, {:machine, server}})
    machine = get(server)

    with epoch when epoch != nil <- machine.open[account] do
      put(server, %{machine | open: Map.delete(machine.open, account)})
      moved = row() != %{"server" => server, "epoch" => epoch, "signed_out" => 0}

      cond do
        not Messenger.store_session(call(), account, server, epoch, "#{epoch}") -> :not_kept
        moved -> note(:broken, "#{server} kept its session at #{epoch} after its row had moved on")
        # Kept while it's still its row's: an opening after it opens from it.
        row() == %{"server" => server, "epoch" => epoch, "signed_out" => 0} -> note(:kept, epoch)
        true -> :superseded
      end
    end

    "closed"
  end

  def down(server), do: put(server, %{get(server) | up: false, open: %{}})
  def up(server), do: put(server, %{get(server) | up: true})
end

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  Explore.Database.start()
  if :ets.whereis(:world) != :undefined, do: :ets.delete(:world)
  :ets.new(:world, [:named_table, :public])
  for server <- ~w(a b), do: :ets.insert(:world, {{:machine, server}, %{up: true, open: %{}}})

  # Signed in on a, and open there.
  Explore.once(fn ->
    true = Messenger.store_session(call, account, "a", nil, "1")
    Messenger.claim(call, account, "a")
  end)

  :ets.insert(:world, {{:machine, "a"}, %{up: true, open: %{account => 2}}})
  :ets.insert(:world, {:kept, [1]})
end

always = fn run ->
  broken = Machine.notes(:broken)
  kept = Enum.max(Machine.notes(:kept), fn -> 0 end)
  row = Machine.row()
  signed_out = Enum.any?(run.results, &match?({:sign_out, {:ok, _}}, &1))

  blob =
    with blob when blob != nil <- Explore.Bucket.get("users/alice/own/messenger/sessions/#{account}"),
         do: elem(Messenger.Browser.Rules.kept(blob), 0)

  astray =
    for server <- ~w(a b), epoch = Machine.get(server).open[account], epoch == row["epoch"], row["signed_out"] == 0, server != row["server"],
        do: "#{server}'s browser is open at #{epoch}, and its row says #{inspect(row["server"])} at #{row["epoch"]}"

  cond do
    broken != [] -> hd(broken)
    astray != [] -> hd(astray)
    blob && row["signed_out"] == 0 && blob < kept -> "the session kept is #{blob}'s, older than #{kept}'s, which was kept"
    signed_out and row["signed_out"] != 1 -> "signed out, and its row isn't"
    signed_out and :ets.lookup(:world, {:vault, "Messenger #{account}"}) != [] -> "signed out, and its key is still in the Vault"
    true -> nil
  end
end

reads = fn _world -> Messenger.call("chats", %{}, call) end
closes = fn server -> fn _world -> Machine.close(server, account) end end
sign_out = fn _world -> Messenger.call("sign_out", %{"account" => account}, call) end
down_and_back = fn server -> fn _world -> Explore.step("#{server} goes down", {:write, {:machine, server}}) && Machine.down(server) && Explore.step("#{server} is back", {:write, {:machine, server}}) && Machine.up(server) end end

Explore.main([
  %{
    name: "two reads at once, as a's browser closes",
    world: world,
    requests: %{read: reads, again: reads, closes: closes.("a")},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a read as a goes down and comes back, and its browser closes",
    world: world,
    requests: %{read: reads, down: down_and_back.("a"), closes: closes.("a")},
    crashes: 1,
    loses: 1,
    always: always
  },
  %{
    name: "a read b takes over as a's browser closes, then b's closes and b reads again",
    world: world,
    requests: %{read: reads, closes: closes.("a"), b: fn world -> reads.(world) && closes.("b").(world) && reads.(world) end},
    crashes: 1,
    loses: 1,
    preemptions: 2,
    always: always
  },
  %{
    name: "signed out as a read opens it, and a's browser closes",
    world: world,
    requests: %{sign_out: sign_out, read: reads, closes: closes.("a")},
    crashes: 1,
    loses: 1,
    always: always
  }
])
