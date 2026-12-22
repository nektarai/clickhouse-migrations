/**
 * Test helper: return the system.tables row for the lock this mock client
 * created most recently, so release sees the lock as its own.
 */
export const heldLockRows = (commandCalls: unknown[][]): { comment: string; mtime: number; age: string }[] => {
  const create = commandCalls
    .map(([params]) => (params as { query?: string } | undefined)?.query ?? '')
    .reverse()
    .find((query) => query.startsWith('CREATE TABLE _migrations_lock'));
  if (!create) return [];
  return [{ comment: create.slice(create.indexOf("COMMENT '") + 9, -1), mtime: 1, age: '0' }];
};

export const isLockLookup = (query: string | undefined): boolean =>
  !!query && query.includes("name = '_migrations_lock'");
