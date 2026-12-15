import { oauthLogMessage, oauthRequestLog } from './oauth-request-logging.js';
import { configuredTrustedProxy } from './client-ip.js';
import type { ContextRepositoryBinding } from './console/context-repository/binding.js';
import { randomUUID } from 'node:crypto'; /* eslint @typescript-eslint/no-unnecessary-condition: "error" */
import type { ServerOptions as HttpsServerOptions } from 'node:https';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import {
  type ClaimedAck, type ConfigLeafMutation, type ConfigMutation, type ConsolePublishIntentPrepareResult,
  type DeliveryEnvelope, type OutboxAckWithConnection, type Tenant,
} from '@cauce/protocol';
import {
  CauceRepository, type AgentPreferencesRepository, type QuotaEnvironmentOptions, type ConfigurationAuthorityResolver, type subscribeDeliveryWakes,
  type ConnectionSessionFence, type DatabasePool, type DeliveryLeaseCap,
  type FencedWakeOutboxRecipient, type LeaseAcquireOptions, type LeaseResult, type OutboxEvent,
  type HumanMessageOptions, type PublishOptions, type PublishResult,
} from '@cauce/store';
import type { AuthProvider } from './auth.js';
import { createConsoleSecurityHook } from './console-security.js';
import { ConsolePublishTelemetry } from './console-publish-telemetry.js';
import {
  configuredLeaseTtlMs,
  DEFAULT_ACK_DEADLINE_MS, DEFAULT_HUMAN_RESERVED_DELIVERIES, DEFAULT_MAX_INFLIGHT_DELIVERIES,
  validateAckDeadlineMs, validateDeliveryAdmission, type DeliveryAdmissionConfig
} from './config.js';
import { OidcBffAuthProvider, registerOidcBff } from './oidc-bff.js';
import { PasswordAuthProvider, registerPasswordAuth } from './password-auth.js';
import { registerDeviceAuthorization } from './device-authorization.js';
import { PostgresConsoleCompanyAuthority } from './console-user-authority.js';
import { registerHostEnrollmentRoutes } from './console/host-enrollment.routes.js';
import { registerHostChannelRoutes } from './fleet/host-channel.routes.js';
import { HostCapabilityRegistry } from './fleet/host-channel.capabilities.js';
import { configuredHostSetup, type HostSetupPackager } from './fleet/host-setup.js';
import { createCompanyFleetCapabilitySource } from './fleet/host-capability-source.js';
import { configuredFleetGateway } from './fleet/gateway-config.js';
import { cancelDisabledHostReboots, startHostRebootReconciler } from './fleet/host-reboot.js';
import { AgentProviderAuthBroker } from './fleet/agent-provider-auth-broker.js';
import { registerAgentProviderAuthHostRoute } from './fleet/agent-provider-auth-route.js';
import { configuredSignedFleetAuthority } from './fleet/authority/gateway-config.js';
import type { SignedFleetAuthorityClient } from './fleet/authority/signed-client.js';
import { registerHostAuthorityRoutes } from './fleet/host-authority.routes.js';
import { QuotaAuthBroker, registerQuotaAuthHostRoute } from './fleet/quota-auth-broker.js';
import { quotaAwareProviderAuthService } from './fleet/quota-auth-router.js';
import { registerContextVersionRoutes, type ContextVersionRouteOptions } from './context-version.routes.js';
import { DeliveryContextRuntimeSink } from './context-version-runtime.js';
import { registerSpaceBackupConsoleRoutes } from './console/space-backup.routes.js';
import { registerSpaceBackupHostRoutes } from './fleet/space-backup.routes.js';
import type { SpaceBackupStorage } from './fleet/space-backup.files.js';
import { registerCompanyRegistrationRoute } from './company-registration.js';
import { registerCompanyOfficeRoutes } from './console/company-office.routes.js';
import { registerCompanyAdminRoutes } from './routes/console/company-admins.js';
import { registerQuotaEnvironmentRoutes } from './routes/console/quota-environments.js';
import { registerAgentQuotaRoutes } from './routes/console/agent-quota.js';
import { registerCompanyRoutes } from './routes/console/companies.js';
import { registerDiagnoseRoute } from './routes/console/diagnose.js';
import { configuredBilling, type BillingSettings } from './billing/config.js';
import { registerBillingRoutes } from './billing/routes.js';
import { WakePumpTelemetry } from './wake-pump-telemetry.js';
import {
  type TrustedPublishCommand, type TrustedPublishIntentCommand,
} from './routes/shared.js';
import { createConsoleRoutes, registerConsoleRoutes } from './routes/console.js';
import type { OperatorResolution } from './terminal/authority.js';
import { createCoreRoutePhases } from './routes/core.js';
import { registerConsolePublishIntentRoutes } from './routes/console-publish.js';
import { registerGatewayHealthRoutes } from './routes/health.js';
import { registerChainGateRoutes } from './routes/chain-gates.js';
import { registerAgentEmissionRoutes } from './routes/agent-emission.js';
import { prepareBlobDirectory, registerBlobRoutes, type BlobStoreOptions } from './routes/blobs.js';
import { humanMcpListenerOptions, registerHumanMcp, type HumanMcpConfiguration } from './mcp-mounting.js';
import { registerFleetOperationRoutes, registerFleetCapabilityRoute, type FleetOperationsRepositoryBinding } from './console/fleet-operations.routes.js';
import { registerFleetHostRoutes } from './console/fleet-hosts.routes.js';
import { registerPeopleAdminRoutes } from './console/people-admin-routes.js';
import { PeopleAdminRepository } from './console/people-admin-store.js';
import { registerProviderAuthRoutes } from './console/provider-auth.routes.js';
import { registerProviderAuthSocket } from './console/provider-auth-socket.js';
import type { ProviderAuthService } from './console/provider-auth.types.js';
import { registerBootstrapRoutes } from './fleet/bootstrap-routes.js';
import { BootstrapRepository } from './fleet/bootstrap-repository.js';
import { registerFleetCredentialRoutes, type FleetCredentialProviders } from './fleet/credential-routes.js';
import { registerLegacyFleetAdoptionRoutes } from './fleet/adoption-routes.js';
import type { LegacyFleetAdoptionService } from './fleet/adoption.js';

export { WakePumpTelemetry } from './wake-pump-telemetry.js';
export type {
  WakePumpOutcome, WakePumpTelemetrySnapshot
} from './wake-pump-telemetry.js';

export type GatewayAck = ClaimedAck;

export type DeliveryClaimRecord = DeliveryEnvelope;

export type OutboxLeaseEvent = OutboxEvent & {
  event_id?: string;
  attempt?: number;
};

export type OutboxLeaseAck = OutboxAckWithConnection<ConnectionSessionFence>;

interface OutboxLeaseAckResult {
  status: 'sent' | 'failed' | 'dead';
  applied: boolean;
}

/** Members the gateway consumes with the store's own signature. */
type StoreDerivedRepository = Pick<CauceRepository,
  'ackDelivery' | 'agentChain' | 'answerChainGate' | 'registerBlob' | 'findBlob'
  | 'assertPermission' | 'assertPrincipal' | 'authorizeAgentTarget' | 'cancelChainGate'
  | 'cancelDelivery' | 'confirmConsolePublishIntent' | 'enqueueJob' | 'enqueueNotification'
  | 'fleetActivity' | 'getAgent' | 'getAgentByIdentity' | 'getConfiguration' | 'getMessage' | 'getHumanMessage'
  | 'listHumanInbox' | 'listAdapters' | 'listAgents' | 'listAudit' | 'listChainGates' | 'listJobs' | 'listMessages'
  | 'listAgentEgress' | 'listNotifications' | 'listOperationalDlq' | 'listOriginRelays' | 'liveDeliveryClaims'
  | 'principalAccess' | 'queueSnapshot' | 'readProfileRuntimeAdoption'
  | 'reconcileAgentContextRuntime' | 'recordProfileRuntimeExpectation' | 'recordProfileRuntimeExpectationInTransaction' | 'recordQuotaSample'
  | 'renewWakeOutbox' | 'replayDelivery' | 'retryOwnDelivery' | 'agentQueue' | 'recordAgentProgress'
  | 'resolveOperationalDlqWithoutReplay' | 'selectAccount' | 'topology'
>;

/** Narrowed on purpose: deriving these widens an authenticated, actor-scoped or fenced signature. */
interface GatewayNarrowedRepository {
  publish(input: TrustedPublishCommand, options?: PublishOptions): Promise<PublishResult>;
  prepareConsolePublishIntent(
    input: TrustedPublishIntentCommand,
    operatorScopeHash: string,
    options?: HumanMessageOptions,
  ): Promise<ConsolePublishIntentPrepareResult>;
  /** Independent durable reconciliation; receipt-contained hashes are not an authority for IDs. */
  verifyPublishReceipt(input: TrustedPublishCommand, receipt: PublishResult, options?: PublishOptions): Promise<boolean>;
  /** The actor is mandatory: the store skips its permission check when both arguments are absent. */
  status(actorTenant: Tenant, actorAlias: string): Promise<Record<string, number>>;
  listPresence(
    actorTenant: Tenant, actorAlias: string, options?: HumanMessageOptions, authority?: ConfigurationAuthorityResolver,
  ): Promise<Record<string, unknown>[]>;
  /** No `takeover`: a console or adapter call must never fence a live consumer of the same alias. */
  acquireLease(
    tenantId: Tenant,
    alias: string,
    instanceId: string,
    capabilities: string[],
    ttlMs: number,
    options?: {
      resume?: boolean; resumeWindowMs?: number;
      requireDeclaredCapacity?: boolean; requireEnabledAgent?: boolean;
      identity?: LeaseAcquireOptions['identity'];
    },
  ): Promise<LeaseResult>;
  heartbeat(
    tenantId: Tenant, alias: string, instanceId: string, epoch: number, ttlMs: number,
    connectionToken: string, signal?: AbortSignal,
    identity?: LeaseAcquireOptions['identity'],
  ): Promise<string>;
  releaseLease(
    tenantId: Tenant, alias: string, instanceId: string, epoch: number,
    connectionToken: string, signal?: AbortSignal,
  ): Promise<boolean>;
  claimDeliveries(
    tenantId: Tenant,
    alias: string,
    instanceId: string,
    epoch: number,
    limit?: number,
    ackDeadlineMs?: number,
    interactiveBurst?: number,
    admission?: {
      generalCapacity?: number;
      humanReservedCapacity?: number;
      maxClaims?: number;
      humanBurst?: number;
      requireDeclaredCapacity?: boolean;
    },
    connectionToken?: string,
    signal?: AbortSignal,
  ): Promise<DeliveryClaimRecord[]>;
  claimOutbox(kind: 'wake', worker: string, limit?: number, leaseMs?: number): Promise<OutboxLeaseEvent[]>;
  claimWakeOutbox(
    worker: string,
    recipients: readonly FencedWakeOutboxRecipient[],
    limit?: number,
    leaseMs?: number,
    signal?: AbortSignal,
  ): Promise<OutboxLeaseEvent[]>;
  ackOutbox(ack: OutboxLeaseAck, signal?: AbortSignal): Promise<OutboxLeaseAckResult>;
  /** The receipt stays `unknown`: the route re-validates it field by field before answering. */
  applyConfigurationChange(
    actorTenant: Tenant, actorAlias: string, mutation: ConfigMutation, dryRun: boolean,
    expectedRevision?: number, authority?: ConfigurationAuthorityResolver,
  ): Promise<unknown>;
  getConfigurationDependencies?(
    actorTenant: Tenant, actorAlias: string, mutation: ConfigLeafMutation,
    expectedRevision?: number, authority?: ConfigurationAuthorityResolver,
  ): Promise<unknown>;
  rollbackConfiguration(
    actorTenant: Tenant, actorAlias: string, revisionId: number, dryRun: boolean,
    expectedRevision?: number, authority?: ConfigurationAuthorityResolver,
  ): Promise<unknown>;
}

/** Contract implemented by the hardened store; current method names remain stable. */
export type GatewayRepository = StoreDerivedRepository & GatewayNarrowedRepository
  & Partial<Pick<CauceRepository, 'listHumanMailbox'>>;

export interface GatewayOptions {
  legacyFleetAdoptionService?: LegacyFleetAdoptionService;
  bootstrapProviders?: FleetCredentialProviders;
  providerAuthService?: ProviderAuthService;
  agentProviderAuthBroker?: AgentProviderAuthBroker;
  signedFleetAuthorityClient?: SignedFleetAuthorityClient;
  legacyRuntimeHostId?: string;
  contextRepository?: ContextRepositoryBinding;
  contextVersion?: ContextVersionRouteOptions;
  spaceBackups?: SpaceBackupStorage;
  quotaEnvironments?: QuotaEnvironmentOptions;
  fleetOperationsRepository?: FleetOperationsRepositoryBinding;
  reconcileFleetHostReboots?: () => Promise<void>;
  fleetHostRebootHosts?: readonly string[];
  fleetCapability?: import('@cauce/protocol').FleetCapability;
  hostCapabilityRegistry?: HostCapabilityRegistry;
  hostSetup?: HostSetupPackager;
  pool: DatabasePool;
  authProvider: AuthProvider;
  repository?: GatewayRepository;
  agentPreferences?: AgentPreferencesRepository;
  deliveryWakeSubscriber?: typeof subscribeDeliveryWakes;
  leaseTtlMs?: number;
  ackDeadlineMs?: number;
  /**
   * Total lifetime cap of an attempt. The gateway needs it because it is who WRITES the deadline
   * on each renewal: without it, `ackDelivery` would keep pushing `ack_deadline_at` 30 min forward
   * indefinitely and the cap would only exist in the reaper — i.e. a tick late, and with two rows
   * of observability written for each heartbeat of an already-hung harness.
   */
  deliveryLeaseCap?: DeliveryLeaseCap;
  /** Per-session admission control. See `DeliveryAdmissionConfig` and `drain()`. */
  admission?: DeliveryAdmissionConfig;
  outboxPollMs?: number;
  pendingSweepMs?: number;
  outboxLeaseMs?: number;
  /** Maximum recipients whose wake claims may be in I/O simultaneously. */
  outboxWakeConcurrency?: number;
  /** Maximum wait for shutdown by an unresponsive pump; afterwards it continues aborted. */
  outboxShutdownTimeoutMs?: number;
  /** Identity-free accumulator that the process can later connect to its metrics endpoint. */
  wakePumpTelemetry?: WakePumpTelemetry;
  /** Aggregated results, identity-free, from the durable console-publish journal. */
  consolePublishTelemetry?: ConsolePublishTelemetry;
  deliveryClaimLimit?: number;
  consoleOrigins?: readonly string[];
  allowedJobKinds?: readonly string[];
  terminalCapability?: Readonly<Record<string, unknown>>;
  operatorResolution?: OperatorResolution;
  https?: HttpsServerOptions;
  humanMcp?: HumanMcpConfiguration;
  exposeHealthRoutes?: boolean;
  logger?: FastifyServerOptions['logger'];
  blobs?: BlobStoreOptions;
  /** `null` disables billing; omitted, it is read from the environment. */
  billing?: BillingSettings | null;
}

// Matches the historical QueryDeliveriesSchema default while keeping the claim limit local.
const DEFAULT_DELIVERY_CLAIM_LIMIT = 20;
const DEFAULT_PENDING_SWEEP_MS = 2_000;
const DEFAULT_WAKE_PUMP_CONCURRENCY = 4;
const DEFAULT_OUTBOX_SHUTDOWN_TIMEOUT_MS = 1_000;
const GATEWAY_WS_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** Fail-closed reads a JavaScript caller can still omit; without them the delivery cap multiplies. */
const REQUIRED_REPOSITORY_METHODS = ['liveDeliveryClaims'] as const;


export async function buildGateway(options: GatewayOptions): Promise<FastifyInstance> {
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- JavaScript callers can omit a required TypeScript option.
  if (!options.authProvider) throw new Error('AuthProvider is mandatory');
  if (process.env.NODE_ENV === 'production' && options.authProvider.mode !== 'production') {
    throw new Error('development/test AuthProvider is forbidden in production');
  }
  if (options.humanMcp?.oauth !== undefined && (!(options.authProvider instanceof PasswordAuthProvider)
      || options.humanMcp.oauth.passwordAuth !== options.authProvider)) {
    throw new Error('Local OAuth requires the configured password provider');
  }
  const ackDeadlineMs = validateAckDeadlineMs(options.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS);
  const deliveryLeaseCap = options.deliveryLeaseCap ?? {};
  const admission = validateDeliveryAdmission(options.admission ?? {
    maxInflightDeliveries: DEFAULT_MAX_INFLIGHT_DELIVERIES,
    humanReservedDeliveries: DEFAULT_HUMAN_RESERVED_DELIVERIES
  });
  const maxQueryLimit = admission.maxInflightDeliveries + admission.humanReservedDeliveries;
  const app = Fastify({
    trustProxy: configuredTrustedProxy(),
    logger: options.logger ? { ...(typeof options.logger === 'object' ? options.logger : {}),
      serializers: { ...(typeof options.logger === 'object' ? options.logger.serializers : {}), req: oauthRequestLog },
      hooks: { logMethod(args, method) {
        Reflect.apply(method, this, args.map(value => typeof value === 'string' ? oauthLogMessage(value) : value));
      } } } : false,
    ...humanMcpListenerOptions(options.humanMcp, options.https),
  });
  const repository: GatewayRepository = options.repository ?? new CauceRepository(options.pool);
  if (options.authProvider.mode === 'production') {
    const members = repository as unknown as Record<string, unknown>;
    for (const name of REQUIRED_REPOSITORY_METHODS) {
      if (typeof members[name] !== 'function') {
        throw new Error('production gateway requires durable live-delivery claim recovery');
      }
    }
  }
  const leaseTtlMs = options.leaseTtlMs ?? configuredLeaseTtlMs();
  const outboxPollMs = options.outboxPollMs ?? 100;
  const pendingSweepMs = options.pendingSweepMs ?? DEFAULT_PENDING_SWEEP_MS;
  if (!Number.isInteger(pendingSweepMs) || pendingSweepMs < 0 || pendingSweepMs > 60_000) {
    throw new Error('pendingSweepMs must be an integer between 0 and 60000');
  }
  const outboxLeaseMs = options.outboxLeaseMs ?? 30_000;
  const outboxWakeConcurrency = options.outboxWakeConcurrency ?? DEFAULT_WAKE_PUMP_CONCURRENCY;
  if (!Number.isInteger(outboxWakeConcurrency) || outboxWakeConcurrency < 1 || outboxWakeConcurrency > 32) {
    throw new Error('outboxWakeConcurrency must be an integer between 1 and 32');
  }
  const outboxShutdownTimeoutMs = options.outboxShutdownTimeoutMs
    ?? DEFAULT_OUTBOX_SHUTDOWN_TIMEOUT_MS;
  if (!Number.isInteger(outboxShutdownTimeoutMs)
      || outboxShutdownTimeoutMs < 1 || outboxShutdownTimeoutMs > 30_000) {
    throw new Error('outboxShutdownTimeoutMs must be an integer between 1 and 30000');
  }
  const wakePumpTelemetry = options.wakePumpTelemetry ?? new WakePumpTelemetry();
  const consolePublishTelemetry = options.consolePublishTelemetry ?? new ConsolePublishTelemetry();
  // Upper bound of a drain, explicit instead of the QueryDeliveriesSchema default. The real per-agent
  // cap lives in agents.max_concurrent_deliveries and is enforced by claimDeliveries; this is only the
  // maximum batch size for an agent without a declared cap.
  const deliveryClaimLimit = options.deliveryClaimLimit ?? DEFAULT_DELIVERY_CLAIM_LIMIT;
  if (!Number.isInteger(deliveryClaimLimit) || deliveryClaimLimit < 1 || deliveryClaimLimit > 100) {
    throw new Error('deliveryClaimLimit must be an integer between 1 and 100');
  }
  const workerId = `gateway:${randomUUID()}`;
  const consoleRoutes = createConsoleRoutes(options, repository);

  const signedFleetAuthority = options.signedFleetAuthorityClient ?? configuredSignedFleetAuthority();
  const legacyRuntimeHostId = options.legacyRuntimeHostId ?? process.env.CAUCE_FLEET_CONTROLLER_HOST;
  const coreRoutes = createCoreRoutePhases(app, {
    ...options, ...(signedFleetAuthority === undefined ? {} : { signedFleetAuthorityClient: signedFleetAuthority }),
    ...(legacyRuntimeHostId === undefined ? {} : { legacyRuntimeHostId }),
  }, repository, {
    ackDeadlineMs,
    deliveryLeaseCap,
    admission,
    maxQueryLimit,
    leaseTtlMs,
    outboxPollMs,
    pendingSweepMs,
    outboxLeaseMs,
    outboxWakeConcurrency,
    outboxShutdownTimeoutMs,
    wakePumpTelemetry,
    consolePublishTelemetry,
    deliveryClaimLimit,
    workerId,
  });

  await app.register(websocket, { options: { maxPayload: GATEWAY_WS_MAX_PAYLOAD_BYTES } });
  const hostCapabilities = options.hostCapabilityRegistry ?? new HostCapabilityRegistry(options.pool);
  const hostSetup = options.authProvider instanceof PasswordAuthProvider ? options.hostSetup ?? await configuredHostSetup() : undefined;
  const backupOnlyHost = (identity: { company_id: string; host_id: string }) => hostSetup?.isBackupOnlyHost(identity.company_id, identity.host_id) ?? false;
  if (signedFleetAuthority) registerHostAuthorityRoutes(app, signedFleetAuthority, backupOnlyHost);
  const configuredCapability = options.fleetCapability ?? { available: false, actions: [], placements: [], reason: 'executor_unconfigured' };
  const fleetCapability = options.authProvider instanceof PasswordAuthProvider
    ? createCompanyFleetCapabilitySource(options.pool, options.authProvider, hostCapabilities, configuredCapability)
    : configuredCapability;
  const agentAuthentication = options.agentProviderAuthBroker
    ?? (options.authProvider instanceof PasswordAuthProvider ? new AgentProviderAuthBroker(options.pool) : undefined);
  const configuredFleet = options.fleetOperationsRepository === undefined && options.authProvider instanceof PasswordAuthProvider
    ? await configuredFleetGateway(options.pool, configuredCapability, process.env,
      { hostCapabilityRegistry: hostCapabilities,
        ...(agentAuthentication === undefined ? {} : { enrolledProviderAuthService: agentAuthentication.service }) }) : undefined;
  const fleetBinding = options.fleetOperationsRepository ?? configuredFleet?.fleetOperationsRepository;
  const quotaAuthentication = options.authProvider instanceof PasswordAuthProvider ? new QuotaAuthBroker(options.pool) : undefined;
  const fleetAuthentication = options.providerAuthService ?? configuredFleet?.providerAuthService ?? agentAuthentication?.service;
  const providerAuthentication = quotaAuthentication === undefined ? fleetAuthentication
    : quotaAwareProviderAuthService(quotaAuthentication, fleetAuthentication);
  app.addHook('onRequest', createConsoleSecurityHook({
    ...(options.consoleOrigins === undefined ? {} : { allowedOrigins: options.consoleOrigins })
  }));
  if (options.authProvider instanceof OidcBffAuthProvider) registerOidcBff(app, options.authProvider);
  const backupDirectory = options.spaceBackups?.directory ?? process.env.CAUCE_SPACE_BACKUP_DIRECTORY;
  const backupStorage = backupDirectory === undefined ? undefined : options.spaceBackups ?? { directory: backupDirectory,
    projectRoot: process.env.CAUCE_PROJECT_ROOT ?? process.cwd(), python: process.env.CAUCE_SPACE_BACKUP_PYTHON ?? '/usr/bin/python3' };
  // Plan limits apply only while billing is configured: with billing off a new company could neither pay nor create agents.
  let billingSettings: BillingSettings | undefined;
  if (options.authProvider instanceof PasswordAuthProvider) {
    const reconcile = options.reconcileFleetHostReboots ?? configuredFleet?.reconcileFleetHostReboots;
    const rebootHosts = options.fleetHostRebootHosts ?? configuredFleet?.fleetHostRebootHosts;
    if (rebootHosts !== undefined || reconcile !== undefined) {
      let stop: (() => Promise<void>) | undefined;
      app.addHook('onReady', async () => {
        if (rebootHosts !== undefined) await cancelDisabledHostReboots(options.pool, rebootHosts);
        if (reconcile !== undefined) stop = startHostRebootReconciler(reconcile, message => { app.log.error(message); });
      });
      app.addHook('onClose', async () => { await stop?.(); });
    }
    options.authProvider.useCompanyAuthority(new PostgresConsoleCompanyAuthority(options.pool));
    registerPasswordAuth(app, options.authProvider);
    registerDeviceAuthorization(app, options.authProvider, options.pool, options.consoleOrigins);
    registerDiagnoseRoute(app, options.authProvider, options.pool);
    registerCompanyRegistrationRoute(app, options.pool);
    registerCompanyOfficeRoutes(app, options.authProvider, options.pool);
    registerHostEnrollmentRoutes(app, options.authProvider, options.pool,
      options.fleetCapability?.available ? options.fleetCapability.placements.map(host => host.host_id) : [],
      hostSetup, rebootHosts);
    registerHostChannelRoutes(app, options.pool, { backupOnlyHost });
    if (quotaAuthentication) registerQuotaAuthHostRoute(app, options.pool, quotaAuthentication, backupOnlyHost);
    if (agentAuthentication) registerAgentProviderAuthHostRoute(app, options.pool, agentAuthentication, backupOnlyHost);
    if (backupStorage !== undefined) {
      registerSpaceBackupConsoleRoutes(app, options.authProvider, options.pool, backupStorage);
      registerSpaceBackupHostRoutes(app, options.pool, backupStorage);
    }
    const repositoryRoot = options.contextVersion?.repositoryRoot ?? process.env.CAUCE_CONTEXT_REPOSITORY_ROOT;
    registerContextVersionRoutes(app, options.authProvider, options.pool, {
      ...options.contextVersion,
      ...(repositoryRoot === undefined ? {} : { repositoryRoot,
        runtime: options.contextVersion?.runtime ?? new DeliveryContextRuntimeSink(options.pool) }),
    });
    registerPeopleAdminRoutes(app, options.authProvider, new PeopleAdminRepository(options.pool));
    registerCompanyRoutes(app, options.authProvider, options.pool);
    registerCompanyAdminRoutes(app, options.authProvider, options.pool);
    registerQuotaEnvironmentRoutes(app, options.authProvider, options.pool, options.quotaEnvironments);
    registerAgentQuotaRoutes(app, options.authProvider, options.pool);
    const billing = options.billing === undefined ? await configuredBilling()
      : options.billing === null ? { reason: 'disabled' } : { settings: options.billing };
    if ('reason' in billing) app.log.info({ event: 'billing_unconfigured', reason: billing.reason }, 'billing is disabled');
    billingSettings = 'settings' in billing ? billing.settings : undefined;
    registerBillingRoutes(app, options.authProvider, options.pool, billingSettings);
  }
  if (providerAuthentication !== undefined) {
    if (!(options.authProvider instanceof PasswordAuthProvider)) throw new Error('provider authentication requires password authority');
    registerProviderAuthRoutes(app, options.authProvider, providerAuthentication);
    if (options.consoleOrigins?.length) registerProviderAuthSocket(app, options.authProvider, providerAuthentication, options.consoleOrigins);
    else app.addHook('onClose', () => providerAuthentication.shutdown());
  }
  if (options.legacyFleetAdoptionService !== undefined) {
    if (!(options.authProvider instanceof PasswordAuthProvider)) throw new Error('legacy fleet adoption requires password authority');
    registerLegacyFleetAdoptionRoutes(app, options.authProvider, options.legacyFleetAdoptionService);
  }
  if (options.bootstrapProviders !== undefined) {
    registerBootstrapRoutes(app, options.bootstrapProviders.bootstrap, options.bootstrapProviders.normal, new BootstrapRepository(options.pool));
    registerFleetCredentialRoutes(app, options.bootstrapProviders);
  }
  registerGatewayHealthRoutes(app, options, repository);

  const publishHandler = coreRoutes.registerPublishRoutes();

  const agentProfiles = registerConsoleRoutes(app, { ...consoleRoutes, options: { ...consoleRoutes.options, planLimits: billingSettings !== undefined,
    ...(agentAuthentication === undefined ? {} : { recoveryPreflight: agentAuthentication.recoveryPreflight }) } }, publishHandler);

  if (fleetBinding !== undefined) {
    registerFleetOperationRoutes(app, options.authProvider, fleetBinding, fleetCapability, billingSettings === undefined ? undefined : options.pool);
  } else {
    registerFleetCapabilityRoute(app, options.authProvider, { available: false, actions: [], placements: [], reason: 'executor_unconfigured' });
  }
  registerFleetHostRoutes(app, options.authProvider, options.pool, fleetCapability, undefined, undefined, backupStorage);

  registerConsolePublishIntentRoutes(
    app, options, repository, consolePublishTelemetry,
  );

  registerChainGateRoutes(app, options, repository);
  registerAgentEmissionRoutes(app, options.authProvider, repository);
  if (options.blobs !== undefined) {
    await prepareBlobDirectory(options.blobs);
    registerBlobRoutes(app, options, repository, options.blobs);
  }

  await coreRoutes.registerRuntimeRoutes(agentProfiles);

  if (options.humanMcp !== undefined) {
    await registerHumanMcp(app, options.humanMcp, repository, options.pool, consolePublishTelemetry);
  }

  return app;
}
