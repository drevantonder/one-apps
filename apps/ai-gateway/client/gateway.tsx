// AI Gateway, as its page in Settings draws it: the providers a person can use, whose key each is, and how many models
// each has. Keys are said by whose they are, never by value.
import { createProjection, Errored, Loading, refresh } from "solid-js"
import { call, changed, List, Problem, Row, Section, Spinner } from "ui"

/** A provider, as `ai-gateway_providers` answers it: local (their machines), or a Vault item with a key. */
interface Provider {
  id: string
  owner?: string
  up: boolean
  problem?: string
  machines?: { name: string; up: boolean; seen?: number; problem?: string }[]
  models: { id: string }[]
}

const state = createProjection(() => call("ai-gateway_providers").then((text): { data: Provider[] } => JSON.parse(text)))
changed(() => refresh(state))

const count = (provider: Provider) => `${provider.models.length} ${provider.models.length === 1 ? "model" : "models"}`
// Whose Vault keeps a provider's key: theirs, a group's, or the network's, which is everyone's.
const whose = (owner?: string) => (owner === "network" ? "Everyone's key" : owner?.startsWith("groups/") ? `${owner.slice("groups/".length)}'s key` : "Your key")
// What a provider says of itself: its models, or why it isn't answering; local's are on the person's machines, each
// named, with why one that isn't answering isn't.
const about = (provider: Provider) => {
  if (provider.id !== "local") return `${whose(provider.owner)} · ${provider.up ? count(provider) : (provider.problem ?? "Not answering")}`
  const machines = provider.machines ?? []
  if (!machines.length) return "No machine of yours runs Ollama, llama.cpp or LM Studio"
  return [count(provider), ...machines.map((machine) => (machine.up ? machine.name : `${machine.name}: ${machine.problem ?? (machine.seen ? "Off" : "Not answering")}`))].join(" · ")
}

export default function Gateway() {
  return (
    <Errored fallback={(error) => <Problem heading="Can't show AI Gateway" text={error() as Error} />}>
      <Loading fallback={<Spinner delay />}>
        <Section heading="Providers">
          <List each={state.data} keyed={(provider) => provider.id}>
            {(provider) => <Row heading={provider().id} text={about(provider())} />}
          </List>
        </Section>
      </Loading>
    </Errored>
  )
}
