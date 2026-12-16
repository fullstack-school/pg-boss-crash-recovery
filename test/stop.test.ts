import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  closeSite,
  jobState,
  openSite,
  runs,
  startJob,
  survivorWorks,
  waitForRerun,
} from '../src/harness.ts';
import { type Database, startPostgres } from '../src/postgres.ts';

const fast = { superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 };
const order = (orderId: number) => ({ orderId, amountCents: 4900, workMs: 600_000 });
let pg: Database;
before(async () => {
  pg = await startPostgres();
});
after(async () => {
  await pg.stop();
});

test('SIGTERM with no handler: Node exits at once and the job stays active like a crash', async (t) => {
  const site = await openSite(pg.url, 'noterm', { name: 'defaults', boss: fast, queue: {} });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(site, 'orders', order(1));
  worker.child.kill('SIGTERM');
  assert.equal((await worker.exit).signal, 'SIGTERM'); // Node's default handler: stop() never ran
  await survivorWorks(site, 'orders');
  await sleep(5_000);
  assert.equal(await jobState(site, 'orders', jobId), 'active');
});

test('SIGTERM calling boss.stop({ timeout: 2000 }): the job is failed at the timeout and runs again', async (t) => {
  const site = await openSite(pg.url, 'graceful', { name: 'defaults', boss: {}, queue: {} });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(site, 'orders', order(2), { stopTimeoutMs: 2000 });
  worker.child.kill('SIGTERM');
  const termAt = Date.now();
  await survivorWorks(site, 'orders');
  assert.equal((await worker.exit).code, 0);
  assert.ok(
    worker.messages.some((m) => m.type === 'aborted'),
    'job.signal aborted',
  );
  const seconds = (await waitForRerun(site, jobId, 15_000)) - termAt;
  assert.ok(seconds >= 2000 && seconds < 6000, `ran again after ${seconds} ms`);
  assert.deepEqual(await runs(site, jobId), [0, 1]);
});

test('a stop() timeout longer than the time to SIGKILL: the kill wins and the job stays active', async (t) => {
  const site = await openSite(pg.url, 'killed', { name: 'defaults', boss: fast, queue: {} });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(site, 'orders', order(3), { stopTimeoutMs: 5000 });
  worker.child.kill('SIGTERM');
  await sleep(3000); // the platform's grace period, shorter than stop()'s timeout
  worker.child.kill('SIGKILL');
  assert.equal((await worker.exit).signal, 'SIGKILL');
  await survivorWorks(site, 'orders');
  await sleep(5_000);
  assert.equal(await jobState(site, 'orders', jobId), 'active');
});
