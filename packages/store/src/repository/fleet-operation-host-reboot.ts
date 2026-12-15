import { z } from 'zod';
import { BootIdSchema, sha256Hex, type FleetOperationRequest } from '@cauce/protocol';
import type { DatabaseClient } from '../db.js';
import { HostId } from '../host-enrollment-contracts.js';
import { hostRebootPlanExpired, type HostRebootPlan } from '../host-reboot-report.js';
import { FleetOperationError, type FleetOperationRow } from './fleet-operation-contracts.js';

export const HOST_REBOOT_ACTOR = 'system:host-reboot';
export const HOST_REBOOT_ALIAS = 'host-reboot';
const Origin = z.object({ company_id: HostId, host_id: HostId, enrollment_id: z.uuid(), boot_id: BootIdSchema }).strict();
export type HostRebootOrigin = z.infer<typeof Origin>;
const origins = new WeakMap<FleetOperationRow, HostRebootOrigin>();

export function hostRebootKey(origin: HostRebootOrigin, alias: string): string {
  return `reboot:${origin.host_id}:${origin.boot_id}:${alias}`;
}

export function hostRebootStorageKey(key: string): string {
  return key.length <= 128 ? key : `reboot:${sha256Hex(key)}`;
}

function denied(): never {
  throw new FleetOperationError('forbidden', 'fleet host reboot authority is unavailable');
}

export function loadHostRebootOrigin(row: FleetOperationRow, metadata?: Record<string, unknown>): void {
  origins.delete(row);
  if (row.actor_subject !== HOST_REBOOT_ACTOR) {
    if (metadata && Object.hasOwn(metadata, 'host_reboot')) denied();
    return;
  }
  const origin = Origin.safeParse(metadata?.host_reboot);
  if (!origin.success || row.kind !== 'start' || row.request.kind !== 'start' || row.target.resource !== 'agent'
      || row.actor_alias !== HOST_REBOOT_ALIAS || row.actor_tenant !== row.target.tenant_id
      || row.company_id !== origin.data.company_id || row.acting_company !== row.company_id
      || row.request.idempotency_key !== hostRebootKey(origin.data, row.target.alias)
      || row.request.expected_revision !== Number(row.expected_revision)
      || sha256Hex(row.target) !== sha256Hex(row.request.target) || sha256Hex(row.request) !== row.request_hash) denied();
  origins.set(row, origin.data);
}

const activeBootPlacement = `FROM agents agent JOIN tenants tenant ON tenant.id=agent.tenant_id
  JOIN fleet_hosts host ON host.host_id=agent.host_id AND host.company_id=tenant.company_id
  JOIN fleet_host_identities identity ON identity.host_id=host.host_id AND identity.company_id=host.company_id
  JOIN fleet_host_enrollments enrollment ON enrollment.id=identity.enrollment_id
  JOIN companies company ON company.id=tenant.company_id
  WHERE agent.tenant_id=$1 AND agent.alias=$2 AND host.company_id=$3 AND host.host_id=$4
    AND identity.enrollment_id=$5 AND identity.report->>'boot_id'=$6
    AND identity.capabilities->>'boot_id'=$6 AND identity.capabilities->'reboot_start'='true'::jsonb
    AND identity.enabled AND host.enabled AND company.enabled AND company.retired_at IS NULL
    AND enrollment.state='enrolled' AND agent.retired_at IS NULL AND agent.purged_at IS NULL`;

export async function assertHostRebootSubmission(client: DatabaseClient, origin: HostRebootOrigin, request: FleetOperationRequest,
  tenant: string, alias: string, subject?: string): Promise<void> {
  if (!Origin.safeParse(origin).success || request.kind !== 'start' || tenant !== request.target.tenant_id
      || alias !== HOST_REBOOT_ALIAS || subject !== HOST_REBOOT_ACTOR
      || request.idempotency_key !== hostRebootKey(origin, request.target.alias)) denied();
  const active = (await client.query<{ reboot: HostRebootPlan; now: Date }>(`SELECT identity.report->'reboot' AS reboot,
    clock_timestamp() AS now ${activeBootPlacement} AND identity.report ? 'reboot'
    AND identity.capabilities_seen_at>clock_timestamp()-interval '120 seconds'
    AND agent.enabled AND agent.lifecycle_state IN ('ready','verifying')
    AND NOT EXISTS (SELECT 1 FROM connection_leases WHERE tenant_id=$1 AND alias=$2 AND lease_until>clock_timestamp())`,
  [tenant, request.target.alias, origin.company_id, origin.host_id, origin.enrollment_id, origin.boot_id])).rows[0];
  if (!active || hostRebootPlanExpired(active.reboot, active.now)) denied();
}

export async function assertHostRebootOperation(client: DatabaseClient, row: FleetOperationRow, allowStale: boolean): Promise<void> {
  const origin = origins.get(row);
  if (!origin || row.target.resource !== 'agent') denied();
  if (allowStale || row.cancel_requested) return;
  const active = await client.query(`SELECT 1 ${activeBootPlacement}`,
    [row.target.tenant_id, row.target.alias, origin.company_id, origin.host_id, origin.enrollment_id, origin.boot_id]);
  if (active.rowCount !== 1) denied();
}

export async function lockHostRebootConnection(client: DatabaseClient, row: FleetOperationRow): Promise<void> {
  if (row.actor_subject !== HOST_REBOOT_ACTOR || row.target.resource !== 'agent') return;
  const { tenant_id, alias } = row.target;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`connection-lease:${tenant_id}:${alias}`]);
  const agent = (await client.query<{ eligible: boolean }>(`SELECT enabled AND lifecycle_state IN ('ready','verifying') AS eligible
    FROM agents WHERE tenant_id=$1 AND alias=$2`, [tenant_id, alias])).rows[0];
  const lease = (await client.query<{ live: boolean }>(`SELECT lease_until>clock_timestamp() AS live FROM connection_leases
    WHERE tenant_id=$1 AND alias=$2 FOR UPDATE`, [tenant_id, alias])).rows[0];
  if (!agent?.eligible || lease?.live) throw new FleetOperationError('conflict', 'host reboot target no longer needs a start');
}
