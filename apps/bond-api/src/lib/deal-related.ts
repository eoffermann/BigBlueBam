/**
 * Records in other apps that are linked to a Bond deal, for the deal's
 * "Related" panel (GET /deals/:id/related, MCP bond_get_deal_related).
 *
 *   - Bill invoices whose bond_deal_id is the deal: Bill's GET /v1/invoices
 *     with ?bond_deal_id=.
 *   - Book events linked to the deal: Book's GET /v1/events with
 *     ?linked_entity_type=bond_deal&linked_entity_id=.
 *
 * BILL_API_INTERNAL_URL and BOOK_API_INTERNAL_URL are bare service bases
 * (no /v1), like the worker's BOOK_API_INTERNAL_URL.
 *
 * Both are the apps' ordinary read routes, called with the caller's own
 * credentials (session cookie or Authorization header) and the caller's
 * active org in X-Org-Id. Each app then applies its own org scoping,
 * permission check and visibility rule (Book lists only events the caller
 * may see), so the panel never shows a record the caller could not read in
 * that app. No internal secret is sent: these are not internal routes.
 *
 * A lookup that fails (app down, caller refused, timeout) yields an empty
 * list for that section rather than failing the whole response.
 */

export interface RelatedInvoice {
  id: string;
  number: string;
  status: string;
  total: number;
}

export interface RelatedEvent {
  id: string;
  title: string;
  start_at: string;
}

export interface DealRelatedCaller {
  orgId: string;
  cookie?: string;
  authorization?: string;
}

export interface DealRelatedTargets {
  billApiUrl: string;
  bookApiUrl: string;
}

function callerHeaders(caller: DealRelatedCaller): Record<string, string> {
  const headers: Record<string, string> = { 'x-org-id': caller.orgId };
  if (caller.cookie) headers.cookie = caller.cookie;
  if (caller.authorization) headers.authorization = caller.authorization;
  return headers;
}

async function getList(url: string, headers: Record<string, string>): Promise<Record<string, unknown>[]> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as Record<string, unknown>[]) : [];
  } catch {
    return [];
  }
}

function trimBase(url: string): string {
  return url.replace(/\/+$/, '');
}

export async function fetchDealRelated(
  dealId: string,
  caller: DealRelatedCaller,
  targets: DealRelatedTargets,
): Promise<{ invoices: RelatedInvoice[]; events: RelatedEvent[] }> {
  const headers = callerHeaders(caller);
  const deal = encodeURIComponent(dealId);

  const [invoiceRows, eventRows] = await Promise.all([
    getList(`${trimBase(targets.billApiUrl)}/v1/invoices?bond_deal_id=${deal}`, headers),
    getList(
      `${trimBase(targets.bookApiUrl)}/v1/events?linked_entity_type=bond_deal&linked_entity_id=${deal}`,
      headers,
    ),
  ]);

  return {
    invoices: invoiceRows.map((r) => ({
      id: String(r.id),
      number: String(r.invoice_number ?? ''),
      status: String(r.status ?? ''),
      total: Number(r.total ?? 0),
    })),
    events: eventRows.map((r) => ({
      id: String(r.id),
      title: String(r.title ?? ''),
      start_at: String(r.start_at ?? ''),
    })),
  };
}
