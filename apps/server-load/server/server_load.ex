defmodule ServerLoad do
  @moduledoc """
  How busy a person's computers and the network's servers are, each as it says itself (the device's own tool
  `load_now`, which the One App on a computer and `one` on a server answer), and whether a device is on its charger, as
  it says with `power`; said in words, and shown as the app Device Activity and its widget.

  A reading is kept in memory as it comes, as often as someone asks, and in the database only every `@persist`, so a
  device that's off is listed with when it last answered, and a server that starts again knows each device's last:
  a write each time kept a transaction in the bucket for each, about 8,000 a day (4 Dec).
  """
  @behaviour OneCore.App
  alias OneCore.Devices

  @space %{
    type: ["object", "null"],
    properties: %{used: %{type: "integer", description: "In bytes"}, total: %{type: "integer", description: "In bytes"}},
    required: ["used", "total"]
  }
  # Each device's power as it last said, and since when it has been so; and each metered device's last reading.
  @schema [
    "create table power (device text primary key, name text, charging integer not null, since integer not null)",
    "create table readings (server text primary key, at integer not null, reading text not null)",
    # Each device's last reading, by its device key, with its name, so one that's off is still listed.
    "drop table readings",
    "create table readings (device text primary key, name text, at integer not null, reading text not null)"
  ]

  @busy %{type: "array", items: %{type: "integer"}, description: "Percent busy every 5 seconds over the last two minutes, oldest first"}

  @impl true
  def icon, do: "client/icon.svg"

  @impl true
  def requires, do: %{"core" => ">= 0.38.5", "database" => "to keep each device's last reading and whether it's on its charger"}

  @impl true
  def entrypoints, do: [%{page: "client/index.html", runtime_version: 5}]

  @impl true
  def widgets, do: [%{tool: "widget", sizes: ["4x4", "4x2", "2x2"]}]

  @impl true
  def tools do
    [
      %{
        name: "now",
        read_only: true,
        max_age: 5,
        ui: "client/index.html",
        runtime_version: 5,
        description:
          "Every device of yours that's measured, on or not, and how busy each is now: its memory, CPU, GPU and disk space, and the containers it hosts; and whether each device that says so, as a phone does, is on its charger, and since when. Answers at once with each device's last reading and refreshes stale meters in the background. Use it to pick a device or server with room for a desktop, a model or a build, or to know whether someone's phone is charging.",
        inputs: %{
          type: "object",
          properties: %{
            device: %{type: "string", description: "only the device with this name or device key; default every device"}
          }
        },
        outputs: %{
          type: "object",
          properties: %{
            devices: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  device: %{type: "string", description: "Its device key"},
                  name: %{type: ["string", "null"]},
                  at: %{type: "integer", description: "When this reading was taken, in milliseconds since 1970"},
                  problem: %{type: "string", description: "Why it isn't measured now: it's off, or it couldn't say"},
                  seen: %{type: "integer", description: "When one that's off was last seen, in milliseconds since 1970"},
                  os: %{type: "string", description: "linux, macos or windows"},
                  processors: %{type: "integer"},
                  load: %{type: "array", items: %{type: "number"}, description: "Load average over 1, 5 and 15 minutes"},
                  container: %{type: "string", description: "If it is a container, its name on its host, which doesn't list it again"},
                  since: %{type: "integer", description: "When it started, in seconds since 1970"},
                  memory: @space,
                  disk: @space,
                  cpu: @busy,
                  gpu: %{@busy | description: "The same of its GPU, if it has one"},
                  containers: %{
                    type: "array",
                    items: %{
                      type: "object",
                      properties: %{
                        name: %{type: "string"},
                        kind: %{type: "string"},
                        memory: Map.put(@space, :description, "A total of 0 has no limit of its own")
                      },
                      required: ["name", "kind", "memory"]
                    }
                  }
                },
                required: ["device", "name"]
              }
            },
            power: %{
              type: "array",
              items: %{
                type: "object",
                properties: %{
                  device: %{type: "string", description: "Its device key"},
                  name: %{type: ["string", "null"]},
                  charging: %{type: "boolean", description: "Whether it's on its charger"},
                  since: %{type: "integer", description: "Since when, in milliseconds since 1970"}
                },
                required: ["device", "name", "charging", "since"]
              }
            }
          },
          required: ["devices", "power"]
        }
      },
      %{
        name: "power",
        changes: ["now"],
        description:
          "Says whether the device calling is on its charger, as the One App on an iPhone does when a Shortcuts automation runs its On Charger as it's plugged in or unplugged.",
        inputs: %{
          type: "object",
          properties: %{
            charging: %{type: "boolean", description: "Whether it's on its charger"},
            name: %{type: "string", description: "What the device is called"}
          },
          required: ["charging"]
        },
        outputs: %{type: "object", properties: %{since: %{type: "integer", description: "Since when it has been so, in milliseconds since 1970"}}, required: ["since"]}
      },
      %{
        name: "widget",
        read_only: true,
        max_age: 60,
        description: "Device Activity's widget, as a layout: how busy each device is, at a glance",
        inputs: %{type: "object", properties: %{size: %{type: "string", enum: ["2x2", "4x2", "4x4"]}}},
        outputs: %{type: "object", properties: %{part: %{type: "string"}}, required: ["part"]}
      }
    ]
  end

  @impl true
  def call("widget", inputs, call), do: ServerLoad.Widget.layout(devices(call), inputs["size"] || "4x4")

  def call("now", inputs, call) do
    %{devices: devices(call, inputs["device"]), power: power(call)}
  end

  def call("power", inputs, call) do
    device = (OneCore.Call.client(call) || %{})["device"] || raise "Only a device says whether it's on its charger."
    database = OneCore.Call.app(call, "database")

    database.transaction(call, @schema, fn db ->
      # Since when is kept while it says the same again.
      [%{"since" => since}] =
        database.query(
          db,
          """
          insert into power (device, name, charging, since) values (?, ?, ?, ?)
          on conflict (device) do update set name = excluded.name, charging = excluded.charging,
            since = case when power.charging = excluded.charging then power.since else excluded.since end
          returning since
          """,
          [device, inputs["name"], if(inputs["charging"], do: 1, else: 0), System.system_time(:millisecond)]
        )

      %{since: since}
    end)
  end

  defp power(call) do
    database = OneCore.Call.app(call, "database")

    database.transaction(call, @schema, fn db ->
      for row <- database.query(db, "select device, name, charging, since from power order by name", []),
          do: %{row | "charging" => row["charging"] == 1}
    end)
  end

  # Every device of the caller's, or the one named `only` (by name or key): what it says now, and for one that's off,
  # when it last said, as Task Manager and Activity Monitor show the device they run on and a person doesn't wonder
  # where one went.
  defp devices(call, only \\ nil) do
    matches? = fn key, name -> only in [nil, key] or String.downcase(name || "") == String.downcase(only) end
    on = for device <- Devices.mine(call, "load"), matches?.(device.key, device.name), do: device
    stored = read_readings(call)
    keys = MapSet.new(on, & &1.key)

    off =
      for {key, {name, at, _measured}} <- stored, key not in keys, matches?.(key, name),
          do: %{"device" => key, "name" => name, "problem" => "It's off.", "seen" => at}

    Enum.sort_by(without_devices(cached_or_refresh(call, on, stored) ++ off), &String.downcase(&1["name"] || ""))
  end

  # A container that is a device itself is listed as that device, with its own readings, and not again under its host.
  # One that's on says it's a container; one that's off, as a server is while it restarts on an update, says nothing,
  # so it's known by its name, which is its host name, as the container's is.
  defp without_devices(devices) do
    own = for device <- devices, into: MapSet.new(), do: device["container"] || device["name"]

    for device <- devices do
      Map.update(device, "containers", [], fn containers -> Enum.reject(containers, &(&1["name"] in own)) end)
    end
  end

  # A reading younger than this (ms) isn't refreshed again: the page asks every 5 s, so each poll refreshes once,
  # while bursts from `changed` notices don't stampede meters.
  @fresh 4_000
  # Safety expiry (ms) for an in-flight refresh mark, in case a task is killed before its `after` runs.
  @lock_ttl 10_000
  # How long (ms) between a device's readings written to the database; the rest are kept in memory only.
  @persist :timer.minutes(10)

  # Answers at once with each device's last kept reading, and refreshes stale or missing meters in the background so
  # each device updates as its own meter answers without waiting on the slowest one.
  defp cached_or_refresh(call, devices, stored) do
    now_ms = System.os_time(:millisecond)

    stale =
      Enum.filter(devices, fn device ->
        case Map.get(stored, device.key) do
          {_name, at, _measured} -> now_ms - at >= @fresh
          nil -> true
        end
      end)

    if stale != [], do: refresh_async(call, stale, stored)

    for device <- devices do
      base = %{"device" => device.key, "name" => device.name}

      case Map.get(stored, device.key) do
        {_name, at, measured} -> Map.merge(measured, Map.put(base, "at", at))
        nil -> Map.put(base, "problem", "Measuring…")
      end
    end
  end

  defp read_readings(call) do
    database = OneCore.Call.app(call, "database")

    kept =
      database.transaction(call, @schema, fn db ->
        for %{"device" => device, "name" => name, "at" => at, "reading" => json} <-
              database.query(db, "select device, name, at, reading from readings", []),
            into: %{} do
          {device, {name, at, JSON.decode!(json)}}
        end
      end)

    # What's in memory is newer than what the database has.
    live = for {{:reading, device}, name, at, measured, _written} <- :ets.tab2list(ensure_table()), into: %{}, do: {device, {name, at, measured}}
    Map.merge(kept, live)
  end

  defp refresh_async(call, devices, stored) do
    # The call its person signed, which a device reads its meter for, is this process's (`Call.client/1`), so it's
    # taken here, before the reading moves to a task of its own.
    signed = (OneCore.Call.client(call) || %{})["signed"]

    for device <- devices do
      key = {call.subject, device.key}

      if claim(key) do
        had_prior = Map.has_key?(stored, device.key)

        Task.start(fn ->
          try do
            measure_one(call, device, had_prior, signed)
          after
            release(key)
          end
        end)
      end
    end
  end

  defp measure_one(call, device, had_prior, signed) do
    answer = Devices.ask(device.key, "load", "now", %{by: call.actor}, signed)
    at = System.os_time(:millisecond)
    database = OneCore.Call.app(call, "database")

    case answer do
      {:ok, measured} ->
        table = ensure_table()
        key = {:reading, device.key}
        written = with [{_, _, _, _, written}] <- :ets.lookup(table, key), do: written, else: (_ -> 0)

        written =
          if at - written >= @persist do
            database.transaction(call, @schema, fn db ->
              database.query(
                db,
                """
                insert into readings (device, name, at, reading) values (?, ?, ?, ?)
                on conflict (device) do update set name = excluded.name, at = excluded.at, reading = excluded.reading
                """,
                [device.key, device.name, at, JSON.encode!(measured)]
              )
            end)

            at
          else
            written
          end

        :ets.insert(table, {key, device.name, at, measured, written})
        OneCore.Call.changed(call)

      {:error, why} ->
        # Keep a prior good reading (with its age) if the device fails transiently; record the problem only if none exists yet.
        if not had_prior do
          json = JSON.encode!(%{"problem" => why})

          database.transaction(call, @schema, fn db ->
            database.query(
              db,
              "insert into readings (device, name, at, reading) values (?, ?, ?, ?) on conflict (device) do nothing",
              [device.key, device.name, at, json]
            )
          end)

          OneCore.Call.changed(call)
        end
    end
  end

  # In-flight refresh marks and each device's last reading, held in a named ETS table owned by a tiny idle process so it
  # outlives request processes.
  defp claim(key) do
    table = ensure_table()
    now = System.monotonic_time(:millisecond)

    case :ets.lookup(table, key) do
      [{^key, started}] when now - started < @lock_ttl ->
        false

      _ ->
        :ets.insert(table, {key, now})
        true
    end
  end

  defp release(key) do
    if :ets.whereis(:server_load_refreshing) != :undefined, do: :ets.delete(:server_load_refreshing, key)
    :ok
  end

  defp ensure_table do
    case :ets.whereis(:server_load_refreshing) do
      :undefined ->
        parent = self()

        spawn(fn ->
          created =
            try do
              :ets.new(:server_load_refreshing, [:named_table, :public, :set])
              true
            rescue
              ArgumentError -> false
            end

          send(parent, :ready)
          if created, do: receive(do: (:stop -> :ok))
        end)

        receive do
          :ready -> :server_load_refreshing
        after
          1_000 -> :server_load_refreshing
        end

      _ref ->
        :server_load_refreshing
    end
  end
end
