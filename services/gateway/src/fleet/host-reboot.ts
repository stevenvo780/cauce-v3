import { FleetHostIdSchema, type FleetOperationRequest } from '@cauce/protocol';
import { FLEET_MAINTENANCE_DEFERRED, FleetOperationError, HOST_REBOOT_ACTOR, HOST_REBOOT_ALIAS, hostRebootKey, hostRebootPlanExpired, lockFleetRevision, nextHostRebootAgent, recordHostRebootAttempt, withTransaction,
  type DatabaseClient, type DatabasePool, type HostRebootAgent, type HostRebootOrigin, type HostRebootPlan } from '@cauce/store';

type SubmitStart = (client: DatabaseClient, origin: HostRebootOrigin, request: FleetOperationRequest) => Promise<void>;
type RebootHost = HostRebootOrigin & { reboot: HostRebootPlan; now: Date };

const readyHost = `FROM fleet_host_identities identity
  JOIN fleet_hosts host ON host.host_id=identity.host_id AND host.company_id=identity.company_id
  WHERE identity.enabled AND host.enabled AND host.controller_status='reachable'
    AND identity.last_seen_at>now()-interval '120 seconds'
    AND identity.capabilities_seen_at>now()-interval '120 seconds'
    AND identity.report ? 'reboot' AND identity.report->>'boot_id'=identity.capabilities->>'boot_id'
    AND identity.capabilities->>'fleet_executor'='true'
    AND identity.capabilities->'reboot_start'='true'::jsonb
    AND jsonb_array_length(COALESCE(identity.capabilities->'templates','[]'::jsonb))>0`;

export function hostRebootHosts(environment: NodeJS.ProcessEnv): readonly string[] {
  const setting = environment.CAUCE_FLEET_HOST_REBOOT_ENABLED;
  if (setting !== undefined && setting !== '0' && setting !== '1') throw new Error('Invalid fleet host reboot setting');
  const hosts = environment.CAUCE_FLEET_HOST_REBOOT_HOSTS?.trim();
  if (setting !== '1' || !hosts) return [];
  const allowed = hosts.split(',').map(host => host.trim());
  if (allowed.some(host => !FleetHostIdSchema.safeParse(host).success)) throw new Error('Invalid fleet host reboot hosts');
  return [...new Set(allowed)];
}

export async function cancelDisabledHostReboots(pool: DatabasePool, allowedHosts: readonly string[]): Promise<void> {
  await withTransaction(pool, async client => {
    await lockFleetRevision(client);
    await client.query(`WITH cancelled AS (
      UPDATE fleet_operations operation SET status='cancelled',cancel_requested=true,version=operation.version+1,
        epoch=epoch+1,worker_id=NULL,claim_token=NULL,lease_expires_at=NULL,updated_at=clock_timestamp(),
        error='{"code":"CANCELLED","retryable":false}'
      FROM fleet_operation_events queued
      WHERE queued.operation_id=operation.id AND queued.version=0 AND queued.event='queued'
        AND queued.metadata->>'actor_subject'=$2 AND operation.kind='start' AND operation.actor_alias=$3
        AND operation.status IN ('queued','running','cancelling','failed') AND operation.desired_revision IS NULL
        AND NOT COALESCE(queued.metadata#>>'{host_reboot,host_id}'=ANY($1::text[]),false)
      RETURNING operation.id,operation.version,queued.metadata#>>'{host_reboot,host_id}' AS host_id
    ) INSERT INTO fleet_operation_events(operation_id,version,event,metadata)
      SELECT id,version,'cancelled',jsonb_build_object('reason','host_reboot_disabled','host_id',host_id) FROM cancelled`,
    [allowedHosts, HOST_REBOOT_ACTOR, HOST_REBOOT_ALIAS]);
  });
}

export function createHostRebootReconciler(pool: DatabasePool, allowedHosts: readonly string[], submitStart: SubmitStart): () => Promise<void> {
  return async () => {
    const hosts = await pool.query<{ host_id: string }>(`SELECT identity.host_id ${readyHost}
      AND identity.host_id=ANY($1::text[]) ORDER BY identity.host_id`, [allowedHosts]);
    for (const { host_id } of hosts.rows) await withTransaction(pool, async client => {
      await lockFleetRevision(client);
      const host = (await client.query<RebootHost>(`SELECT identity.host_id,identity.company_id,identity.enrollment_id,
        identity.report->>'boot_id' AS boot_id,identity.report->'reboot' AS reboot,clock_timestamp() AS now
        ${readyHost} AND identity.host_id=$1
        FOR NO KEY UPDATE OF identity SKIP LOCKED FOR SHARE OF host SKIP LOCKED`, [host_id])).rows[0];
      if (host) await reconcileBoot(client, host, submitStart);
    });
  };
}

async function discardRebootPlan(client: DatabaseClient, hostId: string): Promise<void> {
  await client.query("UPDATE fleet_host_identities SET report=report-'reboot' WHERE host_id=$1", [hostId]);
}

async function reconcileBoot(client: DatabaseClient, { reboot, now, ...origin }: RebootHost, submitStart: SubmitStart): Promise<void> {
  if (hostRebootPlanExpired(reboot, now)) return discardRebootPlan(client, origin.host_id);
  if (reboot.next_at !== undefined && now.getTime() < Date.parse(reboot.next_at)) return;
  // Prepare and settle advance the company revision, so only enqueue once earlier work has left the queue.
  if ((await client.query(`SELECT 1 FROM fleet_operations operation WHERE company_id=$1
    AND (status IN ('running','cancelling') OR (status='queued' AND (cancel_requested OR NOT ${FLEET_MAINTENANCE_DEFERRED}))) LIMIT 1`,
    [origin.company_id])).rowCount) return;
  const candidates = await client.query<HostRebootAgent>(`SELECT agent.tenant_id,agent.alias,
      (agent.enabled AND agent.lifecycle_state IN ('ready','verifying') AND agent.retired_at IS NULL AND agent.purged_at IS NULL
        AND agent.runtime_key IS NOT NULL AND agent.runtime_mode IS NOT NULL AND agent.updated_at<=$3::timestamptz) AS eligible,
      COALESCE(lease.lease_until>clock_timestamp(),false) AS live_lease,
      COALESCE(lease.last_heartbeat_at>=$3::timestamptz,false) AS seen_since_boot,
      EXISTS (SELECT 1 FROM fleet_operations operation WHERE operation.company_id=$1
        AND operation.status NOT IN ('cancelled','succeeded') AND operation.target->>'resource'='agent'
        AND operation.target->>'tenant_id'=agent.tenant_id AND operation.target->>'alias'=agent.alias) AS open_operation
    FROM agents agent JOIN tenants tenant ON tenant.id=agent.tenant_id
    LEFT JOIN connection_leases lease ON lease.tenant_id=agent.tenant_id AND lease.alias=agent.alias
    WHERE tenant.company_id=$1 AND tenant.enabled AND tenant.retired_at IS NULL AND tenant.purged_at IS NULL
      AND agent.host_id=$2 ORDER BY agent.tenant_id,agent.alias`, [origin.company_id, origin.host_id, reboot.detected_at]);
  const decision = nextHostRebootAgent(reboot, candidates.rows, now);
  if ('done' in decision) {
    if (decision.done) await discardRebootPlan(client, origin.host_id);
    return;
  }
  const { tenant_id, alias } = decision.target;
  const request: FleetOperationRequest = { kind: 'start', target: { resource: 'agent', tenant_id, alias }, parameters: {},
    expected_revision: await lockFleetRevision(client, undefined, origin.company_id), idempotency_key: hostRebootKey(origin, alias) };
  await client.query('SAVEPOINT host_reboot_start');
  try { await submitStart(client, origin, request); }
  catch (error) {
    if (!(error instanceof FleetOperationError)) throw error;
    await client.query('ROLLBACK TO SAVEPOINT host_reboot_start');
    await client.query(`INSERT INTO audit_events(tenant_id,actor_alias,action,decision,company_id,metadata)
      VALUES($1,'host-reboot','fleet_host.reboot.start','deny',$2,$3::jsonb)`,
    [tenant_id, origin.company_id, JSON.stringify({ ...origin, alias, code: error.code })]);
  }
  await client.query('RELEASE SAVEPOINT host_reboot_start');
  const completed = (await client.query<{ now: Date }>('SELECT clock_timestamp() AS now')).rows[0];
  if (completed === undefined) throw new Error('Fleet host reboot clock is unavailable');
  await client.query(`UPDATE fleet_host_identities SET report=jsonb_set(report,'{reboot}',$2::jsonb) WHERE host_id=$1`,
    [origin.host_id, JSON.stringify(recordHostRebootAttempt(reboot, decision.target, completed.now))]);
}

export function startHostRebootReconciler(reconcile: () => Promise<void>, onError: (message: string) => void): () => Promise<void> {
  let active: Promise<void> | undefined;
  const tick = () => {
    active ??= reconcile().catch(() => { onError('Fleet host reboot reconciliation failed'); }).finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, 5_000);
  timer.unref();
  tick();
  return async () => { clearInterval(timer); await active; };
}
