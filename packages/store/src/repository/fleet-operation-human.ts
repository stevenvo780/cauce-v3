import type { DatabaseClient } from '../db.js';
import { COMPANY_ID_PATTERN } from '../company-authority.js';
import { assertFleetAuthority } from './fleet-operation-authority.js';
import { FleetOperationError, type FleetOperationRow } from './fleet-operation-contracts.js';
import { assertHostMaintenanceAuthority, isMaintenanceOperation, loadMaintenanceOrigin } from './fleet-operation-maintenance.js';
import { HOST_REBOOT_ACTOR, assertHostRebootOperation, loadHostRebootOrigin } from './fleet-operation-host-reboot.js';

export async function assertFleetHumanAuthority(
  client: DatabaseClient, tenant: string, alias: string, subject?: string, control = true,
): Promise<void> {
  if (subject === undefined) return;
  const match = /^console:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u.exec(subject);
  if (!match) throw new FleetOperationError('forbidden', 'fleet human authority is unavailable');
  const account = (await client.query<{ active: boolean; role: string; tenant_id: string; alias: string }>(
    'SELECT active,role,tenant_id,alias FROM console_users WHERE id=$1::uuid FOR SHARE', [match[1]])).rows[0];
  if (!account?.active || (control && account.role !== 'operator') || account.tenant_id !== tenant || account.alias !== alias) {
    throw new FleetOperationError('forbidden', 'fleet human authority is unavailable');
  }
  const membership = (await client.query<{ enabled: boolean; revoked_at: Date | null; actor_alias: string; permissions: string[] }>(
    `SELECT enabled,revoked_at,actor_alias,permissions FROM human_tenant_memberships
      WHERE human_id=$1::uuid AND tenant_id=$2 FOR SHARE`, [match[1], tenant])).rows[0];
  if (!membership || !membership.enabled || membership.revoked_at !== null || membership.actor_alias !== alias
      || !membership.permissions.includes(control ? 'control' : 'read')) {
    throw new FleetOperationError('forbidden', 'fleet human membership authority is unavailable');
  }
}

export async function loadFleetOrigin(client: DatabaseClient, row: FleetOperationRow): Promise<FleetOperationRow> {
  const queued = (await client.query<{ metadata: Record<string, unknown> }>(
    `SELECT metadata FROM fleet_operation_events WHERE operation_id=$1 AND event='queued' ORDER BY id LIMIT 1`, [row.id])).rows[0];
  if (queued && Object.hasOwn(queued.metadata, 'actor_subject')) {
    const subject = queued.metadata.actor_subject;
    if (typeof subject !== 'string' || subject.length < 1 || subject.length > 256) {
      throw new FleetOperationError('forbidden', 'fleet operation human provenance is invalid');
    }
    row.actor_subject = subject;
  } else delete row.actor_subject;
  if (queued && Object.hasOwn(queued.metadata, 'acting_company')) {
    const company = queued.metadata.acting_company;
    if (typeof company !== 'string' || !COMPANY_ID_PATTERN.test(company) || company !== row.company_id) {
      throw new FleetOperationError('forbidden', 'fleet operation company provenance is invalid');
    }
    row.acting_company = company;
  } else delete row.acting_company;
  loadMaintenanceOrigin(row, queued?.metadata);
  loadHostRebootOrigin(row, queued?.metadata);
  return row;
}

/** Every step re-resolves the authority of the origin: a revoked owner or administrator stops its queued work.
 * `restoringCompensation` is only for the settled operation of an original runtime whose pending compensation restores it. */
export async function assertFleetOperationAuthority(client: DatabaseClient, row: FleetOperationRow,
  options: { restoringCompensation?: boolean; cancellingHostReboot?: boolean } = {}): Promise<void> {
  await loadFleetOrigin(client, row);
  if (isMaintenanceOperation(row)) return assertHostMaintenanceAuthority(client, row, false, false, options.restoringCompensation === true);
  if (row.actor_subject === HOST_REBOOT_ACTOR) return assertHostRebootOperation(client, row, options.cancellingHostReboot === true);
  await assertFleetHumanAuthority(client, row.actor_tenant, row.actor_alias, row.actor_subject);
  const authority = await assertFleetAuthority(client, row.actor_tenant, row.actor_alias, row.target, true, row.actor_subject, row.acting_company);
  if (authority.actingCompany !== row.company_id) throw new FleetOperationError('forbidden', 'fleet operation company authority changed');
}
