import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  charges,
  closeSite,
  crashAndTime,
  jobState,
  openSite,
  runs,
  startJob,
  survivorWorks,
} from '../src/harness.ts';
import { type Database, startPostgres } from '../src/postgres.ts';

// The supervise pass runs every second here, so what the tests wait on is the job's own clock.
const fast = { superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 };
let pg: Database;
before(async () => {
  pg = await startPostgres();
});
after(async () => {
  await pg.stop();
});

test('a SIGKILLed worker leaves its job active, even with a supervise pass every second', async (t) => {
  const site = await openSite(pg.url, 'held', { name: 'defaults', boss: fast, queue: {} });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(site, 'orders', {
    orderId: 1,
    amountCents: 4900,
    workMs: 600_000,
  });
  worker.child.kill('SIGKILL');
  assert.equal((await worker.exit).signal, 'SIGKILL');
  await survivorWorks(site, 'orders');
  await sleep(6_000);
  assert.equal(await jobState(site, 'orders', jobId), 'active');
  assert.equal(site.reruns.size, 0);
  assert.equal((await site.survivor.getJobById('orders', jobId))?.expireInSeconds, 900);
});

test('once expireInSeconds passes, the supervise pass fails it into retry and it runs again, charging twice', async (t) => {
  const site = await openSite(pg.url, 'expired', {
    name: 'expire 3',
    boss: fast,
    queue: { expireInSeconds: 3 },
  });
  t.after(() => closeSite(site));
  const { jobId, seconds } = await crashAndTime(site, 'orders', 2, 20_000);
  assert.ok(seconds >= 2 && seconds < 8, `ran again after ${seconds} s`);
  assert.deepEqual(await runs(site, jobId), [0, 1]); // same job id, attempt 0 then 1
  assert.equal(await charges(site, 2), 2); // the customer paid twice
});

test('heartbeatSeconds: 10 brings it back after about 10 s while expireInSeconds stays 900', async (t) => {
  const site = await openSite(pg.url, 'heartbeat', {
    name: 'hb',
    boss: fast,
    queue: { heartbeatSeconds: 10 },
  });
  t.after(() => closeSite(site));
  const { jobId, seconds } = await crashAndTime(site, 'orders', 3, 30_000);
  assert.ok(seconds >= 9 && seconds < 16, `ran again after ${seconds} s`);
  const job = await site.survivor.getJobById('orders', jobId);
  assert.equal(job?.expireInSeconds, 900);
  assert.deepEqual(await runs(site, jobId), [0, 1]);
});

test('with the job id as the idempotency key, the retry runs but the order is charged once', async (t) => {
  const site = await openSite(pg.url, 'once', {
    name: 'expire 3',
    boss: fast,
    queue: { expireInSeconds: 3 },
  });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(
    site,
    'orders',
    { orderId: 4, amountCents: 4900, workMs: 600_000 },
    { handler: 'chargeOrderOnce' },
  );
  worker.child.kill('SIGKILL');
  await worker.exit;
  await survivorWorks(site, 'orders', 'chargeOrderOnce');
  while (!site.reruns.has(jobId)) await sleep(50);
  await sleep(500);
  assert.deepEqual(await runs(site, jobId), [0, 1]);
  assert.equal(await charges(site, 4), 1);
});
