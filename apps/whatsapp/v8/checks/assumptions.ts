// What WhatsApp's links rely on from outside their own code, each with the doc that states it. `owner.ts` keeps to
// these and nothing more; anything not here is the environment's nondeterministic choice, and the code has to be right
// without it.
export const assumptions = [
  {
    id: "actor-turn",
    says: "A turn's statements on the app's database commit together up to its first `await`, and a holder that stops loses only what it held in memory.",
    doc: "https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/",
    rulesOut: "a link's row changed in part",
  },
  {
    id: "conditional-writes",
    says: "A write on the condition that the blob is as it was read lands only if it still is (ETags, as R2 and S3 do).",
    doc: "https://developers.cloudflare.com/r2/api/s3/api/",
    rulesOut: "a session written over one kept meanwhile, whose `epoch` and times are newer",
  },
  {
    id: "vault-calls",
    says: "A call of the Vault is one message across the internet: it may be lost on its way or its answer lost after it ran.",
    doc: "core/runtime/types/one.d.ts (`env.APPS.call`)",
    rulesOut: "nothing about a call that wasn't answered: a link's row decides, and a start that's late changes nothing",
  },
  {
    id: "container-stops",
    says: "A container stops once nobody has started it for its `idle` time, and its disk, and the links in it, are gone with it.",
    doc: "core/runtime/types/one.d.ts (`env.CONTAINER`)",
    rulesOut: "a link that keeps running without being used: `reconcile` uses it each minute while a link runs",
  },
  {
    id: "whatsmeow-stream-replaced",
    says: "A link connecting with the same keys as one already connected disconnects the other, which hears StreamReplaced and doesn't connect again by itself.",
    doc: "https://pkg.go.dev/go.mau.fi/whatsmeow/types/events#StreamReplaced",
    rulesOut: "nothing about which of two copies stays connected, nor how long both are: a copy whose `epoch` moved on keeps nothing",
  },
  {
    id: "whatsmeow-logged-out",
    says: "A link whose phone unlinked it hears LoggedOut, and its keys are no use after.",
    doc: "https://pkg.go.dev/go.mau.fi/whatsmeow/types/events#LoggedOut",
    rulesOut: "a link unlinked that keeps running",
  },
] as const;
