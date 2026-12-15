import { sign } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, describe, expect, it } from 'vitest';
import type { FleetCapability, FleetOperationRequest } from '@cauce/protocol';
import { FleetOperationsRepository, hostRequestMessage, type DatabasePool, type FleetOperationClaim, type RegisteredCompany } from '@cauce/store';
import { preparePostgresSuite } from '../../../../packages/store/test/postgres-suite.js';
import { startTestCaseDatabase, startTestDatabase, type TestDatabase } from '../../../../tests/helpers/postgres.js';
import { PasswordAuthProvider } from '../password-auth.js';
import { buildGateway } from '../app.js';
import { MemoryConsoleUserStore } from '../test-support/console-users.js';
import { registerHostEnrollmentRoutes } from '../console/host-enrollment.routes.js';
import { configuredFleetGateway } from './gateway-config.js';
import { HostCapabilityRegistry } from './host-channel.capabilities.js';
import { channelCapabilities, channelCompany, channelHost, channelPacket, channelPost, type ChannelHost } from './host-channel.fixtures.js';
import { registerHostChannelRoutes } from './host-channel.routes.js';
import { cancelDisabledHostReboots } from './host-reboot.js';

let database: TestDatabase | undefined;
preparePostgresSuite(import.meta.url, async () => { database = await startTestDatabase(); }, 120_000);
afterAll(async () => { if (database) { await database.pool.end(); await database.container.stop(); } });
const oldBoot = 'c34ed7dc-4abd-44eb-95b0-03f7eb80191b';
const newBoot = '55027d62-ccb6-4be1-aa48-6ca0fc93d267';

async function beat(app: FastifyInstance, host: ChannelHost, boot_id: string, issuedAt = Date.now(), version = 'test'): Promise<void> {
  const path = `/v3/fleet/hosts/${host.host_id}/heartbeat`;
  const packet = channelPacket(host, { cli_version: version, platform: 'linux', docker_version: null, status: 'reachable', boot_id });
  packet.issued_at = issuedAt;
  packet.proof = sign(null, Buffer.from(hostRequestMessage('POST', path, packet)), host.keys.privateKey).toString('base64');
  expect((await app.inject({ method: 'POST', url: path, payload: packet })).statusCode).toBe(200);
}

async function addAgent(pool: DatabasePool, company: RegisteredCompany, host: ChannelHost, alias: string,
  lifecycle = 'ready', retired = false): Promise<void> {
  await pool.query("INSERT INTO memberships(tenant_id,room_id,alias,role) VALUES($1,'office',$2,'agent')", [company.hub.id, alias]);
  await pool.query(`INSERT INTO agents(tenant_id,alias,company_id,runtime_key,harness_id,host_id,runtime_mode,container_name,runtime_user,
    home_directory,state_directory,systemd_user,primary_room_id,primary_account_id,enabled,lifecycle_state,retired_at)
    VALUES($1,$2,$3,$2,'codex',$4,'container',$2,'dev','/home/dev',$5,'stev','office',$6,$7,$8,CASE WHEN $9 THEN now() END)`,
  [company.hub.id, alias, company.company.id, host.host_id, `/home/dev/.cauce/${alias}`, `${company.company.id}-account`,
    lifecycle !== 'draft' && !retired, lifecycle, retired]);
}

describe('host boot reconciliation with signed executor and PostgreSQL', () => {
  it('discards a deferred plan after 30 minutes and never rearms it on the same boot', async () => {
    if (database === undefined) throw new Error('missing test database');
    const { pool, adminPool, close } = await startTestCaseDatabase(database);
    const app = Fastify();
    try {
      const company = await channelCompany(pool, 'expired-boot');
      const host = await channelHost(pool, company);
      registerHostEnrollmentRoutes(app, new PasswordAuthProvider({ users: new MemoryConsoleUserStore(), signingKey: Buffer.alloc(32, 7) }),
        pool, [], undefined, [host.host_id]);
      registerHostChannelRoutes(app, pool);
      await addAgent(pool, company, host, 'expired-agent');
      await beat(app, host, oldBoot);
      await beat(app, host, newBoot);
      expect((await channelPost(app, host, { ...channelCapabilities(), boot_id: newBoot, reboot_start: true })).statusCode).toBe(200);
      await adminPool.query("UPDATE agents SET updated_at=now()-interval '1 hour' WHERE tenant_id=$1", [company.hub.id]);
      await adminPool.query(`UPDATE fleet_host_identities SET report=jsonb_set(report,'{reboot}',jsonb_build_object(
        'detected_at',clock_timestamp()-interval '31 minutes','next_at',clock_timestamp()+interval '1 minute','attempted','[]'::jsonb))
        WHERE host_id=$1`, [host.host_id]);
      const { reconcileFleetHostReboots: reconcile } = await configuredFleetGateway(pool, { available: false, actions: [], placements: [] },
        { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1', CAUCE_FLEET_HOST_REBOOT_HOSTS: host.host_id },
        { hostCapabilityRegistry: new HostCapabilityRegistry(pool) });
      if (reconcile === undefined) throw new Error('missing reboot reconciler');
      for (const check of ['expired', 'next heartbeat']) {
        await reconcile();
        expect((await adminPool.query("SELECT report ? 'reboot' AS pending FROM fleet_host_identities WHERE host_id=$1", [host.host_id])).rows,
          check).toEqual([{ pending: false }]);
        expect((await adminPool.query("SELECT 1 FROM fleet_operations WHERE company_id=$1 AND kind='start'", [company.company.id])).rowCount)
          .toBe(0);
        await beat(app, host, newBoot);
      }
    } finally { await app.close(); await close(); }
  });

  it('refreshes presence and ordinary report fields on an older heartbeat when recovery is disabled', async () => {
    if (database === undefined) throw new Error('missing test database');
    const { pool, adminPool, close } = await startTestCaseDatabase(database);
    const app = Fastify();
    const auth = new PasswordAuthProvider({ users: new MemoryConsoleUserStore(), signingKey: Buffer.alloc(32, 7) });
    registerHostEnrollmentRoutes(app, auth, pool, []);
    try {
      const company = await channelCompany(pool, 'stale-beat');
      const host = await channelHost(pool, company);
      const issuedAt = Date.now();
      await beat(app, host, newBoot, issuedAt);
      await adminPool.query("UPDATE fleet_host_identities SET last_seen_at=now()-interval '1 day' WHERE host_id=$1", [host.host_id]);
      await adminPool.query("UPDATE fleet_hosts SET controller_status='unreachable',controller_seen_at=now()-interval '1 day' WHERE host_id=$1", [host.host_id]);
      await beat(app, host, oldBoot, issuedAt - 1_000, 'older-version');
      const presence = await adminPool.query(`SELECT identity.report,host.controller_status,
        identity.last_seen_at>now()-interval '1 minute' AS host_fresh,
        host.controller_seen_at>now()-interval '1 minute' AS controller_fresh
        FROM fleet_host_identities identity JOIN fleet_hosts host USING(host_id) WHERE host_id=$1`, [host.host_id]);
      expect(presence.rows).toEqual([{ controller_status: 'reachable', host_fresh: true, controller_fresh: true,
        report: { cli_version: 'older-version', platform: 'linux', docker_version: null, status: 'reachable',
          boot_id: newBoot, boot_report_issued_at: issuedAt } }]);
    } finally { await app.close(); await close(); }
  });

  it('uses the console repository to enqueue, fence and record one attempt per eligible agent with a shared host limit', async () => {
    if (database === undefined) throw new Error('missing test database');
    const { pool, adminPool, close } = await startTestCaseDatabase(database);
    const app = Fastify();
    const auth = new PasswordAuthProvider({ users: new MemoryConsoleUserStore(), signingKey: Buffer.alloc(32, 7) });
    try {
      const company = await channelCompany(pool, 'reboot');
      const host = await channelHost(pool, company);
      const otherHost = await channelHost(pool, company, 'reboot-other');
      registerHostEnrollmentRoutes(app, auth, pool, [], undefined, [host.host_id]);
      registerHostChannelRoutes(app, pool);
      const registry = new HostCapabilityRegistry(pool);
      const options = { hostCapabilityRegistry: registry };
      const unavailable: FleetCapability = { available: false, actions: [], placements: [], reason: 'executor_unconfigured' };
      expect((await configuredFleetGateway(pool, unavailable, {}, options)).reconcileFleetHostReboots).toBeUndefined();
      const { reconcileFleetHostReboots: reconcile } = await configuredFleetGateway(pool, unavailable,
        { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1', CAUCE_FLEET_HOST_REBOOT_HOSTS: host.host_id }, options);
      if (reconcile === undefined) throw new Error('missing reboot reconciler');
      const repository = new FleetOperationsRepository(pool);
      const subject = `console:${company.user.id}`;
      const operations = async () => (await repository.listRecent(company.hub.id, 'owner', 100, subject))
        .filter(operation => operation.kind === 'start');
      const reportCapability = async (boot_id: string, reboot_start?: boolean) => {
        expect((await channelPost(app, host, { ...channelCapabilities(), boot_id,
          ...(reboot_start === undefined ? {} : { reboot_start }) })).statusCode).toBe(200);
      };
      const elapseSpacing = () => adminPool.query(`UPDATE fleet_host_identities SET report=jsonb_set(report,'{reboot,next_at}',
        to_jsonb((clock_timestamp()-interval '1 second')::text)) WHERE host_id=$1`, [host.host_id]);
      for (let index = 0; index < 13; index++) {
        await addAgent(pool, company, host, `z-agent-${String(index).padStart(2, '0')}`, index === 0 ? 'verifying' : 'ready');
      }
      await addAgent(pool, company, host, 'a-stopped', 'draft');
      await addAgent(pool, company, host, 'a-retired', 'retired', true);
      await addAgent(pool, company, otherHost, 'a-other-host');
      await addAgent(pool, company, host, 'a-old-lease');
      await pool.query("UPDATE agents SET model_id='gpt-5' WHERE tenant_id=$1 AND alias IN ('a-other-host','z-agent-02')", [company.hub.id]);
      const maintenance = { resource: 'host_maintenance', action: 'reconcile', release_sha256: 'f'.repeat(64) };
      expect((await channelPost(app, otherHost, maintenance)).json()).toMatchObject({ operations: [{ kind: 'update' }] });
      const maintenanceClaim = (await channelPost(app, otherHost, { resource: 'fleet_operation', action: 'claim' }))
        .json<{ claim: FleetOperationClaim }>().claim;
      const maintenanceFence = { operation_id: maintenanceClaim.operation.id, claim_token: maintenanceClaim.claim_token, epoch: maintenanceClaim.epoch };
      expect((await channelPost(app, otherHost, { resource: 'host_maintenance', action: 'defer', claim: maintenanceFence,
        reason: 'preflight_unavailable' })).json()).toMatchObject({ status: 'queued' });
      await pool.query(`INSERT INTO connection_leases(tenant_id,alias,instance_id,epoch,lease_until)
        VALUES($1,'a-old-lease','prior-boot',1,now()+interval '15 minutes')`, [company.hub.id]);
      await beat(app, host, oldBoot);
      await reportCapability(oldBoot);
      await reconcile();
      expect(await operations()).toHaveLength(0);
      await beat(app, host, newBoot);
      await reconcile();
      expect(await operations()).toHaveLength(0);
      await reportCapability(newBoot);
      await reconcile();
      expect(await operations()).toHaveLength(0);
      await reportCapability(newBoot, false);
      await reconcile();
      expect(await operations()).toHaveLength(0);
      await reportCapability(newBoot, true);
      expect((await channelPost(app, host, maintenance)).json()).toEqual({ operations: [] });
      await Promise.all([reconcile(), reconcile()]);
      const [first] = await operations();
      if (first === undefined) throw new Error('reboot operation missing');
      expect(first).toMatchObject({ kind: 'start', actor: { actor_subject: 'system:host-reboot' }, target: { alias: 'z-agent-00' }, status: 'queued' });
      const key = `reboot:${host.host_id}:${newBoot}:z-agent-00`;
      expect((await pool.query<{ idempotency_key: string }>('SELECT idempotency_key FROM fleet_operations WHERE id=$1', [first.id])).rows)
        .toEqual([{ idempotency_key: key }]);
      const impersonation: FleetOperationRequest = { kind: 'start', target: { resource: 'agent', tenant_id: company.hub.id, alias: 'z-agent-00' },
        parameters: {}, idempotency_key: key, expected_revision: first.expected_revision };
      await expect(repository.enqueue(company.hub.id, 'owner', impersonation, subject)).rejects.toThrow('keys are reserved');
      const claimResponse = await channelPost(app, host, { resource: 'fleet_operation', action: 'claim' });
      expect(claimResponse.statusCode).toBe(200);
      const { claim } = claimResponse.json<{ claim: FleetOperationClaim }>();
      const fence = { operation_id: claim.operation.id, claim_token: claim.claim_token, epoch: claim.epoch };
      await reportCapability(newBoot, false);
      expect((await channelPost(app, host, { resource: 'fleet_operation', action: 'prepare', claim: fence })).statusCode).toBe(403);
      expect((await adminPool.query('SELECT desired_revision FROM fleet_operations WHERE id=$1', [first.id])).rows)
        .toEqual([{ desired_revision: null }]);
      await reportCapability(newBoot, true);
      const prepare = await channelPost(app, host, { resource: 'fleet_operation', action: 'prepare', claim: fence });
      expect(prepare.statusCode, prepare.body).toBe(200);
      expect(prepare.json()).toMatchObject({ operation: { steps: [{ name: 'prepare', status: 'succeeded' },
        { name: 'runtime' }, { name: 'authenticate' }, { name: 'profile' }, { name: 'verify' }, { name: 'admission' }] } });
      await cancelDisabledHostReboots(pool, []);
      expect((await channelPost(app, host, { resource: 'fleet_operation', action: 'start_step', claim: fence, step: 'runtime' })).statusCode).toBe(200);
      const failed = await channelPost(app, host, { resource: 'fleet_operation', action: 'fail', claim: fence,
        error: { code: 'STEP_FAILED', step: 'runtime', retryable: true } });
      expect(failed.json()).toMatchObject({ status: 'failed' });
      await beat(app, host, newBoot);
      await reconcile();
      expect(await operations()).toHaveLength(1);
      await adminPool.query("UPDATE connection_leases SET lease_until=now()-interval '1 second' WHERE alias='a-old-lease'");
      for (let count = 2; count <= 12; count++) {
        await elapseSpacing();
        await reconcile();
        const queued = (await operations()).filter(operation => operation.status === 'queued');
        expect(queued).toHaveLength(1);
        const operation = queued[0];
        if (!operation) throw new Error('operation missing');
        expect(operation.expected_revision).toBeGreaterThan(first.expected_revision);
        if (count === 2) {
          expect(operation.target).toMatchObject({ alias: 'a-old-lease' });
          await pool.query("UPDATE connection_leases SET lease_until=now()+interval '10 minutes' WHERE tenant_id=$1 AND alias='a-old-lease'", [company.hub.id]);
          const claimed = (await channelPost(app, host, { resource: 'fleet_operation', action: 'claim' })).json<{ claim: FleetOperationClaim }>().claim;
          const lateFence = { operation_id: claimed.operation.id, claim_token: claimed.claim_token, epoch: claimed.epoch };
          expect((await channelPost(app, host, { resource: 'fleet_operation', action: 'prepare', claim: lateFence })).statusCode).toBe(409);
          expect((await channelPost(app, host, { resource: 'fleet_operation', action: 'fail', claim: lateFence,
            error: { code: 'REVISION_CONFLICT', retryable: true } })).json()).toMatchObject({ status: 'failed', desired_revision: null });
          expect((await pool.query('SELECT enabled,lifecycle_state FROM agents WHERE tenant_id=$1 AND alias=$2', [company.hub.id, 'a-old-lease'])).rows)
            .toEqual([{ enabled: true, lifecycle_state: 'ready' }]);
        } else await repository.cancel(company.hub.id, 'owner', operation.id, operation.version, subject);
      }
      await elapseSpacing();
      await reconcile();
      await beat(app, host, newBoot);
      await reconcile();
      const finished = await operations();
      expect(finished).toHaveLength(12);
      expect(new Set(finished.map(operation => JSON.stringify(operation.target))).size).toBe(12);
      expect(finished.find(operation => operation.id === first.id)?.status).toBe('failed');
    } finally { await app.close(); await close(); }
  });

  it('only enqueues for the canary even if another host has a fresh plan', async () => {
    if (database === undefined) throw new Error('missing test database');
    const { pool, adminPool, close } = await startTestCaseDatabase(database);
    const app = Fastify();
    const auth = new PasswordAuthProvider({ users: new MemoryConsoleUserStore(), signingKey: Buffer.alloc(32, 7) });
    const capability: FleetCapability = { available: false, actions: [], placements: [] };
    const options = { hostCapabilityRegistry: new HostCapabilityRegistry(pool) };
    try {
      const canaryCompany = await channelCompany(pool, 'canary-boot');
      const outsideCompany = await channelCompany(pool, 'outside-boot');
      const canary = await channelHost(pool, canaryCompany);
      const outside = await channelHost(pool, outsideCompany);
      await addAgent(pool, canaryCompany, canary, 'canary-agent');
      await addAgent(pool, outsideCompany, outside, 'outside-agent');
      registerHostEnrollmentRoutes(app, auth, pool, [], undefined, [canary.host_id, outside.host_id]);
      registerHostChannelRoutes(app, pool);
      for (const host of [canary, outside]) await beat(app, host, oldBoot);
      const { reconcileFleetHostReboots: reconcile } = await configuredFleetGateway(pool, capability,
        { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1', CAUCE_FLEET_HOST_REBOOT_HOSTS: canary.host_id }, options);
      if (!reconcile) throw new Error('missing reboot reconciler');
      for (const host of [canary, outside]) {
        await beat(app, host, newBoot);
        expect((await channelPost(app, host, { ...channelCapabilities(), boot_id: newBoot, reboot_start: true })).statusCode).toBe(200);
      }
      expect((await adminPool.query("SELECT count(*)::int AS count FROM fleet_host_identities WHERE report ? 'reboot'")).rows)
        .toEqual([{ count: 2 }]);
      const disabled = await configuredFleetGateway(pool, capability, { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1' }, options);
      await disabled.reconcileFleetHostReboots?.();
      expect((await pool.query('SELECT 1 FROM fleet_operations')).rowCount).toBe(0);
      await reconcile();
      expect((await pool.query('SELECT executor_host FROM fleet_operations')).rows).toEqual([{ executor_host: canary.host_id }]);
    } finally { await app.close(); await close(); }
  });

  it.each(['off', 'removed'] as const)('audits cancellation before prepare when recovery is %s', async (mode) => {
    if (database === undefined) throw new Error('missing test database');
    const { pool, adminPool, close } = await startTestCaseDatabase(database);
    const app = Fastify();
    const auth = () => new PasswordAuthProvider({ users: new MemoryConsoleUserStore(), signingKey: Buffer.alloc(32, 7) });
    const capability: FleetCapability = { available: false, actions: [], placements: [] };
    const options = { hostCapabilityRegistry: new HostCapabilityRegistry(pool) };
    let gateway: FastifyInstance | undefined;
    try {
      const company = await channelCompany(pool, 'disabled-boot');
      const host = await channelHost(pool, company);
      const allowed = await channelHost(pool, company, 'disabled-boot-other');
      registerHostEnrollmentRoutes(app, auth(), pool, [], undefined, [host.host_id]);
      registerHostChannelRoutes(app, pool);
      await addAgent(pool, company, host, 'reboot-agent');
      await beat(app, host, oldBoot);
      await beat(app, host, newBoot);
      expect((await channelPost(app, host, { ...channelCapabilities(), boot_id: newBoot, reboot_start: true })).statusCode).toBe(200);
      const { reconcileFleetHostReboots: reconcile } = await configuredFleetGateway(pool, capability,
        { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1', CAUCE_FLEET_HOST_REBOOT_HOSTS: host.host_id }, options);
      if (!reconcile) throw new Error('missing reboot reconciler');
      await reconcile();
      const operation = (await pool.query<{ id: string }>("SELECT id FROM fleet_operations WHERE status='queued'")).rows[0];
      if (!operation) throw new Error('missing queued reboot operation');
      const claim = mode === 'removed'
        ? (await channelPost(app, host, { resource: 'fleet_operation', action: 'claim' })).json<{ claim: FleetOperationClaim }>().claim
        : undefined;
      if (claim !== undefined) expect(claim.operation.id).toBe(operation.id);
      const environment = mode === 'off'
        ? { CAUCE_FLEET_HOST_REBOOT_ENABLED: '0', CAUCE_FLEET_HOST_REBOOT_HOSTS: host.host_id }
        : { CAUCE_FLEET_HOST_REBOOT_ENABLED: '1', CAUCE_FLEET_HOST_REBOOT_HOSTS: allowed.host_id };
      const config = await configuredFleetGateway(pool, capability, environment, options);
      gateway = await buildGateway({ pool, authProvider: auth(), ...config, ...options });
      await gateway.ready();
      expect((await pool.query(`SELECT status,desired_revision,
        worker_id IS NULL AND claim_token IS NULL AND lease_expires_at IS NULL AS released
        FROM fleet_operations WHERE id=$1`, [operation.id])).rows).toEqual([
        { status: 'cancelled', desired_revision: null, released: true },
      ]);
      expect((await pool.query("SELECT metadata FROM fleet_operation_events WHERE operation_id=$1 AND event='cancelled'", [operation.id])).rows)
        .toEqual([{ metadata: { reason: 'host_reboot_disabled', host_id: host.host_id } }]);
      if (claim !== undefined) {
        const fence = { operation_id: operation.id, claim_token: claim.claim_token, epoch: claim.epoch };
        expect((await channelPost(gateway, host, { resource: 'fleet_operation', action: 'prepare', claim: fence })).statusCode).toBe(403);
      }
      const next = await channelPost(gateway, host, { resource: 'fleet_operation', action: 'claim' });
      expect(next.statusCode).toBe(200);
      expect(next.json<{ claim: FleetOperationClaim | null }>().claim === null).toBe(true);
      expect((await pool.query("SELECT lifecycle_state,enabled FROM agents WHERE alias='reboot-agent'")).rows)
        .toEqual([{ lifecycle_state: 'ready', enabled: true }]);
      await beat(gateway, host, newBoot);
      expect((await adminPool.query("SELECT report ? 'reboot' AS pending FROM fleet_host_identities WHERE host_id=$1", [host.host_id])).rows)
        .toEqual([{ pending: false }]);
    } finally { await gateway?.close(); await app.close(); await close(); }
  });
});
