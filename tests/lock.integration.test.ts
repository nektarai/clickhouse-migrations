import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';

import { migration, release_migration_lock } from '../src/migrate';

type Command = { query: string };
type LockRow = { comment: string; mtime: number; age: string };

const lock = {
  held: false,
  row: undefined as LockRow | undefined,
  // Simulate the holder releasing the lock between our CREATE and the lookup.
  vanishOnLookup: false,
  dropFails: false,
  // Simulate a CREATE that the server applies but whose response is lost.
  createLostResponse: false,
  // Rows returned by the next lock lookups, before falling back to the current row.
  nextLookups: [] as (LockRow | undefined)[],
  // Runs when the migration executes `SELECT slow`, i.e. while the lock is held.
  duringMigration: undefined as (() => Promise<void> | void) | undefined,
};

const isLockCreate = (query: string) => query.startsWith('CREATE TABLE _migrations_lock');
const isLockDrop = (query: string) => query.startsWith('DROP TABLE IF EXISTS _migrations_lock');

const client = {
  query: jest.fn<(params: { query: string }) => Promise<{ json: () => unknown[] }>>(({ query }) => {
    if (query.includes('system.databases')) {
      return Promise.resolve({ json: () => [{ ok: 1 }] });
    }
    if (query.includes("name = '_migrations_lock'")) {
      if (lock.nextLookups.length > 0) {
        const row = lock.nextLookups.shift();
        return Promise.resolve({ json: () => (row ? [row] : []) });
      }
      if (lock.vanishOnLookup) {
        lock.vanishOnLookup = false;
        lock.held = false;
        return Promise.resolve({ json: () => [] });
      }
      return Promise.resolve({ json: () => (lock.held && lock.row ? [lock.row] : []) });
    }
    return Promise.resolve({ json: () => [] });
  }),
  command: jest.fn<(params: Command) => Promise<object>>(async ({ query }) => {
    if (isLockCreate(query)) {
      if (lock.held) {
        throw Object.assign(new Error('Table already exists'), { code: '57' });
      }
      lock.held = true;
      lock.row = { comment: query.slice(query.indexOf("COMMENT '") + 9, -1), mtime: 1_700_000_000, age: '0' };
      if (lock.createLostResponse) throw new Error('socket hang up');
    }
    if (query === 'SELECT slow') {
      await lock.duringMigration?.();
    }
    if (isLockDrop(query)) {
      if (lock.dropFails) throw new Error('drop denied');
      lock.held = false;
    }
    if (query === 'SELECT broken') {
      throw new Error('syntax error');
    }
    return {};
  }),
  insert: jest.fn(() => Promise.resolve({})),
  close: jest.fn(() => Promise.resolve()),
  ping: jest.fn(() => Promise.resolve()),
};

jest.mock('@clickhouse/client', () => ({ createClient: () => client }));

const holder = JSON.stringify({ host: 'other-host', pid: 7, at: '2026-01-01T00:00:00.000Z' });
const queries = () => client.command.mock.calls.map(([{ query }]) => query);
const migrationQueries = () => queries().filter((q) => q.startsWith('SELECT'));

describe('migration lock', () => {
  let dir: string;
  const options = (extra: Record<string, unknown> = {}) => ({
    migrations_home: dir,
    host: 'http://sometesthost:8123',
    username: 'default',
    password: '',
    db_name: 'analytics',
    ...extra,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(lock, {
      held: false,
      row: undefined,
      vanishOnLookup: false,
      dropFails: false,
      createLostResponse: false,
      nextLookups: [],
      duringMigration: undefined,
    });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-lock-'));
    fs.writeFileSync(path.join(dir, '1_a.sql'), 'SELECT 1;');
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('takes the lock before applying and releases it after', async () => {
    await migration(options());

    const all = queries();
    const create = all.findIndex(isLockCreate);
    expect(create).toBeGreaterThan(all.findIndex((q) => q.startsWith('CREATE TABLE IF NOT EXISTS _migrations')));
    expect(all.indexOf('SELECT 1')).toBeGreaterThan(create);
    expect(isLockDrop(all[all.length - 1])).toBe(true);
    expect(lock.held).toBe(false);
  });

  it('records host, pid and start time in the lock comment', async () => {
    await migration(options());

    const create = queries().find(isLockCreate) ?? '';
    const comment = JSON.parse(create.slice(create.indexOf("COMMENT '") + 9, -1));
    expect(comment).toEqual({ host: os.hostname(), pid: process.pid, at: expect.any(String), id: expect.any(String) });
  });

  it('releases the lock when a migration fails', async () => {
    fs.writeFileSync(path.join(dir, '2_b.sql'), 'SELECT broken;');

    await expect(migration(options())).rejects.toThrow('the migrations 2_b.sql has an error');
    expect(isLockDrop(queries()[queries().length - 1])).toBe(true);
    expect(lock.held).toBe(false);
  });

  it('fails immediately when another run holds a fresh lock', async () => {
    lock.held = true;
    lock.row = { comment: holder, mtime: 1_700_000_000, age: '30' };

    await expect(migration(options())).rejects.toThrow(
      'another migration is running (host=other-host pid=7 since 2026-01-01T00:00:00.000Z). If it crashed, run: DROP TABLE `analytics`._migrations_lock',
    );
    expect(migrationQueries()).toEqual([]);
    expect(queries().some(isLockDrop)).toBe(false);
    expect(client.insert).not.toHaveBeenCalled();
    expect(lock.held).toBe(true);
  });

  it('takes over a lock older than lock_ttl', async () => {
    lock.held = true;
    lock.row = { comment: holder, mtime: 1_700_000_000, age: '61' };

    await migration(options({ lock_ttl: 60 }));

    expect(console.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.stringContaining('taking over a stale migration lock (host=other-host pid=7'),
      expect.anything(),
    );
    expect(queries().filter(isLockCreate)).toHaveLength(2);
    expect(migrationQueries()).toEqual(['SELECT 1']);
    expect(lock.held).toBe(false);
  });

  it('does not treat a lock without a modification time as stale', async () => {
    lock.held = true;
    lock.row = { comment: holder, mtime: 0, age: '999999' };

    await expect(migration(options({ lock_ttl: 0 }))).rejects.toThrow('another migration is running');
    expect(migrationQueries()).toEqual([]);
  });

  it('retries once when the lock is released between create and lookup', async () => {
    lock.held = true;
    lock.vanishOnLookup = true;

    await migration(options());

    expect(queries().filter(isLockCreate)).toHaveLength(2);
    expect(migrationQueries()).toEqual(['SELECT 1']);
  });

  it('skips the lock with no_lock', async () => {
    lock.held = true;
    lock.row = { comment: holder, mtime: 1_700_000_000, age: '30' };

    await migration(options({ no_lock: true }));

    expect(queries().some(isLockCreate)).toBe(false);
    expect(queries().some(isLockDrop)).toBe(false);
    expect(migrationQueries()).toEqual(['SELECT 1']);
  });

  it('keeps the migration error when releasing the lock also fails', async () => {
    fs.writeFileSync(path.join(dir, '2_b.sql'), 'SELECT broken;');
    lock.dropFails = true;

    await expect(migration(options())).rejects.toThrow('the migrations 2_b.sql has an error');
    expect(console.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.stringContaining("can't release the migration lock (drop denied)"),
      expect.anything(),
    );
  });

  it('wraps other errors from creating the lock table', async () => {
    const original = client.command.getMockImplementation();
    client.command.mockImplementation(({ query }) =>
      isLockCreate(query) ? Promise.reject(new Error('ACCESS_DENIED')) : Promise.resolve({}),
    );

    try {
      await expect(migration(options())).rejects.toThrow("can't create the _migrations_lock table.");
      expect(migrationQueries()).toEqual([]);
    } finally {
      if (original) client.command.mockImplementation(original);
    }
  });

  it('refreshes the lock while a long migration runs', async () => {
    fs.writeFileSync(path.join(dir, '2_slow.sql'), 'SELECT slow;');
    lock.duringMigration = () => new Promise((resolve) => setTimeout(resolve, 1300));

    // lock_ttl 3 refreshes every second.
    await migration(options({ lock_ttl: 3 }));

    const create = queries().find(isLockCreate) ?? '';
    const refresh = queries().filter((q) => q.startsWith('ALTER TABLE _migrations_lock MODIFY COMMENT'));
    expect(refresh.length).toBeGreaterThanOrEqual(1);
    expect(refresh[0].slice(refresh[0].indexOf("COMMENT '"))).toBe(create.slice(create.indexOf("COMMENT '")));
    expect(lock.held).toBe(false);
  });

  it('leaves a lock in place that another run took over', async () => {
    fs.writeFileSync(path.join(dir, '2_slow.sql'), 'SELECT slow;');
    lock.duringMigration = () => {
      lock.row = { comment: holder, mtime: 1_700_000_000, age: '0' };
    };

    await migration(options());

    expect(queries().some(isLockDrop)).toBe(false);
    expect(lock.held).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.stringContaining('taken over by another run'),
      expect.anything(),
    );
  });

  it('drops its own lock when CREATE succeeded but the response was lost', async () => {
    lock.createLostResponse = true;

    await expect(migration(options())).rejects.toThrow("can't create the _migrations_lock table.");
    expect(queries().some(isLockDrop)).toBe(true);
    expect(lock.held).toBe(false);
    expect(migrationQueries()).toEqual([]);
  });

  it('does not drop a stale lock that changed before the takeover', async () => {
    lock.held = true;
    lock.row = { comment: holder, mtime: 1_700_000_000, age: '30' };
    // The first lookup sees a stale lock; the re-check sees it refreshed.
    lock.nextLookups = [{ comment: holder, mtime: 1_700_000_000, age: '120' }];

    await expect(migration(options({ lock_ttl: 60 }))).rejects.toThrow('another migration is running');
    expect(queries().some(isLockDrop)).toBe(false);
    expect(migrationQueries()).toEqual([]);
  });

  it('release_migration_lock() drops the lock held by a running migration', async () => {
    fs.writeFileSync(path.join(dir, '2_slow.sql'), 'SELECT slow;');
    let heldDuringRun = true;
    lock.duringMigration = async () => {
      await release_migration_lock();
      heldDuringRun = lock.held;
    };

    await migration(options());

    expect(heldDuringRun).toBe(false);
    // The run's own release is a no-op afterwards.
    expect(queries().filter(isLockDrop)).toHaveLength(1);
  });

  it('release_migration_lock() resolves when nothing is held', async () => {
    await expect(release_migration_lock()).resolves.toBeUndefined();
    expect(client.command).not.toHaveBeenCalled();
  });

  it.each([-1, 1.5, Number.NaN])('rejects lock_ttl %p', async (lock_ttl) => {
    await expect(migration(options({ lock_ttl }))).rejects.toThrow('lock_ttl must be a non-negative integer');
    expect(client.command).not.toHaveBeenCalled();
  });
});
