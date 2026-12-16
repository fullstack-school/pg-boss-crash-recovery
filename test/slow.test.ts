import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  charges,
  closeSite,
  jobState,
  openSite,
  runs,
  startJob,
  survivorWorks,
} from '../src/harness.ts';
import { type Database, startPostgres } from '../src/postgres.ts';

const fast = { superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 };
let pg: Database;
before(async () => {
  pg = await startPostgres();
});
after(async () => {
  await pg.stop();
});

test('no crash at all: a handler slower than expireInSeconds is timed out on every attempt, charging three times', async (t) => {
  const site = await openSite(pg.url, 'slow', {
    name: 'expire 3',
    boss: fast,
    queue: { expireInSeconds: 3 },
  });
  t.after(() => closeSite(site));
  const { worker, jobId } = await startJob(site, 'orders', {
    orderId: 1,
    amountCents: 4900,
    workMs: 8_000,
  });
  while ((await jobState(site, 'orders', jobId)) !== 'failed') await sleep(200);
  assert.equal(worker.child.exitCode, null); // the worker is alive and well
  const job = await site.survivor.getJobById('orders', jobId);
  assert.match(JSON.stringify(job?.output), /handler execution exceeded 3s/);
  assert.deepEqual(await runs(site, jobId), [0, 1, 2]); // the first run and retryLimit's 2 retries
  assert.equal(await charges(site, 1), 3);
});

test('with heartbeatSeconds: 10, a live 15-second handler keeps its job and runs once', async (t) => {
  const site = await openSite(pg.url, 'beating', {
    name: 'hb',
    boss: fast,
    queue: { heartbeatSeconds: 10 },
  });
  t.after(() => closeSite(site));
  const { jobId } = await startJob(site, 'orders', {
    orderId: 2,
    amountCents: 4900,
    workMs: 15_000,
  });
  await survivorWorks(site, 'orders');
  while ((await jobState(site, 'orders', jobId)) === 'active') await sleep(200);
  assert.equal(await jobState(site, 'orders', jobId), 'completed');
  assert.deepEqual(await runs(site, jobId), [0]);
  assert.equal(await charges(site, 2), 1);
});
