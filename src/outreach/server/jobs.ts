/**
 * In-process background jobs.
 *
 * Researching thirty websites takes minutes and a spaced send run takes hours,
 * so the dashboard cannot wait on either inside a request. This is the
 * smallest thing that fixes that: start the work, hand back an id, let the
 * page poll.
 *
 * It is deliberately not a queue. There is no persistence and no worker pool,
 * because a restart losing an in-flight research run costs nothing — every
 * stage is idempotent and picks up where it left off from the database. The
 * one rule worth enforcing is that two runs of the same kind never overlap,
 * which is what `runningKinds` is for: two concurrent send runs would each
 * read the same daily allowance and together exceed it.
 */

export type JobState = "running" | "done" | "failed";

export interface Job {
  id: string;
  kind: string;
  state: JobState;
  startedAt: string;
  finishedAt: string | null;
  /** Human-readable progress lines, newest last. */
  log: string[];
  /** Set when the job finished successfully. */
  result: unknown;
  error: string | null;
}

export class JobRunner {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Set<string>();
  private counter = 0;

  /** True while a job of this kind is in flight. */
  isRunning(kind: string): boolean {
    return this.running.has(kind);
  }

  /**
   * Starts `work`, returning immediately.
   *
   * Returns null when a job of the same kind is already running — the caller
   * turns that into a 409, which is the honest answer to "start another send
   * run" while one is mid-flight.
   */
  start(
    kind: string,
    work: (log: (line: string) => void) => Promise<unknown>,
  ): Job | null {
    if (this.running.has(kind)) return null;

    const job: Job = {
      id: `${kind}-${++this.counter}-${Date.now().toString(36)}`,
      kind,
      state: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      log: [],
      result: null,
      error: null,
    };

    this.jobs.set(job.id, job);
    this.running.add(kind);
    this.prune();

    const log = (line: string): void => {
      job.log.push(line);
      // Keep the tail rather than the head: a run of 200 leads should show
      // what it is doing now, not what it did first.
      if (job.log.length > 500) job.log.splice(0, job.log.length - 500);
    };

    void work(log)
      .then((result) => {
        job.result = result;
        job.state = "done";
      })
      .catch((error: unknown) => {
        job.error = error instanceof Error ? error.message : String(error);
        job.state = "failed";
      })
      .finally(() => {
        job.finishedAt = new Date().toISOString();
        this.running.delete(kind);
      });

    return job;
  }

  get(id: string): Job | null {
    return this.jobs.get(id) ?? null;
  }

  list(): Job[] {
    return [...this.jobs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }

  /** Drops finished jobs once there are more than a screenful. */
  private prune(): void {
    const finished = this.list().filter((job) => job.state !== "running");
    for (const job of finished.slice(20)) {
      this.jobs.delete(job.id);
    }
  }
}
