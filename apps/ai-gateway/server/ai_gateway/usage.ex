defmodule AiGateway.Usage do
  @moduledoc """
  The day's Workers AI neurons, kept in AI Gateway's own database, the network's, across every app, and the one
  notification a day to the network's owners once the day's total passes the free allowance (`AiGateway.Neurons`).
  """
  alias OneCore.Call
  alias AiGateway.Neurons
  require Logger

  @schema [
    "create table neurons (day text not null, app text not null, neurons real not null, primary key (day, app))",
    "create table neuron_alerts (day text primary key)"
  ]

  @doc """
  Counts the `neurons` that `app` used today, for the network, and where that takes the day's total past `limit` for the
  first time, tells the network's owners. `call` is the call that used them: its person asks who the owners are, which
  the network, with nobody asking, isn't let to. A count that fails is logged, never raised: the answer it counts is
  the person's.
  """
  def count(%Call{} = call, app, neurons, limit) do
    case add(network(call), app, neurons, limit) do
      nil -> :ok
      alert -> notify(call, Neurons.message(alert, limit))
    end
  rescue
    problem -> Logger.error("AI Gateway couldn't count #{neurons} neurons for #{app}: #{Exception.message(problem)}")
  end

  @doc "Today's neurons by app, and whether the owners were told, as `%{day, total, apps, alerted}`."
  def today(%Call{} = call) do
    network = network(call)
    database = Call.app(network, "database")
    day = day()

    database.transaction(network, @schema, fn db ->
      %{apps: apps, alerted: alerted} = state(database, db, day)
      %{day: day, total: apps |> Map.values() |> Enum.sum(), free: Neurons.free(), apps: apps, alerted: alerted}
    end)
  end

  # Adds the neurons to today's count, and gives the alert if this is the use that passes `limit` first, deciding in
  # the transaction so two uses at once can't both be first.
  defp add(call, app, neurons, limit) do
    database = Call.app(call, "database")
    day = day()

    database.transaction(call, @schema, fn db ->
      {state, alert} = Neurons.step(state(database, db, day), app, neurons, limit)

      database.query(db, "insert or replace into neurons (day, app, neurons) values (?, ?, ?)", [day, app, state.apps[app]])
      if alert, do: database.query(db, "insert into neuron_alerts (day) values (?)", [day])
      alert
    end)
  end

  defp state(database, db, day) do
    apps = for %{"app" => app, "neurons" => neurons} <- database.query(db, "select app, neurons from neurons where day = ?", [day]), into: %{}, do: {app, neurons}
    %{apps: apps, alerted: database.query(db, "select day from neuron_alerts where day = ?", [day]) != []}
  end

  # The UTC day, as Cloudflare's free allowance counts it.
  defp day, do: Date.to_iso8601(Date.utc_today())

  # The call as the network's, as one of its scheduled jobs would make it: the database is the network's, and it may
  # notify anyone in it.
  defp network(call), do: %{call | subject: "network", actor: nil}

  # Tells each of the network's owners.
  defp notify(call, message) do
    %{"users" => owners} = Call.tool(call, "permissions", "users", %{"artifact" => "network", "relation" => "owner"})
    for owner <- owners, do: Call.tool(network(call), "notifications", "send", Map.put(message, "to", owner))
    :ok
  end
end
