import { describe, it, expect } from '@jest/globals';
import exec from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const execute = async (script: string) => {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    exec.exec(script, { cwd: '.' }, (error, stdout, stderr) => {
      resolve({ code: error?.code ?? 0, stdout: stdout.toString(), stderr: stderr.toString() });
    });
  });
};

let directory: string;

const files = (...names: string[]) => {
  for (const name of names) fs.writeFileSync(path.join(directory, name), 'SELECT 1;');
};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'clickhouse-validate-cli-'));
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('ch-validate-migrations', () => {
  it('passes a valid directory', async () => {
    files('1_init.sql', '2_more.sql');
    const result = await execute(`node lib/bin/validate.js ${directory}`);

    expect(result).toEqual({ code: 0, stdout: 'ClickHouse migrations OK (2 files)\n', stderr: '' });
  });

  it('fails and lists every error', async () => {
    files('1_a.sql', '1_b.sql', '3_c.sql');
    const result = await execute(`node lib/bin/validate.js ${directory}`);

    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr:
        `ClickHouse migrations in ${directory} are invalid:\n` +
        '  Duplicate number 1: 1_a.sql, 1_b.sql\n' +
        '  Non-consecutive number: expected 2, found 3_c.sql\n',
    });
  });

  it('accepts gaps with --allow-gaps', async () => {
    files('1_init.sql', '5_more.sql');
    const result = await execute(`node lib/bin/validate.js ${directory} --allow-gaps`);

    expect(result).toEqual({ code: 0, stdout: 'ClickHouse migrations OK (2 files)\n', stderr: '' });
  });

  it('fails on a missing directory', async () => {
    const missing = path.join(directory, 'missing');
    const result = await execute(`node lib/bin/validate.js ${missing}`);

    expect(result).toEqual({
      code: 1,
      stdout: '',
      stderr: `ERROR: no migration directory ${missing}. Please create it.\n`,
    });
  });

  it('requires a directory argument', async () => {
    const result = await execute('node lib/bin/validate.js');

    expect(result.code).toBe(1);
    expect(result.stderr).toBe("error: missing required argument 'dir'\n");
  });
});
