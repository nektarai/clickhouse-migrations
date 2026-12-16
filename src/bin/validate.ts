#!/usr/bin/env node

import { Command } from 'commander';
import { validate_migrations } from '../validate';
import { VERSION } from '../version';

const program = new Command();

program
  .name('ch-validate-migrations')
  .description('Check that ClickHouse migration files are uniquely and consecutively numbered from 1.')
  .version(VERSION)
  .argument('<dir>', "migrations' directory")
  .option('--allow-gaps', 'accept gaps in the numbering (duplicates and bad names still fail)')
  .action((dir: string, options: { allowGaps?: boolean }) => {
    let result;
    try {
      result = validate_migrations(dir, { allow_gaps: options.allowGaps });
    } catch (error: unknown) {
      console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(1);
    }
    if (result.errors.length) {
      console.error(`ClickHouse migrations in ${dir} are invalid:`);
      for (const error of result.errors) console.error(`  ${error}`);
      process.exit(1);
    }
    console.log(`ClickHouse migrations OK (${result.count} files)`);
  });

program.parse();
