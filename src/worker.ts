// A worker process: the thing a deploy, an OOM kill or a crash takes down. The test and the
// bench start it with WORKER_CONFIG, wait until it has charged the order, then signal it.
import pg from 'pg';
import { PgBoss } from 'pg-boss';
import { type ChargeOrder, chargeOrder, chargeOrderOnce, recordRun } from './app.ts';

export type WorkerConfig = {
  url: string;
  schema: string; // pg-boss's schema
  appSchema: string; // runs and charges
  queue: string;
  boss: Record<string, unknown>;
  handler: 'chargeOrder' | 'chargeOrderOnce';
  stopTimeoutMs?: number; // set: SIGTERM calls boss.stop(); unset: Node's default SIGTERM exit
};

const config: WorkerConfig = JSON.parse(process.env.WORKER_CONFIG ?? '{}');
const db = new pg.Pool({
  connectionString: config.url,
  max: 2,
  options: `-c search_path=${config.appSchema}`,
});
const boss = new PgBoss({
  connectionString: config.url,
  schema: config.schema,
  max: 3,
  ...config.boss,
});
boss.on('error', () => {});
await boss.start();

const handler = config.handler === 'chargeOrderOnce' ? chargeOrderOnce : chargeOrder;
await boss.work<ChargeOrder>(config.queue, async ([job]) => {
  job.signal.addEventListener('abort', () => process.send?.({ type: 'aborted', jobId: job.id }));
  await recordRun(db, job);
  process.send?.({ type: 'started', jobId: job.id, attempt: job.retryCount });
  await handler(db, job);
});

if (config.stopTimeoutMs !== undefined) {
  const timeout = config.stopTimeoutMs;
  // #region sigterm
  process.on('SIGTERM', async () => {
    // Waits up to `timeout` ms for running handlers, then fails their jobs so they retry now.
    // Keep it under the time your platform waits before SIGKILL (Kubernetes: 30 s by default).
    await boss.stop({ timeout });
    process.exit(0);
  });
  // #endregion
}
process.send?.({ type: 'ready' });
