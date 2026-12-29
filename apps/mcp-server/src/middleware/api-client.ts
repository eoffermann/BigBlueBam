import type { Logger } from 'pino';

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T;
}

export interface ApiClientOptions {
  /**
   * The org every request acts in. Set by the internal /tools/call route
   * (Bolt automation actions) so the api and every satellite resolve the
   * same org as the run credential. Left unset for ordinary MCP sessions,
   * where the caller's own token decides the org.
   */
  orgId?: string;
}

export class ApiClient {
  private baseUrl: string;
  private token: string;
  private orgId: string | undefined;
  private logger: Logger;

  constructor(baseUrl: string, token: string, logger: Logger, options: ApiClientOptions = {}) {
    // Remove trailing slash
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.token = token;
    this.orgId = options.orgId;
    this.logger = logger;
  }

  private async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<ApiResult<T>> {
    const url = `${this.baseUrl}${path}`;

    this.logger.debug({ method, url }, 'API request');

    const headers: Record<string, string> = this.credentialHeaders();

    const init: RequestInit = { method, headers };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    try {
      const response = await fetch(url, init);
      const data = (await response.json()) as T;

      this.logger.debug({ method, url, status: response.status }, 'API response');

      return {
        ok: response.ok,
        status: response.status,
        data,
      };
    } catch (error) {
      this.logger.error({ method, url, error }, 'API request failed');
      return {
        ok: false,
        status: 0,
        data: { error: error instanceof Error ? error.message : 'Unknown error' } as T,
      };
    }
  }

  async get<T = unknown>(path: string): Promise<ApiResult<T>> {
    return this.request<T>('GET', path);
  }

  async post<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
    return this.request<T>('POST', path, body);
  }

  async patch<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
    return this.request<T>('PATCH', path, body);
  }

  async put<T = unknown>(path: string, body: unknown): Promise<ApiResult<T>> {
    return this.request<T>('PUT', path, body);
  }

  async delete<T = unknown>(path: string): Promise<ApiResult<T>> {
    return this.request<T>('DELETE', path);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  /** Bearer token plus X-Org-Id when this client is bound to an org. */
  credentialHeaders(): Record<string, string> {
    const headers: Record<string, string> = {};
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`;
    if (this.orgId) headers['X-Org-Id'] = this.orgId;
    return headers;
  }
}

/**
 * The credential headers for any outbound call made on behalf of an
 * ApiClient: the bearer token and, when the client is bound to an org,
 * X-Org-Id. Every tool module that talks to a satellite service (bench,
 * bond, beacon, ...) builds its headers from this one function, so a
 * satellite call always acts in the same org as the api call next to it.
 *
 * A test double without credentialHeaders() yields no headers instead of
 * throwing.
 */
export function outboundAuthHeaders(api: ApiClient): Record<string, string> {
  const fn = (api as Partial<ApiClient>).credentialHeaders;
  return typeof fn === 'function' ? fn.call(api) : {};
}
