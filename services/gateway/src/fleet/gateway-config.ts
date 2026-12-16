import { normalize } from 'node:path';
import { z } from 'zod';
import type { FleetCapability, FleetOperationRequest } from '@cauce/protocol';
import { FleetMaintenanceAuthExpiredError, FleetOperationError, FleetOperationsRepository, HOST_REBOOT_ACTOR, HOST_REBOOT_ALIAS, assertFleetAuthority, fleetHostAvailability,
  lockFleetRevision, withTransaction, type CompanyAuthoritySource, type DatabaseClient, type DatabasePool, type HostRebootOrigin } from '@cauce/store';
import { assertFleetPlacement, assertFleetProviderAccount } from '../console/fleet-capability.js';
import { displayFleetOperation } from '../console/fleet-operation-display.js';
import { readPrivateJson } from './provider-login.js';
import { HostProviderAuthService } from './auth-bridge-client.js';
import { createFleetProviderAuthRouter } from './auth-router.js';
import type { ProviderAuthService } from '../console/provider-auth.types.js';
import { HostLegacyAdoptionProbe } from './adoption-bridge-client.js';
import { createLegacyFleetAdoptionService } from './adoption.js';
import type { HostCapabilityRegistry } from './host-channel.capabilities.js';
import type { FleetOperationsRepositoryBinding } from '../console/fleet-operations.routes.js';
import { createHostRebootReconciler, hostRebootHosts } from './host-reboot.js';

const Path = z.string().refine(value => value.startsWith('/') && normalize(value) === value && !/[\p{Cc}]/u.test(value));
const Host = z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u);
const SocketPolicy = z.object({ ownerUid: z.number().int().nonnegative(), groupGid: z.number().int().nonnegative().optional() }).strict();
const ApiConfig = z.object({ version: z.literal(1), controller_host: Host,
  hosts: z.array(z.object({ host_id: Host, socket_path: Path,
    socket_policy: SocketPolicy.optional(),
  }).strict()).min(1).max(100),
  legacy_adoption: z.object({ socket_path: Path, socket_policy: SocketPolicy }).strict().optional(),
}).strict().refine(value => new Set(value.hosts.map(host => host.host_id)).size === value.hosts.length
  && new Set(value.hosts.map(host => host.socket_path)).size === value.hosts.length
  && value.hosts.some(host => host.host_id === value.controller_host)
  && (value.legacy_adoption === undefined || !value.hosts.some(host => host.socket_path === value.legacy_adoption?.socket_path)));

async function fleetApiConfiguration(environment: NodeJS.ProcessEnv): Promise<z.infer<typeof ApiConfig> | undefined> {
  const config = environment.CAUCE_FLEET_API_CONFIG_FILE === undefined ? undefined
    : ApiConfig.parse(await readPrivateJson(environment.CAUCE_FLEET_API_CONFIG_FILE));
  if (config !== undefined && config.controller_host !== environment.CAUCE_FLEET_CONTROLLER_HOST) {
    throw new Error('Fleet API and controller host catalogs differ');
  }
  return config;
}
function fleetRepository(pool: DatabasePool, environment: NodeJS.ProcessEnv, config: z.infer<typeof ApiConfig> | undefined): FleetOperationsRepository {
  return new FleetOperationsRepository(pool, {
    ...(environment.CAUCE_FLEET_CONTROLLER_HOST === undefined ? {} : { controllerHost: environment.CAUCE_FLEET_CONTROLLER_HOST }),
    ...(config === undefined ? {} : { coordinatorEnabled: true, coordinatorHosts: config.hosts.map(host => host.host_id) }),
  });
}
export async function configuredFleetRepository(pool: DatabasePool, environment: NodeJS.ProcessEnv = process.env): Promise<FleetOperationsRepository> {
  return fleetRepository(pool, environment, await fleetApiConfiguration(environment));
}
export class FleetHostUnavailableError extends Error {
  readonly code = 'host_unavailable';
  readonly statusCode = 409;

  constructor(readonly hostId: string) {
    super(`La computadora ${hostId} está deshabilitada o sin conexión; sus agentes no se pueden operar hasta que vuelva.`);
    this.name = 'FleetHostUnavailableError';
  }
}

async function assertFleetHostOperable(client: DatabaseClient, request: FleetOperationRequest): Promise<void> {
  if (request.kind !== 'create' && request.kind !== 'update' && request.kind !== 'start' && request.kind !== 'recover') return;
  const hostId = request.kind === 'start' || request.kind === 'recover'
    ? await placedHostId(client, request.target) : request.parameters.placement.host_id;
  if (hostId === null) return;
  if (!(await fleetHostAvailability(client, hostId)).usable) throw new FleetHostUnavailableError(hostId);
}

async function placedHostId(client: DatabaseClient, target: { tenant_id: string; alias: string }): Promise<string | null> {
  const result = await client.query<{ host_id: string | null }>(
    'SELECT host_id FROM agents WHERE tenant_id=$1 AND alias=$2 AND purged_at IS NULL FOR SHARE', [target.tenant_id, target.alias]);
  return result.rows[0]?.host_id ?? null;
}

export async function configuredFleetGateway(pool: DatabasePool, capability: FleetCapability, environment: NodeJS.ProcessEnv = process.env,
  options:{hostCapabilityRegistry?:HostCapabilityRegistry;enrolledProviderAuthService?:ProviderAuthService}={}) {
  const config = await fleetApiConfiguration(environment);
  if (config && (!capability.available
    || capability.placements.some(host => !config.hosts.some(registered => registered.host_id === host.host_id)))) {
    throw new Error('Fleet API and controller host catalogs differ');
  }
  const enrolled = options.enrolledProviderAuthService;
  const socket = environment.CAUCE_FLEET_API_SOCKET;
  const providerAuthService: ProviderAuthService | undefined = config === undefined
    ? enrolled === undefined ? socket === undefined ? undefined : new HostProviderAuthService(socket)
      : createFleetProviderAuthRouter(pool, { hosts: [], enrolled,
        ...(socket === undefined ? {} : { legacySingleHost: new HostProviderAuthService(socket) }) })
    : createFleetProviderAuthRouter(pool, { hosts: config.hosts.map(host => ({ host_id: host.host_id, socket_path: host.socket_path,
      ...(host.socket_policy === undefined ? {} : { socket_policy: { ownerUid: host.socket_policy.ownerUid,
        ...(host.socket_policy.groupGid === undefined ? {} : { groupGid: host.socket_policy.groupGid }) } }) })),
      ...(enrolled === undefined ? {} : { enrolled }) });
  const repository = !capability.available && options.hostCapabilityRegistry===undefined ? undefined : fleetRepository(pool, environment, config);
  // Workers take the fleet revision lock and then update agents: any row lock taken before it here would deadlock them.
  const approved=async(client:DatabaseClient,tenant:string,alias:string,input:FleetOperationRequest,subject?:string,source?:CompanyAuthoritySource,
    reboot?:HostRebootOrigin)=>{
    await lockFleetRevision(client);
    const registry=options.hostCapabilityRegistry;
    const company=reboot?.company_id??(await assertFleetAuthority(client,tenant,alias,input.target,true,subject,source)).actingCompany;
    const current=registry===undefined?capability:await registry.fleet(company,capability);
    assertFleetPlacement(current,input);await assertFleetProviderAccount(pool,current,input);
    try { await assertFleetHostOperable(client,input); }
    catch (error) {
      if (reboot !== undefined && error instanceof FleetHostUnavailableError) throw new FleetOperationError('conflict', error.message);
      throw error;
    }
    if (input.kind === 'recover' && registry !== undefined) {
      const recoveryHost = await placedHostId(client, input.target);
      const signed = await client.query('SELECT 1 FROM fleet_host_identities WHERE host_id=$1', [recoveryHost]);
      const supported = signed.rowCount
        ? (await registry.read(company)).some(host => host.host_id === recoveryHost
          && host.executor_ready && host.capabilities.agent_recovery === true)
        : capability.available && capability.actions.includes('recover')
          && capability.placements.some(host => host.host_id === recoveryHost);
      if (!supported) throw new FleetOperationError('forbidden', 'La computadora de este agente no publica un ejecutor de recuperación compatible y vigente.');
    }
    if (!repository) throw new Error('fleet repository is unavailable');
    const hostId=registry===undefined||config===undefined?null:input.kind==='create'||input.kind==='update'?input.parameters.placement.host_id
      :input.target.resource==='agent'?await placedHostId(client,input.target):null;
    const selected=registry!==undefined && input.target.resource==='agent'
      && config!==undefined && current.placements.some(host=>host.host_id===hostId)
      && !config.hosts.some(host=>host.host_id===hostId)?new FleetOperationsRepository(pool):repository;
    return (reboot!==undefined?selected.forHostReboot(reboot):source===undefined?selected:selected.forAuthority(source)).forTransaction(client);
  };
  const bind=(selected:FleetOperationsRepository,source?:CompanyAuthoritySource):FleetOperationsRepositoryBinding=>{
    const scoped=source===undefined?selected:selected.forAuthority(source);
    return {
      forAuthority: authority=>bind(selected,authority),
      display: operation=>displayFleetOperation(pool,operation),
      list: scoped.list.bind(scoped), listRecent: scoped.listRecent.bind(scoped), get: scoped.get.bind(scoped),
      cancel: scoped.cancel.bind(scoped),
      resume: async (tenant,alias,id,expected,subject)=>{
        const outcome=await withTransaction(pool,async client=>{
          await lockFleetRevision(client);
          const operation=await scoped.forTransaction(client).get(tenant,alias,id,subject);
          const stored=(await client.query<{request:FleetOperationRequest}>('SELECT request FROM fleet_operations WHERE id=$1',[operation.id])).rows[0];
          if (!stored) throw new FleetOperationError('not_found','fleet operation was not found');
          const active=await approved(client,tenant,alias,stored.request,subject,source);
          try { return await active.resume(tenant,alias,id,expected,subject); }
          catch (error) {
            // Deliver this conflict after committing the expiration and its event.
            if (error instanceof FleetMaintenanceAuthExpiredError) return error;
            throw error;
          }
        });
        if (outcome instanceof FleetMaintenanceAuthExpiredError) throw outcome;
        return outcome;
      },
      preview: async (tenant,alias,input,subject)=>withTransaction(pool,async client=>
        (await approved(client,tenant,alias,input,subject,source)).preview(tenant,alias,input,subject)),
      enqueue: async (tenant,alias,input,subject)=>withTransaction(pool,async client=>
        (await approved(client,tenant,alias,input,subject,source)).enqueue(tenant,alias,input,subject)),
    };
  };
  const binding=repository===undefined?undefined:bind(repository);
  const rebootHosts = hostRebootHosts(environment);
  const reconcileFleetHostReboots = rebootHosts.length === 0 || repository === undefined ? undefined : createHostRebootReconciler(pool, rebootHosts,
    async (client, origin, request) => {
      const tenant = request.target.tenant_id;
      const active = await approved(client, tenant, HOST_REBOOT_ALIAS, request, HOST_REBOOT_ACTOR, undefined, origin);
      const preview = await active.preview(tenant, HOST_REBOOT_ALIAS, request, HOST_REBOOT_ACTOR);
      if (!preview.can_apply) throw new FleetOperationError('conflict', 'fleet host reboot preview cannot be applied');
      await active.enqueue(tenant, HOST_REBOOT_ALIAS, request, HOST_REBOOT_ACTOR);
    });
  const legacyFleetAdoptionService = config?.legacy_adoption === undefined ? undefined
    : createLegacyFleetAdoptionService(pool, new HostLegacyAdoptionProbe(config.legacy_adoption.socket_path,
      { ownerUid: config.legacy_adoption.socket_policy.ownerUid,
        ...(config.legacy_adoption.socket_policy.groupGid === undefined ? {} : { groupGid: config.legacy_adoption.socket_policy.groupGid }) }));
  return { ...(providerAuthService === undefined ? {} : { providerAuthService }),
    ...(reconcileFleetHostReboots === undefined ? {} : { reconcileFleetHostReboots }),
    ...(legacyFleetAdoptionService === undefined ? {} : { legacyFleetAdoptionService }),
    ...(binding === undefined ? {} : { fleetOperationsRepository: binding, fleetCapability: capability, fleetHostRebootHosts: rebootHosts }) };
}
