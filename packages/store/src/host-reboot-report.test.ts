import { describe, expect, it } from 'vitest';
import { FleetOperationSubmissionSchema } from '@cauce/protocol';
import { nextHostBootReport, nextHostRebootAgent, recordHostRebootAttempt, type HostRebootAgent } from './host-reboot-report.js';
import { hostRebootKey, hostRebootStorageKey } from './repository/fleet-operation-host-reboot.js';

const oldBoot = 'ba64c41d-e3de-46b4-9e05-b296e1405bc2';
const newBoot = 'e1451754-e690-4f1f-a0bf-df47ed4a9a5a';
const now = new Date('2026-01-01T00:00:00Z');
const agent = (alias: string, overrides: Partial<HostRebootAgent> = {}): HostRebootAgent => ({
  tenant_id: 'test', alias, eligible: true, live_lease: false, seen_since_boot: false, open_operation: false, ...overrides,
});

describe('host reboot recovery', () => {
  it('arms only on a new signed boot ID and preserves progress across duplicate beats', () => {
    expect(nextHostBootReport({}, undefined, 1, now, false)).toEqual({});
    const first = nextHostBootReport({}, oldBoot, 1, now, true);
    expect(first).toEqual({ boot_id: oldBoot, boot_report_issued_at: 1 });
    const changed = nextHostBootReport(first, newBoot, 2, now, true);
    expect(changed.reboot?.detected_at).toBe(now.toISOString());
    if (changed.reboot === undefined) throw new Error('missing reboot plan');
    const reboot = recordHostRebootAttempt(changed.reboot, agent('kant'), now);
    expect(nextHostBootReport({ ...changed, reboot }, newBoot, 3, now, true).reboot).toEqual(reboot);
    expect(nextHostBootReport({ ...changed, reboot }, oldBoot, 1, now, true).boot_id).toBe(newBoot);
    expect(nextHostBootReport(first, newBoot, 2, now, false).reboot).toBeUndefined();
    expect(nextHostBootReport(changed, undefined, 4, now, true).reboot).toBeUndefined();
    expect(nextHostBootReport(changed, newBoot, 4, now, false).reboot).toBeUndefined();
  });

  it('selects only idle, eligible targets and waits for pre-reboot leases to expire', () => {
    const reboot = { detected_at: now.toISOString(), attempted: [] };
    const oldLease = agent('leased', { live_lease: true });
    const agents = [agent('stopped', { eligible: false }), oldLease, agent('connected', { seen_since_boot: true }),
      agent('failed', { open_operation: true }), agent('ready')];
    expect(nextHostRebootAgent(reboot, agents, now)).toEqual({ target: agent('ready') });
    expect(nextHostRebootAgent(reboot, [oldLease], now)).toEqual({ done: false });
    expect(nextHostRebootAgent(reboot, agents.slice(0, -1).filter(a => a !== oldLease), now)).toEqual({ done: true });
  });

  it('expires a plan at 30 minutes even if the next attempt is deferred', () => {
    const report = nextHostBootReport({ boot_id: oldBoot }, newBoot, 1, now, true);
    if (report.reboot === undefined) throw new Error('missing reboot plan');
    const deadline = new Date(now.getTime() + 30 * 60_000);
    const before = new Date(deadline.getTime() - 1);
    const ready = agent('ready');
    const deferred = { ...report.reboot, next_at: new Date(deadline.getTime() + 20_000).toISOString() };

    expect(nextHostRebootAgent(report.reboot, [ready], before)).toEqual({ target: ready });
    expect(nextHostRebootAgent(deferred, [ready], deadline)).toEqual({ done: true });
    expect(nextHostBootReport(report, newBoot, 2, deadline, true).reboot).toBeUndefined();
  });

  it('spaces attempts by 20 seconds, never repeats an alias in its tenant, and stops at 12', () => {
    const agents = Array.from({ length: 13 }, (_, index) => agent(`agent-${String(index)}`));
    let reboot: Parameters<typeof nextHostRebootAgent>[0] = { detected_at: now.toISOString(), attempted: [] };
    for (const [index, candidate] of agents.slice(0, 12).entries()) {
      const at = new Date(now.getTime() + index * 20_000);
      expect(nextHostRebootAgent(reboot, agents, at)).toEqual({ target: candidate });
      reboot = recordHostRebootAttempt(reboot, candidate, at);
      if (index < 11) expect(nextHostRebootAgent(reboot, agents, new Date(at.getTime() + 19_999))).toEqual({ done: false });
    }
    expect(nextHostRebootAgent(reboot, agents, new Date(now.getTime() + 360_000))).toEqual({ done: true });
  });

  it('keeps the canonical boot key for the longest supported host and alias', () => {
    const host_id = 'h'.repeat(64);
    const alias = 'a'.repeat(64);
    const key = hostRebootKey({ host_id, company_id: 'test', boot_id: newBoot, enrollment_id: oldBoot }, alias);
    expect(FleetOperationSubmissionSchema.parse({ kind: 'start', expected_revision: 0, idempotency_key: key,
      target: { resource: 'agent', tenant_id: 'test', alias }, parameters: {} }).idempotency_key).toBe(key);
    expect(hostRebootStorageKey(key)).toMatch(/^reboot:[a-f0-9]{64}$/u);
  });
});
