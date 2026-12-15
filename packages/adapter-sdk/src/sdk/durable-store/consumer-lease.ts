import { constants, lstatSync, unlinkSync, type BigIntStats } from "node:fs";
import { mkdir, open, readFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { ConsumerLeaseError } from "../errors.js";

const BOOT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const STARTTIME = /^[0-9]{1,20}$/u;

interface LockOwner { pid?: unknown; boot_id?: unknown; starttime?: unknown }

async function readBootId(): Promise<string | undefined> {
  const bootId = (await readFile("/proc/sys/kernel/random/boot_id", "utf8").catch(() => "")).trim();
  return BOOT_ID.test(bootId) ? bootId : undefined;
}

async function processStarttime(pid: number): Promise<string | null | undefined> {
  const stat = await readFile(`/proc/${String(pid)}/stat`, "utf8").catch(() => undefined);
  const end = stat?.lastIndexOf(")") ?? -1;
  if (stat === undefined || end < 0) return undefined;
  const fields = stat.slice(end + 1).trim().split(/\s+/u);
  if (fields[0] === "Z" || fields[0] === "X") return null;
  const starttime = fields[19];
  return starttime !== undefined && STARTTIME.test(starttime) ? starttime : undefined;
}

function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function ownerIsStale(owner: LockOwner, bootId: string | undefined, mtimeNs: bigint): Promise<boolean> {
  const { pid, starttime, boot_id: previousBoot } = owner;
  if (typeof pid !== "number" || !pidIsAlive(pid)) return true;
  if (bootId !== undefined && typeof previousBoot === "string" && BOOT_ID.test(previousBoot) && bootId !== previousBoot) return true;
  const currentStarttime = await processStarttime(pid);
  if (currentStarttime === null) return true;
  if (typeof starttime === "string" && STARTTIME.test(starttime)) {
    return currentStarttime !== undefined && currentStarttime !== starttime;
  }
  if (previousBoot !== undefined || starttime !== undefined) return false;
  const stat = await readFile("/proc/stat", "utf8").catch(() => "");
  const bootTime = /^btime[ \t]+([0-9]{1,20})$/mu.exec(stat)?.[1];
  return bootTime !== undefined && mtimeNs < BigInt(bootTime) * 1_000_000_000n;
}

function unlinkCurrent(path: string, expected: BigIntStats): void {
  const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (current?.dev === expected.dev && current.ino === expected.ino
      && current.ctimeNs === expected.ctimeNs && current.mtimeNs === expected.mtimeNs) unlinkSync(path);
}

async function reclaimStale(path: string, bootId: string | undefined): Promise<boolean> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (handle === undefined) return true;
  try {
    const metadata = await handle.stat({ bigint: true });
    if (!metadata.isFile()) return false;
    const raw = await handle.readFile("utf8");
    let owner: LockOwner | null;
    try { owner = JSON.parse(raw) as LockOwner | null; }
    catch { owner = null; }
    const stale = owner === null ? Date.now() - Number(metadata.mtimeMs) > 30_000 : await ownerIsStale(owner, bootId, metadata.mtimeNs);
    if (!stale) return false;
    try { unlinkCurrent(path, metadata); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return true;
  } finally { await handle.close(); }
}

/** Cross-process guard for one long-lived consumer per stable alias. */
export class ConsumerLease {
  private released = false;

  private constructor(
    private readonly path: string,
    private readonly handle: FileHandle,
  ) {}

  static async acquire(stateDirectory: string, alias: string, instanceId: string): Promise<ConsumerLease> {
    await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
    const path = join(stateDirectory, `.consumer-${alias}.lock`);
    const [bootId, starttime] = await Promise.all([readBootId(), processStarttime(process.pid)]);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const handle = await open(path, "wx", 0o600).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        return undefined;
      });
      if (handle === undefined) {
        if (await reclaimStale(path, bootId)) continue;
        throw new ConsumerLeaseError(`A consumer already owns stable alias '${alias}'`);
      }
      const lease = new ConsumerLease(path, handle);
      try {
        const owner = { pid: process.pid, instance_id: instanceId, boot_id: bootId, starttime: starttime ?? undefined };
        await handle.writeFile(`${JSON.stringify(owner)}\n`, "utf8");
        await handle.sync();
        return lease;
      } catch (error) { await lease.release(); throw error; }
    }
    throw new ConsumerLeaseError(`Could not acquire consumer lease for '${alias}'`);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    try { unlinkCurrent(this.path, await this.handle.stat({ bigint: true })); }
    catch { return; }
    finally { await this.handle.close().catch(() => undefined); }
  }
}
