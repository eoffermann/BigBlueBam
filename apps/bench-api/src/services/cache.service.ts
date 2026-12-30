import crypto from 'node:crypto';
import type Redis from 'ioredis';

const CACHE_PREFIX = 'bench:query:';
const ADHOC_CACHE_PREFIX = 'bench:adhoc:';

/** Stable JSON: object keys sorted at every depth, arrays kept in order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const parts = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${parts.join(',')}}`;
}

/**
 * Redis caching for widget query results.
 *
 * Widget entries are keyed `bench:query:<org>:<widget>:<scope>`. The org comes
 * from the caller (a widget is only ever looked up inside the caller's org) and
 * the scope is 'org' when every viewer in the org gets the same rows, or
 * `u:<user>` when the source's row rule narrows rows per viewer (see
 * query.service.ts cacheScopeFor).
 */
export class CacheService {
  constructor(
    private redis: Redis,
    private defaultTtl: number = 60,
  ) {}

  private key(orgId: string, widgetId: string, scope: string): string {
    return `${CACHE_PREFIX}${orgId}:${widgetId}:${scope}`;
  }

  async get(orgId: string, widgetId: string, scope: string): Promise<unknown | null> {
    const data = await this.redis.get(this.key(orgId, widgetId, scope));
    if (!data) return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }

  async set(orgId: string, widgetId: string, scope: string, data: unknown, ttl?: number): Promise<void> {
    const seconds = ttl ?? this.defaultTtl;
    await this.redis.setex(this.key(orgId, widgetId, scope), seconds, JSON.stringify(data));
  }

  /** Drop every scope's entry for one widget in one org. */
  async invalidateWidget(orgId: string, widgetId: string): Promise<void> {
    const pattern = `${CACHE_PREFIX}${orgId}:${widgetId}:*`;
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = next;
      if (keys.length > 0) await this.redis.del(...keys);
    } while (cursor !== '0');
  }

  // -------------------------------------------------------------------------
  // Date-range-aware ad-hoc query caching
  // -------------------------------------------------------------------------

  /**
   * Build a deterministic cache key from query config + date range + org.
   * Returns null if the date range includes "today" (real-time presets like
   * 'today' or ranges whose end date is today or in the future), since those
   * results change continuously and should not be cached.
   */
  buildAdHocCacheKey(
    queryConfigHash: string,
    dateRange: { preset?: string; start?: string; end?: string } | undefined,
    orgId: string,
  ): string | null {
    // Skip caching for presets that include the current moment
    if (dateRange?.preset === 'today') return null;

    // If end date is today or later, skip caching
    if (dateRange?.end) {
      const endDate = new Date(dateRange.end);
      const now = new Date();
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      if (endDate >= todayStart) return null;
    }

    // No explicit end date and a preset that covers "now"
    if (dateRange?.preset && !dateRange.end) {
      // Presets like last_7_days, this_month, etc. always include today
      return null;
    }

    // Build a stable key from the config hash + date range + org
    const rangePart = dateRange
      ? `${dateRange.start ?? ''}_${dateRange.end ?? ''}_${dateRange.preset ?? ''}`
      : 'norange';
    return `${ADHOC_CACHE_PREFIX}${orgId}:${queryConfigHash}:${rangePart}`;
  }

  /**
   * Hash a query description into a deterministic string. Every nested field
   * counts: keys are sorted at every depth, so two inputs hash alike only when
   * they are equal.
   */
  hashQueryConfig(config: Record<string, unknown>): string {
    return crypto.createHash('sha256').update(canonicalJson(config)).digest('hex');
  }

  async getAdHoc(cacheKey: string): Promise<unknown | null> {
    const data = await this.redis.get(cacheKey);
    if (!data) return null;
    try {
      return JSON.parse(data);
    } catch {
      return null;
    }
  }

  async setAdHoc(cacheKey: string, data: unknown): Promise<void> {
    // 5-minute TTL for ad-hoc query results with historical date ranges
    await this.redis.setex(cacheKey, 300, JSON.stringify(data));
  }
}
