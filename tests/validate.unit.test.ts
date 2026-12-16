import fs from 'fs';
import os from 'os';
import path from 'path';
import { validate_migrations } from '../src/validate';

let directory: string;

const files = (...names: string[]) => {
  for (const name of names) fs.writeFileSync(path.join(directory, name), 'SELECT 1;');
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-validate-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('validate_migrations', () => {
  it('accepts consecutive numbering from 1', () => {
    files('1_init.sql', '2_more.sql', '3_last.sql');
    expect(validate_migrations(directory)).toEqual({ count: 3, errors: [] });
  });

  it('accepts any number width, including mixed widths', () => {
    files(...Array.from({ length: 10 }, (_, i) => `${i + 1}_m.sql`));
    expect(validate_migrations(directory)).toEqual({ count: 10, errors: [] });
  });

  it('accepts zero-padded numbers', () => {
    files('00001_init.sql', '00002_more.sql');
    expect(validate_migrations(directory)).toEqual({ count: 2, errors: [] });
  });

  it('ignores files that are not .sql', () => {
    files('1_init.sql', 'README.md', 'notes.txt');
    expect(validate_migrations(directory)).toEqual({ count: 1, errors: [] });
  });

  it('accepts an empty directory', () => {
    expect(validate_migrations(directory)).toEqual({ count: 0, errors: [] });
  });

  it('reports duplicate numbers', () => {
    files('1_init.sql', '2_b.sql', '2_a.sql');
    expect(validate_migrations(directory).errors).toEqual(['Duplicate number 2: 2_a.sql, 2_b.sql']);
  });

  it('treats differently padded prefixes of the same number as duplicates', () => {
    files('1_a.sql', '01_b.sql');
    expect(validate_migrations(directory).errors).toEqual(['Duplicate number 1: 01_b.sql, 1_a.sql']);
  });

  it('reports a gap', () => {
    files('1_init.sql', '2_more.sql', '4_gap.sql');
    expect(validate_migrations(directory).errors).toEqual(['Non-consecutive number: expected 3, found 4_gap.sql']);
  });

  it('reports numbering that does not start at 1', () => {
    files('2_init.sql', '3_more.sql');
    expect(validate_migrations(directory).errors).toEqual(['Non-consecutive number: expected 1, found 2_init.sql']);
  });

  it('accepts gaps with allow_gaps', () => {
    files('2_init.sql', '5_more.sql');
    expect(validate_migrations(directory, { allow_gaps: true })).toEqual({ count: 2, errors: [] });
  });

  it('still reports duplicates with allow_gaps', () => {
    files('2_a.sql', '2_b.sql');
    expect(validate_migrations(directory, { allow_gaps: true }).errors).toEqual([
      'Duplicate number 2: 2_a.sql, 2_b.sql',
    ]);
  });

  it.each(['init.sql', '0_zero.sql', '1init.sql', '1_.sql', 'a1_init.sql'])('rejects the name %s', (name) => {
    files(name);
    expect(validate_migrations(directory, { allow_gaps: true }).errors).toEqual([
      `Invalid name '${name}': expected a positive number, '_', a name, '.sql' (example: 1_init.sql)`,
    ]);
  });

  it('reports every problem at once', () => {
    files('1_a.sql', '1_b.sql', '3_c.sql', 'bad.sql');
    expect(validate_migrations(directory)).toEqual({
      count: 3,
      errors: [
        "Invalid name 'bad.sql': expected a positive number, '_', a name, '.sql' (example: 1_init.sql)",
        'Duplicate number 1: 1_a.sql, 1_b.sql',
        'Non-consecutive number: expected 2, found 3_c.sql',
      ],
    });
  });

  it('throws when the directory does not exist', () => {
    expect(() => validate_migrations(path.join(directory, 'missing'))).toThrow(
      `no migration directory ${path.join(directory, 'missing')}. Please create it.`,
    );
  });
});
