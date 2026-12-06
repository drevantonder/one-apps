// Cloudflare Workers AI's neurons, as plain functions, so they're checked alone (`checks/neurons.ts`): how many a response
// used, and whether one more tips a day's total past the free allowance, which is when the owners are told.
//
// Workers AI gives 10,000 neurons a day free, by the UTC day, per account, and charges past that
// (https://developers.cloudflare.com/workers-ai/platform/pricing/). Nothing is refused or slowed past it.

// Neurons per million input tokens, as Workers AI's pricing page lists them, for the models whose responses don't say how
// many neurons they used: the decision models, which are run at `/ai/run`. A chat completion's `usage.neurons` does.
const PER_MILLION_INPUT: Readonly<Record<string, number>> = {
  "@cf/cloudflare/clef": 21_818,
  "@cf/cloudflare/clef-omni": 13_636,
  "@cf/cloudflare/clef-flash": 3_455,
  "@cf/cloudflare/clairic": 21_818,
  "@cf/cloudflare/clairic-flash": 9_091,
};

/** The neurons a day may use free. */
export const FREE = 10_000;

/** What a response said it used. */
export interface Usage {
  readonly neurons?: unknown;
  readonly input_tokens?: unknown;
}

/**
 * How many neurons a response used, for `model` (its provider's own name for it) and its `usage`: what Cloudflare says
 * (`neurons`), or else its input tokens at the model's published rate, or 0 where the model isn't one of Cloudflare's.
 */
export function used(model: string, usage: Usage | undefined): number {
  if (typeof usage?.neurons === "number") return usage.neurons;
  if (Number.isInteger(usage?.input_tokens)) return ((usage!.input_tokens as number) * (PER_MILLION_INPUT[model] ?? 0)) / 1_000_000;
  return 0;
}

/** The app a call is counted for, from the app that made it, or `no app` where a person or an agent called. */
export const appOf = (app: string | undefined): string => (app === undefined ? "no app" : app.split("/").at(-1)!);

export interface State {
  readonly apps: Readonly<Record<string, number>>;
  readonly alerted: boolean;
}

export type Alert = { readonly total: number; readonly top: string };

/**
 * What one more use does to a day's count: it adds `neurons` to `app`'s, and gives the new state with the alert, the day's
 * total and the app that used the most, only the first time the total is past `limit` that day, and `null` otherwise.
 */
export function step(state: State, app: string, neurons: number, limit: number): [State, Alert | null] {
  const apps = { ...state.apps, [app]: (state.apps[app] ?? 0) + neurons };
  const total = Object.values(apps).reduce((sum, n) => sum + n, 0);
  if (total > limit && !state.alerted) {
    const [top] = Object.entries(apps).reduce((best, entry) => (entry[1] > best[1] ? entry : best));
    return [{ apps, alerted: true }, { total, top: top! }];
  }
  return [{ apps, alerted: state.alerted }, null];
}

const number = (neurons: number) => String(Math.round(neurons)).replace(/\B(?=(\d{3})+$)/g, ",");

/** The notification for an alert, as its title and text. */
export function message(alert: Alert, limit: number): { title: string; body: string } {
  return {
    title: `Today's Cloudflare AI use passed the free ${number(limit)} neurons`,
    body: `${number(alert.total)} neurons used so far today (UTC), most by ${alert.top}. Cloudflare charges for use past ${number(limit)} a day.`,
  };
}
