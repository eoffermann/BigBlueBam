// Types for org-fk-orphans.mjs (#466). Structural, so callers pass any postgres.js client.
export interface UnsafeQueryClient {
  // biome-ignore lint/suspicious/noExplicitAny: postgres.js row shape
  unsafe(query: string): PromiseLike<any[]>;
}

export declare const ORG_FK_COLUMNS_SQL: string;
export declare function findOrgFkOrphans(
  sql: UnsafeQueryClient,
): Promise<Array<{ table: string; column: string; count: number }>>;
export declare function countOrgFkColumns(sql: UnsafeQueryClient): Promise<number>;
