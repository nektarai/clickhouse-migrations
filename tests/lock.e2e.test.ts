import { createClient } from '@clickhouse/client';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import { migration } from '../src/migrate';

const execFileAsync = promisify(execFile);
const url = process.env.CH_MIGRATIONS_TEST_URL;
const describeClickHouse = url ? describe : describe.skip;

// Opt in with CH_MIGRATIONS_TEST_URL; fail normally if that server is unavailable.
describeClickHouse('migration lock against ClickHouse', () => {
  const client = createClient({ url });
  let database: string;
  let migrationsDir: string;

  beforeEach(() => {
    database = `migration_lock_test_${crypto.randomUUID().replace(/-/g, '')}`;
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-lock-e2e-'));
    fs.writeFileSync(path.join(migrationsDir, '1_init.sql'), 'CREATE TABLE a (x UInt8) ENGINE = Memory;');
  });

  afterEach(async () => {
    fs.rmSync(migrationsDir, { recursive: true, force: true });
    await client.command({ query: `DROP DATABASE IF EXISTS \`${database}\` SYNC` });
  });

  afterAll(async () => {
    await client.close();
  });

  const cliArgs = (command: 'migrate' | 'status', ...extra: string[]) => [
    path.join(__dirname, '..', 'lib', 'cli.js'),
    command,
    '--host',
    url!,
    '--user',
    'default',
    '--password',
    '',
    '--db',
    database,
    '--migrations-home',
    migrationsDir,
    ...extra,
  ];

  const cli = async (command: 'migrate' | 'status', ...extra: string[]) => {
    const args = cliArgs(command, ...extra);
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, args);
      return { code: 0, stdout, stderr };
    } catch (e: unknown) {
      const { code, stdout, stderr } = e as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  };

  const options = () => ({
    migrations_home: migrationsDir,
    host: url!,
    username: 'default',
    password: '',
    db_name: database,
  });

  const holdLock = async () => {
    await client.command({ query: `CREATE DATABASE IF NOT EXISTS \`${database}\`` });
    const comment = JSON.stringify({ host: 'crashed-host', pid: 1, at: '2026-01-01T00:00:00.000Z' });
    await client.command({
      query: `CREATE TABLE \`${database}\`._migrations_lock (holder String) ENGINE = Memory COMMENT '${comment}'`,
    });
  };

  const lockExists = async () => {
    const result = await client.query({
      query: `SELECT 1 FROM system.tables WHERE database = {database:String} AND name = '_migrations_lock'`,
      query_params: { database },
      format: 'JSONEachRow',
    });
    return (await result.json()).length > 0;
  };

  const appliedVersions = async () => {
    const result = await client.query({
      query: `SELECT version FROM \`${database}\`._migrations ORDER BY version`,
      format: 'JSONEachRow',
    });
    return ((await result.json()) as { version: number }[]).map(({ version }) => version);
  };

  it('fails without applying anything while another run holds the lock', async () => {
    await holdLock();

    const result = await cli('migrate');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('another migration is running (host=crashed-host pid=1');
    expect(result.stderr).toContain(`DROP TABLE \`${database}\`._migrations_lock`);
    expect(await appliedVersions()).toEqual([]);
    expect(await lockExists()).toBe(true);
  });

  it('shows the holder in status', async () => {
    await holdLock();

    const result = await cli('status');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('LOCKED by host=crashed-host pid=1 since 2026-01-01T00:00:00.000Z\n');
  });

  it('releases the lock after a successful run and after a failed one', async () => {
    expect(await cli('migrate')).toMatchObject({ code: 0 });
    expect(await lockExists()).toBe(false);

    fs.writeFileSync(path.join(migrationsDir, '2_broken.sql'), 'SELECT * FROM missing_table;');
    expect(await cli('migrate')).toMatchObject({ code: 1 });
    expect(await lockExists()).toBe(false);
  });

  it('takes over a lock older than --lock-ttl', async () => {
    await holdLock();
    // The server reports the lock's age in whole seconds.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const result = await cli('migrate', '--lock-ttl', '0');
    expect(result.code).toBe(0);
    expect(result.stderr).toContain('taking over a stale migration lock (host=crashed-host pid=1');
    expect(await appliedVersions()).toEqual([1]);
    expect(await lockExists()).toBe(false);
  });

  it('ignores the lock with --no-lock', async () => {
    await holdLock();

    expect(await cli('migrate', '--no-lock')).toMatchObject({ code: 0 });
    expect(await appliedVersions()).toEqual([1]);
    expect(await lockExists()).toBe(true);
  });

  it('rejects an invalid --lock-ttl', async () => {
    const result = await cli('migrate', '--lock-ttl', 'soon');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('--lock-ttl must be a non-negative integer');
  });

  const waitFor = async (condition: () => Promise<boolean>, timeoutMs = 10000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error('timed out waiting for condition');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  it('releases the lock when the CLI receives SIGTERM', async () => {
    fs.writeFileSync(path.join(migrationsDir, '2_slow.sql'), 'SELECT sleep(3);');
    const child = spawn(process.execPath, cliArgs('migrate'), { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));

    await waitFor(lockExists);
    child.kill('SIGTERM');

    expect(await exited).toBe(143);
    expect(stderr).toContain('received SIGTERM; releasing the migration lock.');
    expect(await lockExists()).toBe(false);
  });

  it('keeps a long migration locked past --lock-ttl', async () => {
    // lock_ttl 3 refreshes the lock every second, so it never looks 3s old.
    fs.writeFileSync(path.join(migrationsDir, '2_slow.sql'), 'SELECT sleep(3);');
    const first = migration({ ...options(), lock_ttl: 3 });
    await waitFor(lockExists);
    await new Promise((resolve) => setTimeout(resolve, 2500));

    await expect(migration({ ...options(), lock_ttl: 2 })).rejects.toThrow('another migration is running');
    await first;
    expect(await appliedVersions()).toEqual([1, 2]);
  });

  it('lets exactly one of two concurrent runs apply migrations', async () => {
    // Hold the lock long enough for the second run to reach it.
    fs.writeFileSync(path.join(migrationsDir, '2_slow.sql'), 'SELECT sleep(2);');

    const results = await Promise.allSettled([migration(options()), migration(options())]);

    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String(rejected[0].reason)).toContain('another migration is running');
    expect(await appliedVersions()).toEqual([1, 2]);
    expect(await lockExists()).toBe(false);
  });
});
