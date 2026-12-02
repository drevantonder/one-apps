defmodule AgentsMd.Writer do
  @moduledoc """
  Writes AGENTS.md to `~/.agents/AGENTS.md`, symlinks each agent tool's instructions file to it, and writes the
  skills where each agent tool on its device reads them: as it starts, when they're changed, and every minute, so an
  agent tool installed later gets them too. They're the ones of whoever its server is for, or else the first it acts
  for: the first of `OneCore.Service.acts_for()`.

  A file starts with a comment saying where it's kept, and is written or replaced with a symlink only if it's missing
  or what's under that comment is a text AGENTS.md has had, so an edit made on the device is never overwritten;
  `agents-md_set` changes it for every device.

  Its person's Macs with the One App open, which run no server, get the same through Remote Shell (`remote-shell_run`):
  the files as a .tar.gz and a script that writes them as this does here. They're sent when they change, and every ten
  minutes, so what's deleted there comes back.
  """
  use GenServer
  require Logger
  @behaviour OneCore.Service

  @every 60_000
  # How long a Mac's files are left as they were sent before they're sent again, in milliseconds.
  @again 600_000

  # A skill's folder this service keeps has this file in it. It's the name the app as it ran before marked its
  # skills with, so a device that had them is taken over rather than left with two of each; `@built_in` was the
  # mark on that app's own skills, which are taken over too.
  @marker ".synced-one-agents"
  @built_in ".synced-one"

  @impl OneCore.Service
  def called, do: "AGENTS.md's writer on this machine"

  @impl OneCore.Service
  def os, do: ["linux", "darwin"]

  @impl OneCore.Service
  def needs do
    "A Linux or Mac machine its person uses agent tools on (Claude Code, Codex, Amp, OpenCode, Antigravity, fx). It writes their instructions and skills into the home folder of the user this server runs as."
  end

  @doc "Writes them now."
  def write(service), do: GenServer.call(service, :write, 30_000)

  @impl GenServer
  def init(_) do
    send(self(), :write)
    {:ok, %{logged: MapSet.new(), sent: %{}}}
  end

  @impl GenServer
  def handle_call(:write, _from, state), do: {:reply, :ok, sync(state)}

  @impl GenServer
  def handle_info(:write, state) do
    Process.send_after(self(), :write, @every)
    {:noreply, sync(state)}
  end

  defp sync(state) do
    # One started by a version before Macs were written keeps its state through the update, which has no `sent`.
    state = Map.put_new(state, :sent, %{})

    case OneCore.Service.acts_for() do
      [] -> state
      [who | _] ->
        files = OneCore.Service.app(self(), who, :files)
        send_to_macs(who, files, write_all(files, state))
    end
  rescue
    problem -> log_once(state, "couldn't write them: " <> Exception.message(problem))
  end

  defp write_all(%{"text" => text, "skills" => skills, "revisions" => revisions}, state) do
    home = System.user_home!()
    state = instructions(text, revisions, home, state)
    Enum.reduce(skill_roots(home), state, &skills(&1, skills, &2))
  end

  # `~/.agents/AGENTS.md` is the one file on the device; each installed tool's instructions path symlinks to it. A
  # tool that isn't on the device has no folder, and gets nothing.
  defp instructions("", _revisions, _home, state), do: state

  defp instructions(text, revisions, home, state) do
    text = instructions_text(text)

    written = MapSet.new(revisions, &under_comment/1)

    canonical = Path.join(home, ".agents/AGENTS.md")
    File.mkdir_p!(Path.dirname(canonical))
    state = write_if_ours(canonical, text, written, state)

    links = [
      Path.join(System.get_env("CODEX_HOME") || Path.join(home, ".codex"), "AGENTS.md"),
      Path.join(home, ".config/amp/AGENTS.md"),
      Path.join(home, ".config/opencode/AGENTS.md"),
      Path.join(claude_dir(home), "CLAUDE.md"),
      Path.join(home, ".fx/AGENTS.md"),
      Path.join(home, ".gemini/AGENTS.md")
    ]

    for link <- links, File.dir?(Path.dirname(link)), reduce: state do
      state -> symlink(link, canonical, written, state)
    end
  end

  defp instructions_text(text) do
    "<!-- AGENTS.md in the One App keeps this the same on every device: change it with agents-md_set (`one agents-md set`), and add a skill for every agent with agents-md_skill_set. Edited here, it stays on this device and stops updating for every tool linked to it. -->\n\n" <>
      under_comment(text) <> "\n"
  end

  defp write_if_ours(file, text, written, state) do
    case File.read(file) do
      {:ok, ^text} -> state
      {:ok, now} -> if under_comment(now) in written, do: write(file, text, state), else: edited(file, state)
      {:error, _absent} -> write(file, text, state)
    end
  end

  defp symlink(link, target, written, state) do
    case File.read_link(link) do
      {:ok, ^target} ->
        state

      {:ok, _other} ->
        log_once(state, "left #{link} alone: it links somewhere else", :info)

      {:error, :enoent} ->
        File.ln_s!(target, link)
        state

      {:error, :einval} ->
        case File.read(link) do
          {:ok, now} ->
            if under_comment(now) in written do
              replace_with_link(link, target)
              state
            else
              edited(link, state)
            end

          {:error, _other} ->
            log_once(state, "left #{link} alone: couldn't read it")
        end

      {:error, reason} ->
        log_once(state, "left #{link} alone: #{:file.format_error(reason)}")
    end
  end

  defp replace_with_link(link, target) do
    temp = link <> ".linking"
    File.rm(temp)
    File.ln_s!(target, temp)
    File.rename!(temp, link)
  end

  defp write(file, text, state) do
    File.write!(file, text)
    state
  end

  # An edit on the device is its person's to make, as the comment at its top says: not a problem.
  defp edited(file, state), do: log_once(state, "left #{file} alone: it was edited on this device", :info)

  # What a text says under the comment it starts with, if it starts with one, to its last line: the comment is this
  # service's, and has said different things as the app changed.
  defp under_comment(text), do: text |> String.replace(~r/\A<!--.*?-->\s*/s, "", global: false) |> String.trim_trailing()

  defp claude_dir(home), do: System.get_env("CLAUDE_CONFIG_DIR") || Path.join(home, ".claude")

  defp skill_roots(home) do
    for root <- [
          Path.join(claude_dir(home), "skills"),
          Path.join(home, ".agents/skills"),
          Path.join(home, ".gemini/config/skills")
        ],
        File.dir?(Path.dirname(root)),
        do: root
  end

  defp skills(root, skills, state) do
    File.mkdir_p!(root)
    state = Enum.reduce(skills, state, fn {name, files}, state -> skill(Path.join(root, name), files, state) end)

    for folder <- File.ls!(root),
        not Map.has_key?(skills, folder),
        File.regular?(Path.join([root, folder, @marker])),
        do: File.rm_rf!(Path.join(root, folder))

    state
  end

  # A skill's folder is written whole beside it and moved in, so an agent tool never reads half of one.
  defp skill(folder, files, state) do
    ours = File.regular?(Path.join(folder, @marker))
    same = ours and Enum.all?(files, fn {path, text} -> File.read(Path.join(folder, path)) == {:ok, text} end)

    cond do
      File.exists?(folder) and not ours and not File.regular?(Path.join(folder, @built_in)) ->
        log_once(state, "left #{folder} alone: it isn't a skill AGENTS.md keeps")

      same ->
        state

      path = Enum.find(Map.keys(files), &AgentsMd.outside?/1) ->
        log_once(state, "left #{folder} alone: #{path} isn't a path inside the skill")

      true ->
        writing = folder <> ".writing"
        File.rm_rf!(writing)

        for {path, text} <- files do
          File.mkdir_p!(Path.dirname(Path.join(writing, path)))
          File.write!(Path.join(writing, path), text)
        end

        File.write!(
          Path.join(writing, @marker),
          "This skill is kept the same on every device. Change it with agents-md_skill_set; delete this file to take the folder over.\n"
        )

        File.rm_rf!(folder)
        File.rename!(writing, folder)
        state
    end
  end

  # Each of `who`'s Macs with the One App open: the files, sent where they changed or were sent long enough ago, and
  # written there by `script/1` as `write_all/2` writes them here.
  defp send_to_macs(who, files, state) do
    tar = tar(files)
    # Of what's in it, not the .tar.gz, which stamps each file with the time it's made.
    hash = :crypto.hash(:sha256, :erlang.term_to_binary(files, [:deterministic]))
    now = System.monotonic_time(:millisecond)

    for key <- OneCore.Server.devices(),
        OneCore.Hooks.whose(key) == who,
        not match?({^hash, at} when now - at < @again, state.sent[key]),
        {:ok, %{"os" => "macos"}} <- [OneCore.Devices.ask(key, "remote-shell", "about", %{})],
        reduce: state do
      state ->
        case OneCore.Devices.ask(key, "remote-shell", "run", %{command: script(tar), by: who, timeout: 60}) do
          {:ok, %{"exit" => 0, "stderr" => said}} -> log_said(%{state | sent: Map.put(state.sent, key, {hash, now})}, said)
          {:ok, ran} -> log_once(state, "couldn't write them on a Mac: #{ran["stderr"] || ran["error"]}")
          {:error, why} -> log_once(state, "couldn't write them on a Mac: #{why}")
        end
    end
  end

  defp log_said(state, said), do: Enum.reduce(String.split(said, "\n", trim: true), state, &log_once(&2, "on a Mac, " <> &1, :info))

  # The files as a .tar.gz: `AGENTS.md` as it's written, `written` with the SHA-256 of each text AGENTS.md has had
  # under its comment, a line each, and each skill in `skills/`, with its marker.
  defp tar(%{"text" => text, "skills" => skills, "revisions" => revisions}) do
    sha = &Base.encode16(:crypto.hash(:sha256, under_comment(&1)), case: :lower)
    marker = "This skill is kept the same on every device. Change it with agents-md_skill_set; delete this file to take the folder over.\n"

    skills =
      for {name, files} <- skills, not Enum.any?(Map.keys(files), &AgentsMd.outside?/1), {path, body} <- Map.put(files, @marker, marker),
          do: {String.to_charlist("skills/#{name}/#{path}"), body}

    agents = if text == "", do: [], else: [{~c"AGENTS.md", instructions_text(text)}]
    entries = agents ++ [{~c"written", Enum.map_join(revisions, &(sha.(&1) <> "\n"))} | Enum.sort(skills)]
    file = Path.join(System.tmp_dir!(), "agents-md-#{System.unique_integer([:positive])}.tar.gz")

    try do
      :ok = :erl_tar.create(String.to_charlist(file), entries, [:compressed])
      File.read!(file)
    after
      File.rm(file)
    end
  end

  # What a Mac runs, in its person's home, to write the files in `tar` as `write_all/2` does.
  defp script(tar) do
    """
    set -e
    cd "$HOME"
    here=$(mktemp -d); trap 'rm -rf "$here"' EXIT
    printf %s '#{Base.encode64(tar)}' | base64 -d | tar -xzf - -C "$here"
    ours() { grep -qx "$(perl -0777 -pe 's/\\A<!--.*?-->\\s*//s; s/\\s+\\z//' "$1" | shasum -a 256 | cut -d' ' -f1)" "$here/written"; }
    canonical="$HOME/.agents/AGENTS.md"
    if [ -e "$here/AGENTS.md" ]; then
      mkdir -p .agents
      if [ ! -e .agents/AGENTS.md ] || cmp -s .agents/AGENTS.md "$here/AGENTS.md" || ours .agents/AGENTS.md; then
        cmp -s .agents/AGENTS.md "$here/AGENTS.md" || cp "$here/AGENTS.md" .agents/AGENTS.md
      else
        echo "left $canonical alone: it was edited on this device" >&2
      fi
      for link in .codex/AGENTS.md .config/amp/AGENTS.md .config/opencode/AGENTS.md .claude/CLAUDE.md .fx/AGENTS.md .gemini/AGENTS.md; do
        [ -d "$(dirname "$link")" ] || continue
        if [ -L "$link" ]; then
          [ "$(readlink "$link")" = "$canonical" ] || echo "left $link alone: it links somewhere else" >&2
        elif [ ! -e "$link" ]; then
          ln -s "$canonical" "$link"
        elif ours "$link"; then
          rm -f "$link.linking"; ln -s "$canonical" "$link.linking"; mv -f "$link.linking" "$link"
        else
          echo "left $link alone: it was edited on this device" >&2
        fi
      done
    fi
    for root in .claude/skills .agents/skills .gemini/config/skills; do
      [ -d "$(dirname "$root")" ] || continue
      mkdir -p "$root"
      for skill in "$here"/skills/*; do
        [ -d "$skill" ] || continue
        folder="$root/$(basename "$skill")"
        if [ -e "$folder" ] && [ ! -f "$folder/#{@marker}" ] && [ ! -f "$folder/#{@built_in}" ]; then echo "left $folder alone: it isn't a skill AGENTS.md keeps" >&2; continue; fi
        if [ -f "$folder/#{@marker}" ] && diff -rq "$skill" "$folder" >/dev/null; then continue; fi
        rm -rf "$folder.writing"; cp -R "$skill" "$folder.writing"; rm -rf "$folder"; mv "$folder.writing" "$folder"
      done
      for folder in "$root"/*; do
        [ -e "$here/skills/$(basename "$folder")" ] || [ ! -f "$folder/#{@marker}" ] || rm -rf "$folder"
      done
    done
    """
  end

  # Says each problem once, not every minute.
  defp log_once(state, message, level \\ :warning) do
    if not MapSet.member?(state.logged, message), do: Logger.log(level, "AGENTS.md: " <> message)
    %{state | logged: MapSet.put(state.logged, message)}
  end
end
