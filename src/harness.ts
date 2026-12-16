// Crash a worker mid-job and time how long the job takes to run again on the survivor: the other
// instance that was running all along, as a second replica would be.
import { type ChildProcess, fork } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { type ChargeOrder, chargeOrder, chargeOrderOnce, recordRun, setUpApp } from './app.ts';
import type { Setting } from './settings.ts';
import type { WorkerConfig } from './worker.ts';

const workerFile = new URL('./worker.ts', import.meta.url).pathname;

export type Site = {
  url: string;
  schema: string;
  setting: Setting;
  db: pg.Pool;
  survivor: PgBoss;
  reruns: Map<string, number>; // job id → Date.now() when the survivor started it
  workers: Worker[];
};

// One schema per setting: each has its own supervisor, so one setting's passes never expire
// another's jobs.
export async function openSite(url: string, schema: string, setting: Setting): Promise<Site> {
  const db = new pg.Pool({
    connectionString: url,
    max: 4,
    options: `-c search_path=${schema}_app`,
  });
  await db.query(`CREATE SCHEMA IF NOT EXISTS ${schema}_app`);
  await setUpApp(db);
  const survivor = new PgBoss({ connectionString: url, schema, max: 4, ...setting.boss });
  survivor.on('error', () => {});
  await survivor.start();
  return { url, schema, setting, db, survivor, reruns: new Map(), workers: [] };
}

export async function closeSite(site: Site): Promise<void> {
  for (const w of site.workers) {
    if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill('SIGKILL');
    await w.exit;
  }
  await site.survivor.stop({ graceful: false, timeout: 1000 });
  await site.db.end();
}

type Message = { type: string; jobId?: string; attempt?: number };

export class Worker {
  child: ChildProcess;
  messages: Message[] = [];
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  constructor(site: Site, queue: string, extra: Partial<WorkerConfig> = {}) {
    const config: WorkerConfig = {
      url: site.url,
      schema: site.schema,
      appSchema: `${site.schema}_app`,
      queue,
      boss: site.setting.boss as Record<string, unknown>,
      handler: 'chargeOrder',
      ...extra,
    };
    this.child = fork(workerFile, {
      env: { ...process.env, WORKER_CONFIG: JSON.stringify(config) },
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    });
    this.child.on('message', (m: Message) => this.messages.push(m));
    site.workers.push(this);
    this.exit = new Promise((resolve) =>
      this.child.on('exit', (code, signal) => resolve({ code, signal })),
    );
  }
  async waitFor(type: string, timeoutMs = 30_000): Promise<Message> {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const m = this.messages.find((x) => x.type === type);
      if (m) return m;
      await sleep(20);
    }
    throw new Error(`worker never sent ${type}`);
  }
}

export async function charges(site: Site, orderId: number): Promise<number> {
  const { rows } = await site.db.query(
    'SELECT count(*)::int AS n FROM charges WHERE order_id = $1',
    [orderId],
  );
  return rows[0].n;
}

export async function runs(site: Site, jobId: string): Promise<number[]> {
  const { rows } = await site.db.query(
    'SELECT attempt FROM runs WHERE job_id = $1 ORDER BY started_at',
    [jobId],
  );
  return rows.map((r) => r.attempt);
}

// Send one job, let a worker process take it and charge, and hand back the worker and the job id.
export async function startJob(
  site: Site,
  queue: string,
  order: ChargeOrder,
  extra: Partial<WorkerConfig> = {},
): Promise<{ worker: Worker; jobId: string }> {
  await site.survivor.createQueue(queue, site.setting.queue);
  const worker = new Worker(site, queue, extra);
  await worker.waitFor('ready');
  const jobId = (await site.survivor.send(queue, order)) as string;
  await worker.waitFor('started');
  while ((await charges(site, order.orderId)) === 0) await sleep(20);
  return { worker, jobId };
}

// From here on the survivor works the queue too: it is the replica that picks up the retry.
export async function survivorWorks(
  site: Site,
  queue: string,
  handler: 'chargeOrder' | 'chargeOrderOnce' = 'chargeOrder',
): Promise<void> {
  const charge = handler === 'chargeOrderOnce' ? chargeOrderOnce : chargeOrder;
  await site.survivor.work<ChargeOrder>(queue, async ([job]) => {
    site.reruns.set(job.id, Date.now());
    await recordRun(site.db, job);
    await charge(site.db, { ...job, data: { ...job.data, workMs: 0 } });
  });
}

export async function waitForRerun(site: Site, jobId: string, timeoutMs: number): Promise<number> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const at = site.reruns.get(jobId);
    if (at !== undefined) return at;
    await sleep(50);
  }
  throw new Error(`job ${jobId} did not run again within ${timeoutMs} ms`);
}

export async function jobState(
  site: Site,
  queue: string,
  jobId: string,
): Promise<string | undefined> {
  return (await site.survivor.getJobById(queue, jobId))?.state;
}

// #region crash
export async function crashAndTime(site: Site, queue: string, orderId: number, limitMs: number) {
  const { worker, jobId } = await startJob(site, queue, {
    orderId,
    amountCents: 4900,
    workMs: 600_000,
  });
  worker.child.kill('SIGKILL'); // what an OOM kill or a lost node does: no handler runs
  const killedAt = Date.now();
  await worker.exit;
  await survivorWorks(site, queue);
  const rerunAt = await waitForRerun(site, jobId, limitMs);
  return { jobId, seconds: (rerunAt - killedAt) / 1000 };
}
// #endregion
