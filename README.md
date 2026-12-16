# pg-boss-crash-recovery

[![ci](https://github.com/fullstack-school/pg-boss-crash-recovery/actions/workflows/ci.yml/badge.svg)](https://github.com/fullstack-school/pg-boss-crash-recovery/actions/workflows/ci.yml) [![Node 24.7+](https://img.shields.io/badge/node-24.7%2B-2f6f4f)](https://nodejs.org) [![Article](https://img.shields.io/badge/article-fullstack.school-2f6f4f)](https://fullstack.school/pg-boss-crashed-worker/) [![Open in Codespaces](https://img.shields.io/badge/open_in-Codespaces-24292f?logo=github&logoColor=white)](https://codespaces.new/fullstack-school/pg-boss-crash-recovery)

Kills a pg-boss 12 worker with SIGKILL mid-job and times how long the job takes to run again under four queue settings, then tests the double charge and `stop()` on SIGTERM.

<!-- run -->
```console
$ npm test
✔ a SIGKILLed worker leaves its job active, even with a supervise pass every second
✔ once expireInSeconds passes, the supervise pass fails it into retry and it runs again, charging twice
✔ heartbeatSeconds: 10 brings it back after about 10 s while expireInSeconds stays 900
✔ with the job id as the idempotency key, the retry runs but the order is charged once
✔ no crash at all: a handler slower than expireInSeconds is timed out on every attempt, charging three times
✔ with heartbeatSeconds: 10, a live 15-second handler keeps its job and runs once
✔ SIGTERM with no handler: Node exits at once and the job stays active like a crash
✔ SIGTERM calling boss.stop({ timeout: 2000 }): the job is failed at the timeout and runs again
✔ a stop() timeout longer than the time to SIGKILL: the kill wins and the job stays active
ℹ tests 9
ℹ pass 9
ℹ fail 0
```

## What it shows

The timed runs on GitHub's ubuntu-24.04 runner go here once `npm run bench` has run there ([`bench.yml`](.github/workflows/bench.yml)).

The article is [A crashed pg-boss worker holds its job for 15 minutes](https://fullstack.school/pg-boss-crashed-worker/).

## Run it

Needs Node 24.7 or later. No Docker: the tests start an embedded Postgres 19 in a temporary folder (or use `DATABASE_URL`).

```bash
git clone https://github.com/fullstack-school/pg-boss-crash-recovery.git && cd pg-boss-crash-recovery
npm install
npm test                          # nine tests, about 40 seconds
RUN_ONLY=fast npm run bench       # the settings without a 15-minute wait, about 3 minutes
npm run bench                     # every setting, 5 crashes each, about 17 minutes
```

## Use it in your project

Set a heartbeat on the queue and check it more often than once a minute, keep `expireInSeconds` as the cap for the longest real run, and use the job's id as the idempotency key for anything the handler can't undo:

<!-- include: src/settings.ts#settings -->
```ts
export const settings: Setting[] = [
  // expireInSeconds 900, no heartbeat, a supervise pass every 60 s
  { name: 'defaults', boss: {}, queue: {} },
  // a hard cap close to the job's real length
  { name: 'expireInSeconds: 60', boss: {}, queue: { expireInSeconds: 60 } },
  // the worker writes heartbeat_on every 5 s; 10 s without one fails the job
  { name: 'heartbeatSeconds: 10', boss: {}, queue: { heartbeatSeconds: 10 } },
  // the same heartbeat, checked every 10 s instead of every 60 s
  {
    name: 'heartbeatSeconds: 10, supervise every 10 s',
    boss: { superviseIntervalSeconds: 10, monitorIntervalSeconds: 10 },
    queue: { heartbeatSeconds: 10 },
  },
];
```

<!-- include: src/app.ts#chargeOrderOnce -->
```ts
export async function chargeOrderOnce(db: pg.Pool, job: Job<ChargeOrder>): Promise<void> {
  const { orderId, amountCents, workMs } = job.data;
  await db.query(
    `INSERT INTO charges (order_id, amount_cents, idempotency_key) VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [orderId, amountCents, `charge-order-${job.id}`],
  );
  await sleep(workMs, undefined, { signal: job.signal });
}
```

Call `stop()` on SIGTERM with a timeout shorter than the time your platform waits before SIGKILL:

<!-- include: src/worker.ts#sigterm -->
```ts
process.on('SIGTERM', async () => {
  // Waits up to `timeout` ms for running handlers, then fails their jobs so they retry now.
  // Keep it under the time your platform waits before SIGKILL (Kubernetes: 30 s by default).
  await boss.stop({ timeout });
  process.exit(0);
});
```

## How it works

| File | What it does |
|---|---|
| [`src/settings.ts`](src/settings.ts) | The four settings the bench compares |
| [`src/app.ts`](src/app.ts) | The job's handler: a charge (a table standing in for a payment provider), then a slow step; and the same handler with an idempotency key |
| [`src/worker.ts`](src/worker.ts) | The worker process the tests kill; with `stopTimeoutMs` it calls `boss.stop()` on SIGTERM |
| [`src/harness.ts`](src/harness.ts) | Starts a worker, waits until it has charged, kills it, and times the survivor's rerun: the other replica, running all along, which supervises and works the retry |
| [`src/postgres.ts`](src/postgres.ts) | An embedded Postgres per test file, or `DATABASE_URL` |
| [`bench/recovery.ts`](bench/recovery.ts) | Every setting in its own schema, all at once, each crash at a random point in the supervise cycle; writes [`results/recovery.json`](results/recovery.json) |

<!-- include: src/harness.ts#crash -->
```ts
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
```

## What the tests prove

- A SIGKILLed worker's job stays `active`, even with a supervise pass every second: nothing in pg-boss knows the process died.
- Once `expireInSeconds` passes, the next supervise pass fails the job into `retry` and the survivor runs it again with the same job id, so the order is charged twice.
- With `heartbeatSeconds: 10` the job came back after about 10 seconds while its `expireInSeconds` was still 900.
- With the job id as the idempotency key, the retry runs and the order is charged once.
- With no crash, a handler slower than `expireInSeconds` is timed out by its own worker on every attempt: three runs, three charges, then `failed`.
- With `heartbeatSeconds: 10`, a 15-second handler on a live worker keeps its job and runs once.
- SIGTERM with no handler ends Node at once and leaves the job `active`, the same as a crash.
- SIGTERM calling `boss.stop({ timeout: 2000 })` fails the job when the timeout ends, aborts `job.signal`, and the survivor runs it about 2 seconds later.
- A `stop()` timeout longer than the time to SIGKILL loses: the kill lands first and the job stays `active`.

## Limits

The survivor starts working the queue right after the kill, so its 2-second poll is in step with the kill; in production that adds 0 to 2 seconds at random. The worker and Postgres share one machine, so there is no network between them. A crash here is one worker with one job; a fleet that dies with thousands of active jobs is failed in batches, which this doesn't time. Every number is pg-boss 12.42.1 on Postgres 19; check them again after an upgrade.

MIT licence. Questions and corrections: [open an issue](https://github.com/fullstack-school/pg-boss-crash-recovery/issues).
