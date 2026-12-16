// The app side of the job: an order to charge. The charges table stands in for a payment
// provider, so a test can count how many times a customer paid.

import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Job } from 'pg-boss';

export type ChargeOrder = { orderId: number; amountCents: number; workMs: number };

export async function setUpApp(db: pg.Pool): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS runs (
      job_id uuid NOT NULL,
      attempt int NOT NULL,
      pid int NOT NULL,
      started_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE TABLE IF NOT EXISTS charges (
      id serial PRIMARY KEY,
      order_id int NOT NULL,
      amount_cents int NOT NULL,
      idempotency_key text UNIQUE
    );`);
}

// The handler as it is usually written: charge, then the slow part (a receipt PDF, an email).
// #region chargeOrder
export async function chargeOrder(db: pg.Pool, job: Job<ChargeOrder>): Promise<void> {
  const { orderId, amountCents, workMs } = job.data;
  await db.query('INSERT INTO charges (order_id, amount_cents) VALUES ($1, $2)', [
    orderId,
    amountCents,
  ]);
  await sleep(workMs, undefined, { signal: job.signal }); // the slow part
}
// #endregion

// The same handler with the job's id as the idempotency key: a retry of the same job
// finds the charge already there. With Stripe, pass the same key in the Idempotency-Key header.
// #region chargeOrderOnce
export async function chargeOrderOnce(db: pg.Pool, job: Job<ChargeOrder>): Promise<void> {
  const { orderId, amountCents, workMs } = job.data;
  await db.query(
    `INSERT INTO charges (order_id, amount_cents, idempotency_key) VALUES ($1, $2, $3)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [orderId, amountCents, `charge-order-${job.id}`],
  );
  await sleep(workMs, undefined, { signal: job.signal });
}
// #endregion

export async function recordRun(db: pg.Pool, job: Job<unknown>): Promise<void> {
  await db.query('INSERT INTO runs (job_id, attempt, pid) VALUES ($1, $2, $3)', [
    job.id,
    job.retryCount,
    process.pid,
  ]);
}
