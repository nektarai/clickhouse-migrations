import fs from 'fs';

/** Options for {@link validate_migrations}. */
export interface ValidateOptions {
  /** Accept numbering with gaps (still requires unique, positive versions). */
  allow_gaps?: boolean;
}

/** Result of {@link validate_migrations}: `errors` is empty when the directory is valid. */
export interface ValidateResult {
  count: number;
  errors: string[];
}

/** A migration file and the version parsed from its name. */
export interface VersionedFile {
  version: number;
  file: string;
}

const NAME = /^(\d+)_.+\.sql$/;

/** Groups migrations by version and returns only the versions used by more than one file, in ascending order. */
const find_duplicate_versions = (migrations: VersionedFile[]): { version: number; files: string[] }[] => {
  const by_version = new Map<number, string[]>();
  for (const { version, file } of migrations) {
    by_version.set(version, [...(by_version.get(version) ?? []), file]);
  }
  return [...by_version]
    .filter(([, files]) => files.length > 1)
    .map(([version, files]) => ({ version, files: files.sort() }))
    .sort((a, b) => a.version - b.version);
};

const read_migration_dir = (migrations_home: string): string[] => {
  try {
    return fs.readdirSync(migrations_home);
  } catch {
    throw new Error(`no migration directory ${migrations_home}. Please create it.`);
  }
};

/**
 * Checks that the `.sql` files in a migrations directory are named `<number>_<name>.sql`
 * with unique versions numbered consecutively from 1. The number may be any width
 * (`1_init.sql`, `00001_init.sql` and `10000_x.sql` are all fine); versions compare numerically.
 *
 * Throws only if the directory cannot be read.
 */
const validate_migrations = (migrations_home: string, { allow_gaps = false }: ValidateOptions = {}): ValidateResult => {
  const errors: string[] = [];
  const migrations: VersionedFile[] = [];

  for (const file of read_migration_dir(migrations_home).sort()) {
    if (!file.endsWith('.sql')) {
      continue;
    }
    const match = NAME.exec(file);
    const version = match ? Number(match[1]) : 0;
    if (!version) {
      errors.push(`Invalid name '${file}': expected a positive number, '_', a name, '.sql' (example: 1_init.sql)`);
      continue;
    }
    migrations.push({ version, file });
  }

  for (const { version, files } of find_duplicate_versions(migrations)) {
    errors.push(`Duplicate number ${version}: ${files.join(', ')}`);
  }

  if (!allow_gaps) {
    const versions = [...new Set(migrations.map((m) => m.version))].sort((a, b) => a - b);
    const gap = versions.findIndex((version, i) => version !== i + 1);
    if (gap !== -1) {
      const found = migrations.filter((m) => m.version === versions[gap]).map((m) => m.file);
      errors.push(`Non-consecutive number: expected ${gap + 1}, found ${found.join(', ')}`);
    }
  }

  return { count: migrations.length, errors };
};

export { find_duplicate_versions, read_migration_dir, validate_migrations };
