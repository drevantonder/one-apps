defmodule StayAwake.Mac do
  @moduledoc """
  Holds a Mac awake while Stay Awake is on for it: `caffeinate -s` keeps a Mac from sleeping, lid shut or not, and
  macOS honours that only on power, so on battery it sleeps as usual. It's asked of the Mac through the One App open
  there, whose runner of commands (Remote Shell's, `remote-shell_run`) runs each as its person.

  `caffeinate` runs as a launchd agent of the Mac's user (`~/Library/LaunchAgents/app.theone.stay-awake.plist`, kept
  alive by launchd), not as a program of the app's: so the Mac stays held while the app restarts or updates, and it
  can still be reached to fix it. Stay Awake is on for a Mac while the agent's there.
  """
  alias OneCore.Devices

  @label "app.theone.stay-awake"

  # Says, a word a line, whether the agent is there (`on`), whether its caffeinate asserts PreventSystemSleep, as
  # `pmset -g assertions` lists it, "pid 123(caffeinate): [0x…] 00:01:02 PreventSystemSleep named: …" (`holding`),
  # and whether the Mac is on power, which pmset's first line of `-g ps` names: "Now drawing from 'AC Power'".
  @status """
  agent=gui/$(id -u)/#{@label}
  if launchctl print "$agent" >/dev/null 2>&1; then
    echo on
    pid=$(launchctl print "$agent" | awk '/^[[:space:]]*pid = /{print $3; exit}')
    [ -n "$pid" ] && pmset -g assertions | grep -q "pid $pid(caffeinate):.*PreventSystemSleep" && echo holding
  fi
  pmset -g ps | head -1 | grep -q "AC Power" && echo plugged_in
  exit 0
  """

  @plist """
  <?xml version="1.0" encoding="UTF-8"?>
  <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
  <plist version="1.0">
  <dict>
    <key>Label</key>
    <string>#{@label}</string>
    <key>ProgramArguments</key>
    <array>
      <string>/usr/bin/caffeinate</string>
      <string>-s</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
  </dict>
  </plist>
  """

  # The agent is left as it is when it's there already, so the Mac is never held twice, nor let go meanwhile.
  @on """
  plist=~/Library/LaunchAgents/#{@label}.plist
  if ! launchctl print gui/$(id -u)/#{@label} >/dev/null 2>&1; then
    mkdir -p ~/Library/LaunchAgents
    cat > "$plist" <<'PLIST'
  #{@plist}PLIST
    launchctl bootstrap gui/$(id -u) "$plist"
  fi
  """

  @off """
  launchctl bootout gui/$(id -u)/#{@label} 2>/dev/null
  rm -f ~/Library/LaunchAgents/#{@label}.plist
  exit 0
  """

  @doc "The caller's Macs with the One App open, as `OneCore.Devices.mine/2` gives them."
  def macs(call), do: Enum.filter(Devices.mine(call, "remote-shell"), &(&1.os == "macos"))

  @doc "Whether Stay Awake is on for `mac`, whether it's holding it awake now, and whether it's plugged in."
  def status(call, mac) do
    said = String.split(run!(call, mac, @status))
    %{"on" => "on" in said, "holding" => "holding" in said, "plugged_in" => "plugged_in" in said}
  end

  @doc "Turns Stay Awake on or off for `mac`, and gives `status/2` after."
  def set(call, mac, on) do
    run!(call, mac, if(on, do: @on, else: @off))
    status(call, mac)
  end

  defp run!(call, mac, script) do
    case Devices.ask!(call, mac, "remote-shell", "run", %{command: script, timeout: 30}) do
      %{"exit" => 0, "stdout" => out} -> out
      %{"stderr" => why} -> raise "#{mac.name} couldn't do it: #{String.trim(why)}"
    end
  end
end
