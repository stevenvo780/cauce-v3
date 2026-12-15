interface AgentIdentity { tenant_id: string; alias: string }

export interface HostRebootAgent extends AgentIdentity {
  eligible: boolean;
  live_lease: boolean;
  seen_since_boot: boolean;
  open_operation: boolean;
}

export interface HostRebootPlan {
  detected_at: string;
  attempted: AgentIdentity[];
  next_at?: string;
}

export interface HostBootReport {
  boot_id?: string;
  boot_report_issued_at?: number;
  reboot?: HostRebootPlan;
}

const HOST_REBOOT_TTL_MS = 30 * 60_000;

export function hostRebootPlanExpired(plan: HostRebootPlan, now: Date): boolean {
  const detectedAt = Date.parse(plan.detected_at);
  return !Number.isFinite(detectedAt) || now.getTime() >= detectedAt + HOST_REBOOT_TTL_MS;
}

export function nextHostBootReport(previous: HostBootReport, bootId: string | undefined, issuedAt: number, now: Date,
  enabled: boolean): HostBootReport {
  const stale = issuedAt < (previous.boot_report_issued_at ?? 0);
  if (stale && enabled) return previous;
  const latest = stale ? previous.boot_id : bootId ?? previous.boot_id;
  const report: HostBootReport = latest === undefined ? {} : { boot_id: latest,
    boot_report_issued_at: stale || bootId === undefined ? previous.boot_report_issued_at ?? issuedAt : issuedAt };
  if (!enabled || bootId === undefined || previous.boot_id === undefined) return report;
  if (bootId !== previous.boot_id) return { ...report, reboot: { detected_at: now.toISOString(), attempted: [] } };
  return previous.reboot === undefined || hostRebootPlanExpired(previous.reboot, now) ? report : { ...report, reboot: previous.reboot };
}

export function nextHostRebootAgent(plan: HostRebootPlan, agents: readonly HostRebootAgent[], now: Date):
  { target: HostRebootAgent } | { done: boolean } {
  if (hostRebootPlanExpired(plan, now) || plan.attempted.length >= 12) return { done: true };
  if (plan.next_at !== undefined && now.getTime() < Date.parse(plan.next_at)) return { done: false };
  const eligible = agents.filter(agent => agent.eligible && !agent.seen_since_boot && !agent.open_operation
    && !plan.attempted.some(attempt => attempt.tenant_id === agent.tenant_id && attempt.alias === agent.alias));
  const target = eligible.find(agent => !agent.live_lease);
  return target === undefined ? { done: eligible.length === 0 } : { target };
}

export function recordHostRebootAttempt(plan: HostRebootPlan, { tenant_id, alias }: AgentIdentity, now: Date): HostRebootPlan {
  return { ...plan, attempted: [...plan.attempted, { tenant_id, alias }], next_at: new Date(now.getTime() + 20_000).toISOString() };
}
