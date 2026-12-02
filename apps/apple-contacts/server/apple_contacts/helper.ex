defmodule AppleContacts.Helper do
  @moduledoc """
  Asks Apple Contacts for the One App on its person's Mac: a small app of its own, built and signed with a Developer ID by
  `tooling/mac-helper` from `server/bin/helper/`, which the One App on the Mac runs as an MCP server over stdio
  (`mcp_call`), fetched from where `server/checksums.json` names its build. Each of its tools is a function of the
  helper's.

  The helper is a macOS app of this app's own, with a name and a purpose for its permission, so that macOS asks the
  Mac's person in its name and keeps the answer for it, through every build of it, as it's signed by a developer.
  """
  alias OneCore.{Call, Devices}

  # Its build, as `server/checksums.json` names it, and its program in it.
  @build %{
    url: "https://github.com/drevantonder/one-apps/releases/download/nifs-306b6bc3d8f2/helper-38315c95d55414932d836a9af2df4bd8dc0081609ab1df3bfe81aace06a2996f-macos-aarch64",
    sha256: "db8e1a0f7bba5df07d630c05f0fcbe083492ae0b5a7d699a8289a10109ca2e5c",
    program: "Apple Contacts for the One App.app/Contents/MacOS/helper"
  }

  @doc "Asks the helper on the caller's Mac for `function` with `inputs`, and gives its answer, or raises with what it said."
  def ask(call, function, inputs) do
    mac =
      Enum.find(Devices.mine(call, "mcp"), &(&1.os == "macos")) ||
        raise Call.Refused, "None of your Macs has the One App open: Apple Contacts is reached through it."

    case Devices.ask!(call, mac, "mcp", "call", %{server: @build, tool: function, arguments: inputs}) do
      %{"isError" => true, "content" => content} -> raise Enum.map_join(content, "\n", & &1["text"])
      %{"structuredContent" => %{"result" => result}} -> result
    end
  end
end
