import { createClient } from '@clickhouse/client';
import type { ClickHouseClient, ClickHouseClientConfigOptions } from '@clickhouse/client';
import { Command } from 'commander';
import fs from 'fs';
import crypto from 'crypto';

import { parse_migration_sql, substitute_env } from './sql-parse';
import { find_duplicate_versions, read_migration_dir, validate_migrations } from './validate';
import { VERSION } from './version';

const log = (type: 'info' | 'error' = 'info', message: string, error?: string) => {
  if (type === 'info') {
    console.log('\x1b[36m', `clickhouse-migrations :`, '\x1b[0m', message);
  } else {
    console.error('\x1b[36m', `clickhouse-migrations :`, '\x1b[31m', `Error: ${message}`, error ? `\n\n ${error}` : '');
  }
};

const connect = (
  url: string,
  username: string,
  password: string,
  db_name?: string,
  timeout?: string,
  ca_cert?: string,
  cert?: string,
  key?: string,
): ClickHouseClient => {
  const db_params: ClickHouseClientConfigOptions = {
    url,
    username,
    password,
    application: 'clickhouse-migrations',
  };

  if (db_name) {
    db_params.database = db_name;
  }

  if (timeout) {
    db_params.request_timeout = Number(timeout);
  }

  if (ca_cert) {
    try {
      if (cert && key) {
        db_params.tls = {
          ca_cert: fs.readFileSync(ca_cert),
          cert: fs.readFileSync(cert),
          key: fs.readFileSync(key),
        };
      } else {
        db_params.tls = {
          ca_cert: fs.readFileSync(ca_cert),
        };
      }
    } catch (e: unknown) {
      throw new Error('Failed to read CA certificate file for TLS connection.', { cause: e });
    }
  }
  return createClient(db_params);
};

const create_db = async (
  host: string,
  username: string,
  password: string,
  db_name: string,
  db_engine?: string,
  timeout?: string,
  ca_cert?: string,
  cert?: string,
  key?: string,
  skip_db_creation?: boolean,
): Promise<void> => {
  // Don't specify database name when creating it - connect to default database
  const client = connect(host, username, password, undefined, timeout, ca_cert, cert, key);

  try {
    try {
      await client.ping();
    } catch (e: unknown) {
      throw new Error(`Failed to connect to ClickHouse`, { cause: e });
    }

    if (skip_db_creation) {
      // Database creation is disabled - verify the database already exists.
      let exists = false;
      try {
        const resultSet = await client.query({
          query: `SELECT 1 AS ok FROM system.databases WHERE name = {db_name:String}`,
          query_params: { db_name },
          format: 'JSONEachRow',
        });
        const rows = (await resultSet.json()) as { ok: number }[];
        exists = rows.length > 0;
      } catch (e: unknown) {
        throw new Error(`can't verify that the database ${db_name} exists.`, { cause: e });
      }

      if (!exists) {
        throw new Error(
          `the database ${db_name} doesn't exist and --skip-db-creation is set. Please create the database manually or remove --skip-db-creation.`,
        );
      }
    } else {
      // In open source ClickHouse - default DB engine is "Atomic", for Cloud - "Shared". If not set, appropriate default is used.
      const q = db_engine
        ? `CREATE DATABASE IF NOT EXISTS "${db_name}" ${db_engine}`
        : `CREATE DATABASE IF NOT EXISTS "${db_name}"`;

      try {
        await client.command({
          query: q,
          clickhouse_settings: {
            wait_end_of_query: 1,
          },
        });
      } catch (e: unknown) {
        throw new Error(`can't create the database ${db_name}.`, { cause: e });
      }
    }
  } catch (error: unknown) {
    // Preserve the original failure if closing the connection also fails.
    await client.close().catch(() => undefined);
    throw error;
  }

  await client.close();
};

const init_migration_table = async (client: ClickHouseClient, table_engine: string = 'MergeTree'): Promise<void> => {
  const q = `CREATE TABLE IF NOT EXISTS _migrations (
      uid UUID DEFAULT generateUUIDv4(),
      version UInt32,
      checksum String,
      migration_name String,
      applied_at DateTime DEFAULT now()
    )
    ENGINE = ${table_engine}
    ORDER BY tuple(applied_at)`;

  try {
    await client.command({
      query: q,
      clickhouse_settings: {
        wait_end_of_query: 1,
      },
    });
  } catch (e: unknown) {
    throw new Error(`can't create the _migrations table.`, { cause: e });
  }
};

const get_migrations = (migrations_home: string): { version: number; file: string }[] => {
  const files = read_migration_dir(migrations_home);

  const migrations: MigrationBase[] = [];
  files.forEach((file: string) => {
    // Manage only .sql files.
    if (!file.endsWith('.sql')) {
      return;
    }

    const version = Number(file.split('_')[0]);

    if (!version) {
      throw new Error(
        `a migration name should start from number, example: 1_init.sql. Please check, if the migration ${file} is named correctly`,
      );
    }

    migrations.push({
      version,
      file,
    });
  });

  if (!migrations) {
    log('error', `no migrations in the ${migrations_home} migrations directory`);
  }

  const duplicate = find_duplicate_versions(migrations)[0];
  if (duplicate) {
    throw new Error(
      `duplicate migration version ${duplicate.version}: ${duplicate.files.join(', ')}. Each migration needs a unique number.`,
    );
  }

  // Order by version.
  migrations.sort((m1, m2) => m1.version - m2.version);

  return migrations;
};

const MIGRATIONS_COLUMNS = 'version, checksum, migration_name';

/** Read applied rows from `_migrations`, in the client's database or in `db_name`. */
const read_applied = async (client: ClickHouseClient, db_name?: string): Promise<MigrationsRowData[]> => {
  try {
    const resultSet = await client.query(
      db_name
        ? {
            query: `SELECT ${MIGRATIONS_COLUMNS} FROM {db_name:Identifier}._migrations ORDER BY version`,
            query_params: { db_name },
            format: 'JSONEachRow',
          }
        : {
            query: `SELECT ${MIGRATIONS_COLUMNS} FROM _migrations ORDER BY version`,
            format: 'JSONEachRow',
          },
    );
    return await resultSet.json();
  } catch (e: unknown) {
    throw new Error(`can't select data from the _migrations table.`, { cause: e });
  }
};

type PlannedMigration = MigrationState & { content: string; checksum: string; applied_name?: string };

/** Compare migration files with applied rows. Reads the files; does not touch ClickHouse. */
const plan_migrations = (
  migrations: MigrationBase[],
  applied: MigrationsRowData[],
  migrations_home: string,
): { migrations: PlannedMigration[]; removed: MigrationsRowData[] } => {
  const applied_by_version = new Map(applied.map((row) => [row.version, row]));
  const file_versions = new Set(migrations.map(({ version }) => version));

  const planned = migrations.map((migration): PlannedMigration => {
    const content = fs.readFileSync(migrations_home + '/' + migration.file).toString();
    const checksum = crypto.createHash('md5').update(content).digest('hex');
    const row = applied_by_version.get(migration.version);
    const state = !row ? 'pending' : row.checksum === checksum ? 'applied' : 'changed';
    return { ...migration, state, content, checksum, applied_name: row?.migration_name };
  });

  return { migrations: planned, removed: applied.filter((row) => !file_versions.has(row.version)) };
};

const apply_migrations = async (
  client: ClickHouseClient,
  migrations: MigrationBase[],
  migrations_home: string,
): Promise<void> => {
  const plan = plan_migrations(migrations, await read_applied(client), migrations_home);

  if (plan.removed.length > 0) {
    throw new Error(
      `a migration file shouldn't be removed after apply. Please, restore the migration ${plan.removed[0].migration_name}.`,
    );
  }

  const changed = plan.migrations.find(({ state }) => state === 'changed');
  if (changed) {
    throw new Error(
      `a migration file should't be changed after apply. Please, restore content of the ${changed.applied_name} migrations.`,
    );
  }

  let applied_migrations = '';

  for (const migration of plan.migrations) {
    if (migration.state === 'applied') {
      continue;
    }
    const { content, checksum } = migration;

    // Parse the entire file before executing its statements. Substitution is
    // opt-in; the checksum above always uses the original file content.
    let queries: string[];
    let settings: Record<string, string>;
    try {
      ({ queries, settings } = parse_migration_sql(substitute_env(content)));
    } catch (e: unknown) {
      throw new Error(`the migration ${migration.file} has an error.`, { cause: e });
    }

    // Keep the established file-wide SET behavior: the last assignment wins,
    // including for queries earlier in the file. Send settings on every request
    // instead of using sessions, whose state is lost if a load balancer routes
    // the next query to another server. Per-query settings also override host
    // URL defaults and support HTTP parameters such as wait_end_of_query.
    for (const query of queries) {
      try {
        await client.command({
          query: query,
          clickhouse_settings: settings,
        });
      } catch (e: unknown) {
        if (applied_migrations) {
          log('info', `The migration(s) ${applied_migrations} was successfully applied!`);
        }

        throw new Error(
          `the migrations ${migration.file} has an error. Please, fix it (be sure that already executed parts of the migration would not be run second time) and re-run migration script.`,
          { cause: e },
        );
      }
    }

    try {
      await client.insert({
        table: '_migrations',
        values: [{ version: migration.version, checksum: checksum, migration_name: migration.file }],
        format: 'JSONEachRow',
      });
    } catch (e: unknown) {
      throw new Error(`can't insert a data into the table _migrations.`, { cause: e });
    }

    applied_migrations = applied_migrations ? applied_migrations + ', ' + migration.file : migration.file;
  }

  if (applied_migrations) {
    log('info', `The migration(s) ${applied_migrations} was successfully applied!`);
  } else {
    log('info', `No migrations to apply.`);
  }
};

/** Options object for applying migrations. */
export interface MigrationOptions {
  migrations_home: string;
  host: string;
  username: string;
  password: string;
  db_name: string;
  db_engine?: string;
  table_engine?: string;
  timeout?: string;
  ca_cert?: string;
  cert?: string;
  key?: string;
  skip_db_creation?: boolean;
}

const run_migration = async ({
  migrations_home,
  host,
  username,
  password,
  db_name,
  db_engine,
  table_engine,
  timeout,
  ca_cert,
  cert,
  key,
  skip_db_creation,
}: MigrationOptions): Promise<void> => {
  const migrations = get_migrations(migrations_home);

  await create_db(host, username, password, db_name, db_engine, timeout, ca_cert, cert, key, skip_db_creation);

  const client = connect(host, username, password, db_name, timeout, ca_cert, cert, key);

  try {
    await init_migration_table(client, table_engine);

    await apply_migrations(client, migrations, migrations_home);
  } catch (error: unknown) {
    await client.close().catch(() => undefined);
    throw error;
  }

  await client.close();
};

/** Options object for `migration_status`. It never creates the database or tables. */
export type StatusOptions = Omit<MigrationOptions, 'db_engine' | 'table_engine' | 'skip_db_creation'>;

/** A migration file and how it compares with `_migrations`. */
export interface MigrationState {
  version: number;
  file: string;
  /** `changed` means the file's checksum differs from the one recorded when it was applied. */
  state: 'applied' | 'pending' | 'changed';
}

/** Result of `migration_status`. */
export interface MigrationStatus {
  migrations: MigrationState[];
  /** Names of applied migrations whose files no longer exist. */
  removed: string[];
}

/** Compare the migrations directory with the database without changing anything. */
const migration_status = async ({
  migrations_home,
  host,
  username,
  password,
  db_name,
  timeout,
  ca_cert,
  cert,
  key,
}: StatusOptions): Promise<MigrationStatus> => {
  const migrations = get_migrations(migrations_home);

  // Connect without a database: it may not exist yet, and status must not create it.
  const client = connect(host, username, password, undefined, timeout, ca_cert, cert, key);

  try {
    let has_table: boolean;
    try {
      const resultSet = await client.query({
        query: `SELECT 1 AS ok FROM system.tables WHERE database = {db_name:String} AND name = '_migrations'`,
        query_params: { db_name },
        format: 'JSONEachRow',
      });
      has_table = ((await resultSet.json()) as { ok: number }[]).length > 0;
    } catch (e: unknown) {
      throw new Error(`can't check whether ${db_name}._migrations exists.`, { cause: e });
    }

    const applied = has_table ? await read_applied(client, db_name) : [];
    const plan = plan_migrations(migrations, applied, migrations_home);

    return {
      migrations: plan.migrations.map(({ version, file, state }) => ({ version, file, state })),
      removed: plan.removed.map(({ migration_name }) => migration_name),
    };
  } finally {
    await client.close().catch(() => undefined);
  }
};

// Legacy positional adapter and will be removed in a future major release.
type LegacyMigrationArguments = [
  migrations_home: string,
  host: string,
  username: string,
  password: string,
  db_name: string,
  db_engine?: string,
  table_engine?: string,
  timeout?: string,
  ca_cert?: string,
  cert?: string,
  key?: string,
  skip_db_creation?: boolean,
];

/** Apply migrations, rejecting on failure without exiting the process. */
function migration(options: MigrationOptions): Promise<void>;
/** @deprecated Use migration(options). Positional calls log failures and exit with status 1. */
function migration(...args: LegacyMigrationArguments): Promise<void>;
async function migration(...args: [options: MigrationOptions] | LegacyMigrationArguments): Promise<void> {
  if (typeof args[0] !== 'string') {
    // If the first argument is not a string, assume it's the new options object.
    return run_migration(args[0]);
  }

  // Keep using legacy positional arguments for backward compatibility.
  const [
    migrations_home,
    host,
    username,
    password,
    db_name,
    db_engine,
    table_engine,
    timeout,
    ca_cert,
    cert,
    key,
    skip_db_creation,
  ] = args as LegacyMigrationArguments;
  try {
    await run_migration({
      migrations_home,
      host,
      username,
      password,
      db_name,
      db_engine,
      table_engine,
      timeout,
      ca_cert,
      cert,
      key,
      skip_db_creation,
    });
  } catch (error: unknown) {
    log('error', ...error_detail(error));
    process.exit(1);
  }
}

const error_detail = (error: unknown): [string, string | undefined] => {
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause === undefined) {
    return [message, undefined];
  }
  return [message, cause instanceof Error ? cause.message : String(cause)];
};

/** Connection options shared by every command that talks to ClickHouse. */
const add_connection_options = (cmd: Command): Command =>
  cmd
    .requiredOption('--host <name>', 'Clickhouse hostname (ex: http://clickhouse:8123)', process.env.CH_MIGRATIONS_HOST)
    .requiredOption('--user <name>', 'Username', process.env.CH_MIGRATIONS_USER)
    .requiredOption('--password <password>', 'Password', process.env.CH_MIGRATIONS_PASSWORD)
    .requiredOption('--db <name>', 'Database name', process.env.CH_MIGRATIONS_DB)
    .requiredOption('--migrations-home <dir>', "Migrations' directory", process.env.CH_MIGRATIONS_HOME)
    .option(
      '--timeout <value>',
      'Client request timeout (milliseconds, default value 30000)',
      process.env.CH_MIGRATIONS_TIMEOUT,
    )
    .option('--ca-cert <path>', 'CA certificate file path', process.env.CH_MIGRATIONS_CA_CERT)
    .option('--cert <path>', 'Client certificate file path', process.env.CH_MIGRATIONS_CERT)
    .option('--key <path>', 'Client key file path', process.env.CH_MIGRATIONS_KEY);

const connection_from_cli = (options: CliParameters): StatusOptions => ({
  migrations_home: options.migrationsHome,
  host: options.host,
  username: options.user,
  password: options.password,
  db_name: options.db,
  timeout: options.timeout,
  ca_cert: options.caCert,
  cert: options.cert,
  key: options.key,
});

const print_status = ({ migrations, removed }: MigrationStatus): void => {
  const label = { applied: 'applied', pending: 'pending', changed: 'CHANGED' } as const;
  for (const { file, state } of migrations) {
    console.log(`${label[state]}  ${file}`);
  }
  for (const name of removed) {
    console.log(`REMOVED  ${name}`);
  }

  const count = (state: MigrationState['state']) => migrations.filter((m) => m.state === state).length;
  const summary = [`${count('applied')} applied`, `${count('pending')} pending`];
  if (count('changed')) summary.push(`${count('changed')} changed`);
  if (removed.length) summary.push(`${removed.length} removed`);
  console.log(summary.join(', '));
};

const migrate = () => {
  const program = new Command();

  program.name('clickhouse-migrations').description('ClickHouse migrations.').version(VERSION);

  add_connection_options(program.command('migrate').description('Apply migrations.'))
    .option(
      '--db-engine <value>',
      'ON CLUSTER and/or ENGINE clauses for database (default: "ENGINE=Atomic")',
      process.env.CH_MIGRATIONS_DB_ENGINE,
    )
    .option(
      '--table-engine <value>',
      'Engine for the _migrations table (default: "MergeTree")',
      process.env.CH_MIGRATIONS_TABLE_ENGINE,
    )
    .option('--skip-db-creation', 'Skip database creation', process.env.CH_MIGRATIONS_SKIP_DB_CREATION === 'true')
    .action(async (options: CliParameters) => {
      try {
        await run_migration({
          ...connection_from_cli(options),
          db_engine: options.dbEngine,
          table_engine: options.tableEngine,
          skip_db_creation: options.skipDbCreation,
        });
      } catch (error: unknown) {
        log('error', ...error_detail(error));
        process.exit(1);
      }
    });

  add_connection_options(
    program
      .command('status')
      .description(
        'Show applied, pending, changed and removed migrations without changing anything. Exits 1 if an applied migration was changed or removed.',
      ),
  )
    .option('--fail-on-pending', 'Also exit 1 when migrations are pending')
    .action(async (options: CliParameters & { failOnPending?: boolean }) => {
      let status: MigrationStatus;
      try {
        status = await migration_status(connection_from_cli(options));
      } catch (error: unknown) {
        log('error', ...error_detail(error));
        process.exit(1);
      }

      print_status(status);

      const drift = status.removed.length > 0 || status.migrations.some((m) => m.state === 'changed');
      const pending = status.migrations.some((m) => m.state === 'pending');
      if (drift || (options.failOnPending && pending)) {
        process.exit(1);
      }
    });

  program.parse();
};

export { migrate, migration, migration_status, validate_migrations };
export type { ValidateOptions, ValidateResult } from './validate';
