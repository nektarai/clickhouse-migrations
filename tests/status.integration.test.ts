import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

import { migration, migration_status } from '../src/migrate';
import { heldLockRows, isLockLookup } from './lock-mock';

type Row = { version: number; checksum: string; migration_name: string };

let tableExists = true;
let lockComment: string | undefined;
let appliedRows: Row[] = [];

type QueryParams = { query: string; query_params?: Record<string, unknown>; format?: string };

const command = jest.fn<(params: { query: string }) => Promise<object>>(() => Promise.resolve({}));

const client = {
  query: jest.fn<(params: QueryParams) => Promise<{ json: () => unknown[] }>>((params) => {
    if (isLockLookup(params.query)) {
      return Promise.resolve({ json: () => heldLockRows(command.mock.calls) });
    }
    if (params.query.includes('system.tables')) {
      const rows = [
        ...(tableExists ? [{ name: '_migrations', comment: '' }] : []),
        ...(lockComment === undefined ? [] : [{ name: '_migrations_lock', comment: lockComment }]),
      ];
      return Promise.resolve({ json: () => rows });
    }
    if (params.query.includes('system.databases')) {
      return Promise.resolve({ json: () => [{ ok: 1 }] });
    }
    return Promise.resolve({ json: () => appliedRows });
  }),
  command,
  insert: jest.fn(() => Promise.resolve({})),
  close: jest.fn(() => Promise.resolve()),
  ping: jest.fn(() => Promise.resolve()),
};

jest.mock('@clickhouse/client', () => ({ createClient: () => client }));

const md5 = (content: string) => crypto.createHash('md5').update(content).digest('hex');

describe('migration_status', () => {
  let dir: string;
  const options = () => ({
    migrations_home: dir,
    host: 'http://sometesthost:8123',
    username: 'default',
    password: '',
    db_name: 'analytics',
  });

  beforeEach(() => {
    jest.clearAllMocks();
    tableExists = true;
    lockComment = undefined;
    appliedRows = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-status-'));
    fs.writeFileSync(path.join(dir, '1_init.sql'), 'CREATE TABLE a (x UInt8) ENGINE = Memory;');
    fs.writeFileSync(path.join(dir, '2_more.sql'), 'CREATE TABLE b (x UInt8) ENGINE = Memory;');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('reports every file as pending without creating anything when _migrations is missing', async () => {
    tableExists = false;

    await expect(migration_status(options())).resolves.toEqual({
      migrations: [
        { version: 1, file: '1_init.sql', state: 'pending' },
        { version: 2, file: '2_more.sql', state: 'pending' },
      ],
      removed: [],
    });
    expect(client.command).not.toHaveBeenCalled();
    expect(client.insert).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('reads _migrations from the named database', async () => {
    await migration_status(options());

    expect(client.query).toHaveBeenNthCalledWith(2, {
      query: 'SELECT version, checksum, migration_name FROM {db_name:Identifier}._migrations ORDER BY version',
      query_params: { db_name: 'analytics' },
      format: 'JSONEachRow',
    });
  });

  it('classifies applied, pending, changed and removed migrations', async () => {
    fs.writeFileSync(path.join(dir, '3_last.sql'), 'SELECT 1;');
    appliedRows = [
      { version: 1, checksum: md5('CREATE TABLE a (x UInt8) ENGINE = Memory;'), migration_name: '1_init.sql' },
      { version: 2, checksum: md5('edited since'), migration_name: '2_more.sql' },
      { version: 7, checksum: md5('gone'), migration_name: '7_gone.sql' },
    ];

    await expect(migration_status(options())).resolves.toEqual({
      migrations: [
        { version: 1, file: '1_init.sql', state: 'applied' },
        { version: 2, file: '2_more.sql', state: 'changed' },
        { version: 3, file: '3_last.sql', state: 'pending' },
      ],
      removed: ['7_gone.sql'],
    });
    expect(client.command).not.toHaveBeenCalled();
  });

  it('reports who holds the migration lock without touching it', async () => {
    lockComment = JSON.stringify({ host: 'ci-runner', pid: 42, at: '2026-01-01T00:00:00.000Z' });

    const status = await migration_status(options());

    expect(status.lock).toEqual({ holder: 'host=ci-runner pid=42', since: '2026-01-01T00:00:00.000Z' });
    expect(client.command).not.toHaveBeenCalled();
  });

  it('omits lock when no run holds it', async () => {
    expect((await migration_status(options())).lock).toBeUndefined();
  });

  it('rejects duplicate versions like migrate does', async () => {
    fs.writeFileSync(path.join(dir, '2_dupe.sql'), 'SELECT 1;');

    await expect(migration_status(options())).rejects.toThrow('duplicate migration version 2');
    expect(client.query).not.toHaveBeenCalled();
  });

  it('closes the connection when the query fails', async () => {
    client.query.mockImplementationOnce(() => Promise.reject(new Error('boom')));

    await expect(migration_status(options())).rejects.toThrow("can't check whether analytics._migrations exists.");
    expect(client.close).toHaveBeenCalledTimes(1);
  });
});

describe('migrate refuses drift before applying anything', () => {
  let dir: string;

  beforeEach(() => {
    jest.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-status-'));
    fs.writeFileSync(path.join(dir, '1_init.sql'), 'SELECT 1;');
    fs.writeFileSync(path.join(dir, '2_pending.sql'), 'SELECT 2;');
    fs.writeFileSync(path.join(dir, '3_changed.sql'), 'SELECT 3;');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('does not apply a pending migration when a later applied one was changed', async () => {
    appliedRows = [
      { version: 1, checksum: md5('SELECT 1;'), migration_name: '1_init.sql' },
      { version: 3, checksum: md5('SELECT 3 -- original;'), migration_name: '3_changed.sql' },
    ];

    await expect(
      migration({
        migrations_home: dir,
        host: 'http://sometesthost:8123',
        username: 'default',
        password: '',
        db_name: 'analytics',
      }),
    ).rejects.toThrow("a migration file should't be changed after apply. Please, restore content of the 3_changed.sql");
    expect(client.insert).not.toHaveBeenCalled();
    // CREATE DATABASE, CREATE TABLE _migrations, then take and release the lock.
    expect(client.command).toHaveBeenCalledTimes(4);
    expect(client.command).toHaveBeenLastCalledWith({ query: 'DROP TABLE IF EXISTS _migrations_lock SYNC' });
  });
});
