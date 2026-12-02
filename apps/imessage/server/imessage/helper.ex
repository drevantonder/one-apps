defmodule IMessage.Helper do
  @moduledoc """
  Asks iMessage for the One App on its person's Mac: a small app of its own, built and signed with a Developer ID by
  `tooling/mac-helper` from `server/bin/helper/`, which the One App on the Mac runs as an MCP server over stdio
  (`mcp_call`), fetched from where `server/checksums.json` names its build. Each of its tools is a function of the
  helper's.

  The helper is a macOS app of this app's own, with a name and a purpose for its permission, so that macOS asks the
  Mac's person in its name and keeps the answer for it, through every build of it, as it's signed by a developer.
  """
  alias OneCore.{Call, Devices}

  # Its build, as `server/checksums.json` names it, and its program in it.
  @build %{
    url: "https://github.com/drevantonder/one-apps/releases/download/nifs-5343ff341b1a/helper-5950a6ba4e5daca8643ccb8141ff28590e3fa1de7c1ed532c99c80d4b8f90efe-macos-aarch64",
    sha256: "53a0f001d6ee67df2046bbe1f8e8995fd8eac6b803504b76ab0e366f9aa0569c",
    program: "iMessage for the One App.app/Contents/MacOS/helper"
  }

  @doc "Asks the helper on the caller's Mac for `function` with `inputs`, and gives its answer, or raises with what it said."
  def ask(call, function, inputs) do
    mac =
      Enum.find(Devices.mine(call, "mcp"), &(&1.os == "macos")) ||
        raise Call.Refused, "None of your Macs has the One App open: iMessage is reached through it."

    case Devices.ask!(call, mac, "mcp", "call", %{server: @build, tool: function, arguments: inputs}) do
      %{"isError" => true, "content" => content} -> raise Enum.map_join(content, "\n", & &1["text"])
      %{"structuredContent" => %{"result" => result}} -> result
    end
  end
end
