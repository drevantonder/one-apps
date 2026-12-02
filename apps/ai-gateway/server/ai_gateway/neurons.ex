defmodule AiGateway.Neurons do
  @moduledoc pure: true
  @moduledoc """
  Cloudflare Workers AI's neurons, as plain functions, so they're checked alone (`server/checks/neurons.exs`): how many
  a response used, and whether one more tips a day's total past the free allowance, which is when the owners are told.

  Workers AI gives 10,000 neurons a day free, by the UTC day, per account, and charges past that
  (https://developers.cloudflare.com/workers-ai/platform/pricing/). Nothing is refused or slowed past it.
  """

  # Neurons per million input tokens, as Workers AI's pricing page lists them, for the models whose responses don't say
  # how many neurons they used: the decision models, which are run at `/ai/run`. A chat completion's `usage.neurons`
  # does.
  @per_million_input %{
    "@cf/cloudflare/clef" => 21_818,
    "@cf/cloudflare/clef-omni" => 13_636,
    "@cf/cloudflare/clef-flash" => 3_455,
    "@cf/cloudflare/clairic" => 21_818,
    "@cf/cloudflare/clairic-flash" => 9_091
  }

  @doc "The neurons a day may use free."
  def free, do: 10_000

  @doc """
  How many neurons a response used, for `model` (its provider's own name for it) and its `usage`: what Cloudflare says
  (`neurons`), or else its input tokens at the model's published rate, or 0 where the model isn't one of Cloudflare's.
  """
  def used(model, usage) do
    case usage do
      %{"neurons" => neurons} when is_number(neurons) ->
        neurons

      %{"input_tokens" => tokens} when is_integer(tokens) ->
        tokens * Map.get(@per_million_input, model, 0) / 1_000_000

      _ ->
        0
    end
  end

  @doc """
  The app a call is counted for, from its `caller`, an app's artifact's name (`users/alice/apps/claims`), or `nil`
  where a person or an agent called.
  """
  def app(nil), do: "no app"
  def app(caller), do: caller |> String.split("/") |> List.last()

  @doc """
  What one more use does to a day's count, `state`: `%{apps: %{app => neurons}, alerted: boolean}`. It adds `neurons`
  to `app`'s, and gives the new state with `{:alert, total, app}`, the day's total and the app that used the most, only
  the first time the total is past `limit` that day, and `nil` otherwise.
  """
  def step(%{apps: apps, alerted: alerted}, app, neurons, limit) do
    apps = Map.update(apps, app, neurons, &(&1 + neurons))
    total = apps |> Map.values() |> Enum.sum()

    if total > limit and not alerted do
      {top, _} = Enum.max_by(apps, &elem(&1, 1))
      {%{apps: apps, alerted: true}, {:alert, total, top}}
    else
      {%{apps: apps, alerted: alerted}, nil}
    end
  end

  @doc "The notification for an `{:alert, total, app}`, as its title and text."
  def message({:alert, total, top}, limit) do
    %{
      "title" => "Today's Cloudflare AI use passed the free #{number(limit)} neurons",
      "text" => "#{number(total)} neurons used so far today (UTC), most by #{top}. Cloudflare charges for use past #{number(limit)} a day."
    }
  end

  defp number(neurons) do
    neurons |> round() |> Integer.to_string() |> String.replace(~r/\B(?=(\d{3})+$)/, ",")
  end
end
