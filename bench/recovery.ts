// SIGKILL a worker mid-job under each setting, CRASHES times each, all at once on one Postgres, and
// print how long each job took to run again. Each crash starts at a random point in the survivor's
// supervise cycle, as it would in production. RUN_ONLY=fast skips the two 15-minute settings.
import fs from 'node:fs';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import {
  closeSite,
  crashAndTime,
  openSite,
  type Site,
  startJob,
  survivorWorks,
  waitForRerun,
} from '../src/harness.ts';
import { startPostgres } from '../src/postgres.ts';
import { type Setting, settings } from '../src/settings.ts';

const crashes = Number(process.env.CRASHES ?? 5);
const fastOnly = process.env.RUN_ONLY === 'fast';
const limitMs = 20 * 60_000;

type Row = { setting: string; how: string; seconds: number[] };

async function sigtermStop(site: Site, queue: string, orderId: number) {
  const { worker, jobId } = await startJob(
    site,
    queue,
    { orderId, amountCents: 4900, workMs: 600_000 },
    { stopTimeoutMs: 30_000 }, // stop()'s default
  );
  worker.child.kill('SIGTERM');
  const termAt = Date.now();
  await survivorWorks(site, queue);
  const rerunAt = await waitForRerun(site, jobId, limitMs);
  return { jobId, seconds: (rerunAt - termAt) / 1000 };
}

async function measure(
  setting: Setting,
  schema: string,
  how: 'SIGKILL' | 'SIGTERM, stop()',
): Promise<Row> {
  const site = await openSite(db.url, schema, setting);
  const seconds = await Promise.all(
    Array.from({ length: crashes }, async (_, i) => {
      await sleep(Math.random() * 60_000);
      const queue = `orders_${i}`;
      const r =
        how === 'SIGKILL'
          ? await crashAndTime(site, queue, i, limitMs)
          : await sigtermStop(site, queue, i);
      process.stderr.write(`${setting.name} (${how}) crash ${i + 1}: ${r.seconds.toFixed(1)} s\n`);
      return r.seconds;
    }),
  );
  await closeSite(site);
  return { setting: setting.name, how, seconds };
}

const db = await startPostgres();
const client = new pg.Client({ connectionString: db.url });
await client.connect();
const postgres = (await client.query('SHOW server_version')).rows[0].server_version;
await client.end();

const started = new Date();
const plans: Promise<Row>[] = settings
  .filter((s) => !fastOnly || s.queue.expireInSeconds !== undefined || s.queue.heartbeatSeconds)
  .map((s, i) => measure(s, `s${i}`, 'SIGKILL'));
plans.push(measure(settings[0], 'term', 'SIGTERM, stop()'));
const rows = await Promise.all(plans);
await db.stop();

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pkg = JSON.parse(
  fs.readFileSync(new URL('../node_modules/pg-boss/package.json', import.meta.url), 'utf8'),
);
const machine = {
  date: started.toISOString(),
  cpu: os.cpus()[0]?.model.trim(),
  cpus: os.cpus().length,
  os: `${os.type()} ${os.release()}`,
  runnerImage: process.env.ImageVersion ?? null,
  node: process.version,
  postgres,
  pgBoss: pkg.version,
  crashes,
};

console.log(
  `${'setting'.padEnd(46)}${'median s'.padStart(10)}${'min s'.padStart(9)}${'max s'.padStart(9)}`,
);
for (const r of rows) {
  const label = r.how === 'SIGKILL' ? r.setting : `defaults, SIGTERM + stop() (30 s timeout)`;
  const f = (x: number) => x.toFixed(1).padStart(9);
  console.log(
    `${label.padEnd(46)}${median(r.seconds).toFixed(1).padStart(10)}${f(Math.min(...r.seconds))}${f(Math.max(...r.seconds))}`,
  );
}
console.log(
  `${crashes} crashes each · ${machine.cpu}, ${machine.cpus} CPUs · Node ${machine.node} · Postgres ${postgres} · pg-boss ${machine.pgBoss}`,
);
fs.mkdirSync(new URL('../results/', import.meta.url), { recursive: true });
fs.writeFileSync(
  new URL('../results/recovery.json', import.meta.url),
  `${JSON.stringify({ machine, rows: rows.map((r) => ({ ...r, median: median(r.seconds) })) }, null, 2)}\n`,
);
