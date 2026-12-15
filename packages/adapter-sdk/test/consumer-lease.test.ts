import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ConsumerLease } from '../src/sdk/durable-store/consumer-lease.js';

const linuxOnly = { skip: process.platform !== 'linux' };
const alias = 'stable_agent';
const otherBoot = '11111111-1111-4111-8111-111111111111';

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cauce-consumer-lease-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, `.consumer-${alias}.lock`);
  return { path, acquire: () => ConsumerLease.acquire(directory, alias, 'new-instance'),
    write: (record: object) => writeFile(path, JSON.stringify(record), { mode: 0o600 }) };
}

async function identity(pid: number) {
  const stat = await readFile(`/proc/${String(pid)}/stat`, 'utf8');
  const boot = await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
  return { pid, instance_id: 'old-instance', boot_id: boot.trim(),
    starttime: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] };
}

test('consumer lease replaces a recycled PID whose process starttime changed', linuxOnly, async t => {
  const lock = await fixture(t);
  const current = await identity(process.pid);
  await lock.write({ ...current, starttime: '0' });
  const lease = await lock.acquire();
  try {
    assert.deepEqual(JSON.parse(await readFile(lock.path, 'utf8')), { ...current, instance_id: 'new-instance' });
  } finally { await lease.release(); }
});

test('consumer lease preserves the same live process even with parentheses in its name', linuxOnly, async t => {
  const lock = await fixture(t);
  const child = spawn(process.execPath, ['-e', 'process.title = "owner ) lease"; console.log("ready"); setInterval(() => {}, 1e4)']);
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  await once(child.stdout, 'data');
  assert.ok(child.pid);
  const owner = await identity(child.pid);
  await lock.write(owner);
  await assert.rejects(lock.acquire(), /already owns stable alias/u);
  assert.deepEqual(JSON.parse(await readFile(lock.path, 'utf8')), owner);
  await lock.write({ ...owner, starttime: '0' });
  const lease = await lock.acquire();
  await lease.release();
});

test('consumer lease replaces an owner from a different boot even when its PID and starttime match', linuxOnly, async t => {
  const lock = await fixture(t);
  await lock.write({ ...await identity(process.pid), boot_id: otherBoot });
  const lease = await lock.acquire();
  await lease.release();
});

test('legacy consumer lease preserves a live non-Node owner from the current boot', linuxOnly, async t => {
  const lock = await fixture(t);
  const child = spawn('/bin/sleep', ['60']);
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  await once(child, 'spawn');
  assert.ok(child.pid);
  const owner = { pid: child.pid, instance_id: 'old-instance' };
  await lock.write(owner);
  await assert.rejects(lock.acquire(), /already owns stable alias/u);
  assert.deepEqual(JSON.parse(await readFile(lock.path, 'utf8')), owner);
});

test('legacy consumer lease denies a second owner even when the open lock predates boot', linuxOnly, async t => {
  const lock = await fixture(t);
  const child = spawn(process.execPath, ['-e', `
    const fs = require('node:fs');
    const fd = fs.openSync(process.argv[1], 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, instance_id: 'old-instance' }));
    console.log('ready');
    setInterval(() => {}, 1e4);
  `, lock.path]);
  const exited = once(child, 'exit');
  t.after(async () => { child.kill(); await exited; });
  await once(child.stdout, 'data');
  const kernel = await readFile('/proc/stat', 'utf8');
  const boot = Number(/^btime ([0-9]+)$/mu.exec(kernel)?.[1]);
  assert.ok(boot > 0);
  const before = await stat(lock.path);
  await utimes(lock.path, before.atime, boot - 1);
  await assert.rejects(async () => {
    const lease = await lock.acquire();
    await lease.release();
  }, /legacy lock.*Stop the executor or service.*docs\/operacion\.md/u);
  assert.equal((await stat(lock.path)).ino, before.ino);
  assert.deepEqual(JSON.parse(await readFile(lock.path, 'utf8')), { pid: child.pid, instance_id: 'old-instance' });
});

test('legacy consumer lease replaces a dead owner from the current boot', linuxOnly, async t => {
  const lock = await fixture(t);
  const child = spawn('/bin/true');
  await once(child, 'exit');
  assert.ok(child.pid);
  await lock.write({ pid: child.pid, instance_id: 'old-instance' });
  const lease = await lock.acquire();
  await lease.release();
});

test('consumer lease release preserves a replacement lock', async t => {
  const lock = await fixture(t);
  const lease = await lock.acquire();
  try {
    await rename(lock.path, `${lock.path}.previous`);
    const replacement = { pid: process.pid, instance_id: 'replacement' };
    await lock.write(replacement);
    await lease.release();
    assert.deepEqual(JSON.parse(await readFile(lock.path, 'utf8')), replacement);
  } finally { await lease.release(); }
});
