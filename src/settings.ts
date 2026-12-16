import type { ConstructorOptions, QueueOptions } from 'pg-boss';

export type Setting = {
  name: string;
  boss: ConstructorOptions; // options for new PgBoss()
  queue: QueueOptions; // options for createQueue()
};

// #region settings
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
// #endregion
