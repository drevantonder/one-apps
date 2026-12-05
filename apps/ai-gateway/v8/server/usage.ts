// The day's Workers AI neurons, kept in AI Gateway's own database, the network's, across every app, and the one
// notification a day to the network's owners once the day's total passes the free allowance (`neurons.ts`).
import type { SqlStorage, Subject } from "one";
import { type Alert, message, type State, step } from "./neurons.ts";

export const MIGRATIONS = [
  "create table neurons (day text not null, app text not null, neurons real not null, primary key (day, app))",
  "create table neuron_alerts (day text primary key)",
];

/** What it asks of the platform: the network's owners, and a notification to one of them. */
export interface Owners {
  list(): Promise<readonly Subject[]>;
  tell(owner: Subject, notification: { title: string; body: string }): Promise<void>;
}

// The UTC day, as Cloudflare's free allowance counts it.
const day = () => new Date().toISOString().slice(0, 10);

export class Usage {
  private readonly sql: SqlStorage;
  private readonly owners: Owners;
  constructor(sql: SqlStorage, owners: Owners) {
    this.sql = sql;
    this.owners = owners;
  }

  /**
   * Counts the `neurons` that `app` used today, for the network, and where that takes the day's total past `limit` for the
   * first time, tells the network's owners. A count that fails is logged, never raised: the answer it counts is the
   * person's.
   */
  async count(app: string, neurons: number, limit: number): Promise<void> {
    try {
      const alert = this.add(app, neurons, limit);
      if (alert) await this.notify(alert, limit);
    } catch (problem) {
      console.error(`AI Gateway couldn't count ${neurons} neurons for ${app}: ${problem instanceof Error ? problem.message : String(problem)}`);
    }
  }

  /** Today's neurons by app, and whether the owners were told. */
  today(free: number) {
    const { apps, alerted } = this.state(day());
    return { day: day(), total: Object.values(apps).reduce((sum, n) => sum + n, 0), free, apps, alerted };
  }

  // Adds the neurons to today's count, and gives the alert if this is the use that passes `limit` first, deciding in one
  // turn, with no `await`, so two uses at once can't both be first.
  private add(app: string, neurons: number, limit: number): Alert | null {
    const today = day();
    const [state, alert] = step(this.state(today), app, neurons, limit);
    this.sql.exec("insert or replace into neurons (day, app, neurons) values (?, ?, ?)", today, app, state.apps[app]!);
    if (alert) this.sql.exec("insert into neuron_alerts (day) values (?)", today);
    return alert;
  }

  private state(today: string): State {
    const rows = this.sql.exec<{ app: string; neurons: number }>("select app, neurons from neurons where day = ?", today).toArray();
    return {
      apps: Object.fromEntries(rows.map((r) => [r.app, r.neurons])),
      alerted: this.sql.exec("select day from neuron_alerts where day = ?", today).toArray().length > 0,
    };
  }

  // Tells each of the network's owners.
  private async notify(alert: Alert, limit: number): Promise<void> {
    const text = message(alert, limit);
    for (const owner of await this.owners.list()) await this.owners.tell(owner, text);
  }
}
