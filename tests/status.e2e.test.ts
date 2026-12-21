import { createClient } from '@clickhouse/client';
import crypto from 'crypto';
import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
const url = process.env.CH_MIGRATIONS_TEST_URL;
const describeClickHouse = url ? describe : describe.skip;

// Opt in with CH_MIGRATIONS_TEST_URL; fail normally if that server is unavailable.
describeClickHouse('status command against ClickHouse', () => {
  const client = createClient({ url });
  let database: string;
  let migrationsDir: string;

  beforeEach(() => {
    database = `migration_status_test_${crypto.randomUUID().replace(/-/g, '')}`;
    migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-status-e2e-'));
    fs.writeFileSync(path.join(migrationsDir, '1_init.sql'), 'CREATE TABLE a (x UInt8) ENGINE = Memory;');
    fs.writeFileSync(path.join(migrationsDir, '2_more.sql'), 'CREATE TABLE b (x UInt8) ENGINE = Memory;');
  });

  afterEach(async () => {
    fs.rmSync(migrationsDir, { recursive: true, force: true });
    await client.command({ query: `DROP DATABASE IF EXISTS \`${database}\` SYNC` });
  });

  afterAll(async () => {
    await client.close();
  });

  const cli = async (command: 'migrate' | 'status', ...extra: string[]) => {
    const args = [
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
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, args);
      return { code: 0, stdout, stderr };
    } catch (e: unknown) {
      const { code, stdout, stderr } = e as { code: number; stdout: string; stderr: string };
      return { code, stdout, stderr };
    }
  };

  const databaseExists = async () => {
    const result = await client.query({
      query: 'SELECT name FROM system.databases WHERE name = {database:String}',
      query_params: { database },
      format: 'JSONEachRow',
    });
    return (await result.json()).length > 0;
  };

  it('reports a fresh database as pending without creating it', async () => {
    const result = await cli('status');

    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toBe('pending  1_init.sql\npending  2_more.sql\n0 applied, 2 pending\n');
    expect(await databaseExists()).toBe(false);
  });

  it('exits 1 with --fail-on-pending when migrations are pending', async () => {
    expect(await cli('status', '--fail-on-pending')).toMatchObject({ code: 1 });
  });

  it('reports applied migrations after migrate', async () => {
    expect(await cli('migrate')).toMatchObject({ code: 0 });

    const result = await cli('status', '--fail-on-pending');
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toBe('applied  1_init.sql\napplied  2_more.sql\n2 applied, 0 pending\n');
  });

  it('exits 1 when an applied migration was changed or removed', async () => {
    expect(await cli('migrate')).toMatchObject({ code: 0 });
    fs.appendFileSync(path.join(migrationsDir, '1_init.sql'), '\n-- edited');
    fs.rmSync(path.join(migrationsDir, '2_more.sql'));
    fs.writeFileSync(path.join(migrationsDir, '3_new.sql'), 'SELECT 1;');

    const result = await cli('status');
    expect(result).toMatchObject({ code: 1 });
    expect(result.stdout).toBe(
      'CHANGED  1_init.sql\npending  3_new.sql\nREMOVED  2_more.sql\n0 applied, 1 pending, 1 changed, 1 removed\n',
    );
  });

  it('reads _migrations from a database whose name contains a dot', async () => {
    database = `${database}.dotted`;
    expect(await cli('migrate')).toMatchObject({ code: 0 });

    const result = await cli('status', '--fail-on-pending');
    expect(result).toMatchObject({ code: 0 });
    expect(result.stdout).toBe('applied  1_init.sql\napplied  2_more.sql\n2 applied, 0 pending\n');
  });
});
