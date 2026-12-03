defmodule WhatsApp.Link do
  @moduledoc """
  Holds WhatsApp links on its machine: each is a link of the program `server/bridge/`, which runs in the app's
  container (`OneCore.Container`), linked to one account as WhatsApp Desktop is linked, and run for whoever linked it:
  a request to the program that stays open for as long as the link runs, and answers with what it hears. The
  container is started as a link starts, and again every minute while one runs here, so it stops only once none does.
  The program keeps the link's session in memory only;
  what it sends out is handed to the app, which keeps it encrypted (`WhatsApp.store_session/6`), and a link started
  again, here or on another machine, carries on from it. What the program hears, messages and chats, goes to the app's
  database as it comes (`WhatsApp.handle_event/3`), so reading needs no machine but a server.

  Which machine holds each link is the app's. As this starts, every minute, and a few seconds after a link here
  stopped by itself, it asks the app which links are this server's (`WhatsApp.here/2`) and makes what runs here
  match (`WhatsApp.Link.Rules.reconcile/2`): each starts only once the app says it's still this server's, at a new
  `epoch` (`WhatsApp.claim/3`), and one that isn't stops. `start/3` and `stop/2` move one. What a link keeps says its
  `epoch`, and one the app no longer keeps it for stops.

  Linking a phone is in one state at a time, which changes only as `WhatsApp.Link.Rules.pairing/2` says: `starting`
  (its program asking WhatsApp for codes), `pairing` (a QR code, and a code to type, shown), then `linked`, once its
  session is kept, `ran_out` (WhatsApp stopped giving codes before the phone scanned one) or `failed`, with why. It's
  kept once it's over, for the screen to say so, until whoever linked starts again. A linked account's link is
  `connecting`, `connected` or `disconnected`, as its program says, and `restarting` when its program stopped by
  itself or another copy of it connected: that link alone starts again, from its session, a few seconds later, and
  every other link here carries on.
  """
  use GenServer
  @behaviour OneCore.Service
  require Logger
  alias WhatsApp.Link.Rules

  # How often this looks which links are this server's. Starting them needs the Vault, whose servers may not be up
  # yet when this one starts, so this is also how soon one that couldn't start is tried again.
  @again 60_000
  # A link whose program stopped by itself, which is whatsmeow's or WhatsApp's doing, starts again this long after.
  @restart 5_000

  @impl OneCore.Service
  def called, do: "WhatsApp's link"

  @impl OneCore.Service
  def needs do
    "Podman, to run the app's container with the program that links WhatsApp, and the internet, to reach WhatsApp " <>
      "(web.whatsapp.com, *.whatsapp.net)."
  end

  @doc "Starts linking a phone for `who`: the QR code to scan, and given `phone`, the code to type instead."
  def sign_in(service, who, phone), do: unwrap(GenServer.call(service, {:sign_in, who, phone}, 30_000))

  @doc """
  Where linking a phone here for `who` is: its `state`, the QR code and phone code while it's `pairing`, the
  `account` once it's `linked`, and `why` it `failed`. `none` when nothing was started for them since this service
  started.
  """
  def pairing(service, who), do: GenServer.call(service, {:pairing, who})

  @doc "Each link here: its `account` and its `state`, `connecting`, `connected`, `disconnected` or `restarting`."
  def links(service), do: GenServer.call(service, :links)

  @doc "Sends `text` to `to`, a JID, a phone number or a contact's exact name, as `account`."
  def send(service, account, to, text),
    do: unwrap(GenServer.call(service, {:ask, account, %{do: "send", to: to, text: text}}, 30_000))

  @doc "Starts the link of `account` here, for `who`, from the session the app keeps, if it's this server's."
  def start(service, who, account), do: unwrap(GenServer.call(service, {:start, who, account}, 60_000))

  @doc """
  Stops the link of `account` here, once its session is kept, so another machine can carry it on. One that comes late,
  after it moved back here, stops it till this next looks which links are its.
  """
  def stop(service, account), do: unwrap(GenServer.call(service, {:stop, account}, 60_000))

  @doc "Unlinks `account` from its phone, and stops it here."
  def sign_out(service, account), do: unwrap(GenServer.call(service, {:sign_out, account}, 30_000))

  defp unwrap({:ok, unwrap}), do: unwrap
  defp unwrap({:error, why}), do: raise(why)

  @impl GenServer
  def init(_) do
    # Linking a phone under way in the service this one replaces is over: a screen showing it asks again.
    {:ok, %{ports: %{}, accounts: %{}, pairing: nil, restarting: %{}, request_id: 0, look: nil}, {:continue, :look}}
  end

  # A newer version takes over what this one holds (`OneCore.Apps.Process`). One that ran its links as programs of its
  # own, not in the container, starts again instead, as stopping does: its links start again here, from what's kept,
  # as it first looks.
  @impl GenServer
  def code_change(_old, state, _extra) do
    if Map.has_key?(state, :program),
      do: {:error, "started by a version that ran its links as programs of its own"},
      else: {:ok, state}
  end

  @impl GenServer
  def handle_continue(:look, state) do
    for who <- OneCore.Service.acts_for(), do: tell(who)
    send(self(), :look)
    {:noreply, state}
  end

  # Each minute, the container is started again while a link runs here, so it isn't stopped as idle.
  @impl GenServer
  def handle_info(:look, state) do
    service = self()
    if state.ports != %{}, do: Task.start(fn -> container!(service) end)
    {:noreply, reconcile(%{state | look: Process.send_after(self(), :look, @again)})}
  end

  def handle_info(:reconcile, state), do: {:noreply, reconcile(state)}

  # The program's first line names the link, which commands then go to: those asked before it came go now.
  def handle_info({port, {:line, %{"event" => "link", "id" => id}}}, state) when is_map_key(state.ports, port) do
    {pending, state} = get_and_update_in(state.ports[port], &{&1.pending, %{&1 | id: id, pending: []}})
    for command <- Enum.reverse(pending), do: post(Map.put(state.ports[port], :port, port), command)
    {:noreply, state}
  end

  def handle_info({port, {:line, line}}, state) when is_map_key(state.ports, port),
    do: {:noreply, handle_event(state, port, line)}

  # A link whose request ended by itself (its program or container stopped): linking a phone has failed, or a linked
  # account starts again in a moment, on its own. Every other link carries on.
  def handle_info({port, {:ended, why}}, state) when is_map_key(state.ports, port) do
    link = state.ports[port]
    why = "Its program stopped: #{why}"
    pairing = pairing?(state, port)
    state = close(state, port, :ended)

    cond do
      pairing ->
        {:noreply, pair(state, "fail", %{why: "WhatsApp's link stopped before the phone linked.\n\n#{why}"})}

      link.epoch ->
        Logger.warning("WhatsApp: +#{link.account}'s link stopped (#{why}) It starts again in #{div(@restart, 1000)} s.")
        {:noreply, restart(state, link, why)}

      true ->
        {:noreply, state}
    end
  end

  def handle_info(_message, state), do: {:noreply, state}

  @impl GenServer
  def handle_call({:sign_in, who, phone}, from, state) do
    state = if state.pairing && state.pairing.port, do: close(state, state.pairing.port), else: state
    try do
      state = open(state, who, nil, nil, "")
      {:noreply, ask(state, state.pairing.port, %{do: "pair", phone: phone || ""}, from)}
    rescue
      error -> {:reply, {:error, "WhatsApp's link didn't start: #{Exception.message(error)}"}, state}
    end
  end

  def handle_call({:pairing, who}, _from, %{pairing: %{who: who} = pairing} = state),
    do: {:reply, Map.take(pairing, [:state, :qr, :code, :text, :account, :why]), state}

  def handle_call({:pairing, _who}, _from, state), do: {:reply, %{state: "none"}, state}

  def handle_call(:links, _from, state) do
    running = for {account, port} <- state.accounts, do: %{account: account, state: state.ports[port].state}
    {:reply, running ++ for({account, _} <- state.restarting, do: %{account: account, state: "restarting"}), state}
  end

  def handle_call({:ask, account, command}, from, state) do
    case state.accounts[account] do
      nil -> {:reply, {:error, "+#{account} isn't linked on #{OneCore.Service.name(OneCore.Service.server())}"}, state}
      port -> {:noreply, ask(state, port, command, from)}
    end
  end

  def handle_call({:start, who, account}, _from, state) do
    state = if Map.has_key?(state.accounts, account), do: state, else: claim(state, who, account)
    {:reply, {:ok, if(Map.has_key?(state.accounts, account), do: "started", else: "not this server's")}, state}
  end

  # Its session as it is now is kept before it stops: the program is asked for it, and the answer handled as a
  # `session` event is, then the program is closed. One waiting to start again won't.
  def handle_call({:stop, account}, from, state) do
    case state.accounts[account] do
      nil -> {:reply, {:ok, "stopped"}, %{state | restarting: Map.delete(state.restarting, account)}}
      port -> {:noreply, ask(state, port, %{do: "session"}, {:closing, from, :keep})}
    end
  end

  def handle_call({:sign_out, account}, from, state) do
    case state.accounts[account] do
      nil -> {:reply, {:error, "+#{account} isn't linked here"}, state}
      port -> {:noreply, ask(state, port, %{do: "logout"}, {:closing, from, :forget})}
    end
  end

  # Makes the links that run here, or wait to, those the app says are this server's.
  defp reconcile(state) do
    Enum.reduce(OneCore.Service.acts_for(), state, fn who, state ->
      try do
        owned = OneCore.Service.app(self(), who, :here, [OneCore.Service.server()])
        running = for {account, port} <- state.accounts, state.ports[port].who == who, do: account
        {start, stop} = Rules.reconcile(running, owned)
        gone = for {account, %{who: ^who}} <- state.restarting, account not in owned, do: account

        Enum.reduce(stop, %{state | restarting: Map.drop(state.restarting, gone)}, fn account, state ->
          Logger.warning("WhatsApp: +#{account}'s link stops here, as it isn't this server's now")
          tell(who)
          close(state, state.accounts[account])
        end)
        |> then(&Enum.reduce(start, &1, fn account, state -> claim(state, who, account) end))
      rescue
        error ->
          Logger.warning("WhatsApp: which links of #{who} are here wasn't known: #{Exception.message(error)}")
          state
      end
    end)
  end

  # Starts `account`'s link here if the app says it's this server's, at the `epoch` it gives.
  defp claim(state, who, account) do
    restarting = Map.delete(state.restarting, account)

    case OneCore.Service.app(self(), who, :claim, [account, OneCore.Service.server()]) do
      nil -> %{state | restarting: restarting}
      %{"epoch" => epoch, "session" => session} -> open(%{state | restarting: restarting}, who, account, epoch, session)
    end
  rescue
    error ->
      Logger.warning("WhatsApp: +#{account}'s link didn't start here: #{Exception.message(error)}")
      put_in(state.restarting[account], %{who: who, why: Exception.message(error)})
  end

  # It starts again in a moment, if it's still this server's.
  defp restart(state, link, why) do
    Process.send_after(self(), :reconcile, @restart)
    tell(link.who)
    put_in(state.restarting[link.account], %{who: link.who, why: why})
  end

  # Starts a link in the program, with the session to carry on from: a new link's is empty, and linking a phone
  # starts. The request that runs it is a process of its own, linked to this one, so it ends with it, and the link with
  # it; it tells this what the program says, a line at a time, and once it ends.
  defp open(state, who, account, epoch, session) do
    service = self()
    url = container!(service)
    port = make_ref()

    pid =
      spawn_link(fn ->
        why =
          try do
            lines = fn {:data, data}, {request, response} ->
              {complete, rest} = lines(Req.Response.get_private(response, :rest, "") <> data)
              for line <- complete, do: send(service, {port, {:line, JSON.decode!(line)}})
              {:cont, {request, Req.Response.put_private(response, :rest, rest)}}
            end

            case Req.post(url <> "/links", json: %{session: session || ""}, into: lines, receive_timeout: :infinity, retry: false) do
              {:ok, %{status: 200}} -> "its request ended"
              {:ok, %{status: status}} -> "it answered #{status}"
              {:error, error} -> Exception.message(error)
            end
          rescue
            error -> Exception.message(error)
          end

        send(service, {port, {:ended, why}})
      end)

    link = %{who: who, account: account, epoch: epoch, times: 0, id: nil, pending: [], url: url, pid: pid, waiting: %{}, state: "connecting"}
    state = put_in(state.ports[port], link)

    if account do
      tell(who)
      put_in(state.accounts[account], port)
    else
      tell(who)
      %{state | pairing: %{who: who, port: port, state: "starting", qr: nil, code: nil, text: nil, account: nil, why: nil}}
    end
  end

  # Stops a link, ending its request, unless it has ended by itself (`:ended`). Linking a phone that's still under way
  # keeps its state, as what stopped it says what that is.
  defp close(state, port, how \\ :close) do
    if how == :close, do: stop(state.ports[port].pid)
    {link, ports} = Map.pop(state.ports, port)
    for {_id, from} <- link.waiting, do: reply(from, {:error, "The link stopped"})
    pairing = if state.pairing && state.pairing.port == port, do: %{state.pairing | port: nil}, else: state.pairing
    %{state | ports: ports, accounts: Map.reject(state.accounts, fn {_, p} -> p == port end), pairing: pairing}
  end

  # Takes linking a phone one step (`event`, by `Rules.pairing/2`), with `changes`, and tells its person's apps. Once
  # it's over, its program stops, unless it linked.
  defp pair(state, event, changes) do
    pairing = state.pairing

    if to = Rules.pairing(pairing.state, event) do
      state = %{state | pairing: Map.merge(pairing, changes) |> Map.put(:state, to)}
      tell(pairing.who)
      if to in ~w(ran_out failed) and pairing.port, do: close(state, pairing.port), else: state
    else
      state
    end
  end

  # Tells `who`'s apps that something changed here, as a call to the app does once it's done.
  defp tell(who) do
    service = self()
    Task.start(fn -> OneCore.Service.app(service, who, :changed) end)
  end

  # Asks the link `command`, whose answer comes back as a line with its `id`, as what the program hears does.
  defp ask(state, port, command, from) do
    id = state.request_id + 1
    command = Map.put(command, :id, id)
    link = state.ports[port]
    if link.id, do: post(Map.put(link, :port, port), command)
    state = if link.id, do: state, else: update_in(state.ports[port].pending, &[command | &1])
    state = put_in(state.ports[port].waiting[id], from)
    %{state | request_id: id}
  end

  defp post(%{port: port} = link, %{id: id} = command) do
    service = self()

    Task.start(fn ->
      answer =
        case Req.post("#{link.url}/links/#{link.id}", json: Map.delete(command, :id), retry: false, receive_timeout: 60_000) do
          {:ok, %{status: 200, body: answer}} -> answer
          {:ok, %{body: why}} -> %{"error" => String.trim(to_string(why))}
          {:error, error} -> %{"error" => Exception.message(error)}
        end

      send(service, {port, {:line, Map.put(answer, "id", id)}})
    end)
  end

  # Lines whole, and what's left of the last.
  defp lines(text) do
    [rest | complete] = Enum.reverse(String.split(text, "\n"))
    {Enum.reverse(complete), rest}
  end

  # Ends a link's request, and so the link, as the program's input closing ended it.
  defp stop(pid) do
    Process.unlink(pid)
    Process.exit(pid, :kill)
  end

  defp container!(service), do: OneCore.Container.start(service, "server/bridge")

  defp reply({:closing, nil, _then}, _response), do: :ok
  defp reply({:closing, from, _then}, response), do: GenServer.reply(from, response)
  defp reply(from, response), do: GenServer.reply(from, response)

  # What the program says: an answer to what it was asked, or something it heard.
  defp handle_event(state, port, %{"id" => id} = response) do
    {from, state} = pop_in(state.ports[port].waiting[id])
    result = if Map.has_key?(response, "error"), do: {:error, response["error"]}, else: {:ok, response["ok"]}

    case from do
      {:closing, _from, then} ->
        link = state.ports[port]
        state = if then in [:keep, :restart] and match?({:ok, _}, result), do: keep(state, port, elem(result, 1)), else: state
        reply(from, result)
        state = if Map.has_key?(state.ports, port), do: close(state, port), else: state
        if then == :restart, do: restart(state, link, "Another copy of it connected"), else: state

      from ->
        reply(from, result)

        case {pairing?(state, port), result} do
          {true, {:ok, codes}} -> shows(state, codes)
          {true, {:error, why}} -> pair(state, "fail", %{why: why})
          _ -> state
        end
    end
  end

  defp handle_event(state, port, %{"event" => "qr"} = qr),
    do: if(pairing?(state, port), do: shows(state, qr), else: state)

  # WhatsApp stopped giving codes: they ran out, or it said why it wouldn't.
  defp handle_event(state, port, %{"event" => "unpaired"} = unpaired) do
    cond do
      not pairing?(state, port) -> state
      unpaired["ran_out"] -> pair(state, "ran_out", %{qr: nil, code: nil})
      true -> pair(state, "fail", %{qr: nil, code: nil, why: unpaired["why"]})
    end
  end

  # The phone linked it: it's linked once its session, which comes next, is kept.
  defp handle_event(state, port, %{"event" => "paired", "account" => account}) do
    Logger.info("WhatsApp: linked +#{account} here")
    put_in(state.ports[port].account, account)
  end

  defp handle_event(state, port, %{"event" => "session", "data" => data}), do: keep(state, port, data)

  defp handle_event(state, port, %{"event" => event}) when event in ["connected", "disconnected"] do
    link = state.ports[port]
    if link.account, do: tell(link.who)
    put_in(state.ports[port].state, event)
  end

  defp handle_event(state, port, %{"event" => event} = heard) do
    link = state.ports[port]

    case Rules.heard(event) do
      _ when link.account == nil ->
        state

      # The phone, or WhatsApp, unlinked it: it stops here, and the app keeps that, for the person to see.
      :ended ->
        Logger.warning("WhatsApp: +#{link.account} was unlinked")
        if link.epoch, do: OneCore.Service.app(self(), link.who, :ended, [link.account, OneCore.Service.server(), link.epoch])
        close(state, port)

      # Another copy of it connected: it keeps its session and stops, and starts again here if it's still this one's.
      :restart ->
        Logger.warning("WhatsApp: another copy of +#{link.account}'s link connected; it starts again here if it's still this server's")
        ask(state, port, %{do: "session"}, {:closing, nil, :restart})

      :heard ->
        OneCore.Service.app(self(), link.who, :handle_event, [link.account, heard])
        state
    end
  end

  defp pairing?(state, port), do: state.pairing != nil and state.pairing.port == port

  # New codes to show: the QR code, drawn as a picture and as text, and the code to type, which comes only once.
  defp shows(state, codes) do
    pairing = state.pairing
    pair(state, "codes", %{qr: codes["png"] || pairing.qr, text: codes["text"] || pairing.text, code: codes["code"] || pairing.code})
  end

  # Keeps the session its program sent out, at its `epoch`. A link just linked gets its `epoch` here, and linking the
  # phone is over; one the app no longer keeps it for, as it isn't this server's now, stops.
  defp keep(state, port, data) do
    link = state.ports[port]
    server = OneCore.Service.server()

    cond do
      link.account == nil ->
        state

      link.epoch == nil ->
        try do
          epoch = OneCore.Service.app(self(), link.who, :store_session, [link.account, server, nil, 1, data])
          state = put_in(state.ports[port], %{link | epoch: epoch, times: 1})
          state = put_in(state.accounts[link.account], port)
          pair(state, "paired", %{account: link.account, port: nil, qr: nil, code: nil})
        rescue
          error ->
            why = "+#{link.account} linked on the phone, but wasn't kept here: #{Exception.message(error)}"
            Logger.warning("WhatsApp: #{why}")
            pair(state, "fail", %{why: why <> ". Remove it from the phone's Linked devices, and link it again."})
        end

      true ->
        times = link.times + 1
        state = put_in(state.ports[port].times, times)

        try do
          if OneCore.Service.app(self(), link.who, :store_session, [link.account, server, link.epoch, times, data]) do
            state
          else
            Logger.warning("WhatsApp: +#{link.account}'s link stops here, as it isn't this server's now")
            tell(link.who)
            close(state, port)
          end
        rescue
          error ->
            Logger.warning("WhatsApp: +#{link.account}'s session wasn't kept: #{Exception.message(error)}")
            state
        end
    end
  end
end
