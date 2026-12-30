import { OutboundBodyTooLargeError, OutboundUrlError, readBodyCapped, safeFetch } from '@bigbluebam/shared/outbound-url';
import type { CalendarProvider, NormalizedEvent, ProviderContext } from './types.js';
import { parseIcs } from './ics-parser.js';

const MAX_FEED_BYTES = 5 * 1024 * 1024; // 5MB cap, enforced while streaming.
const FETCH_TIMEOUT_MS = 15_000;

/** webcal:// is the calendar-subscription scheme; it is HTTPS under the hood. */
export function normalizeFeedUrl(feedUrl: string): string {
  return feedUrl.replace(/^webcal:\/\//i, 'https://');
}

/**
 * ICS URL feed provider. The no-secret, always-available concrete path: fetch
 * the .ics over HTTP(S), parse VEVENTs, return them normalized. This is what
 * makes the Connections feature usable end to end without operator OAuth creds.
 *
 * The feed URL is user-supplied, so the fetch goes through the shared
 * outbound URL rule (public internet hosts only, DNS answers and redirect
 * hops checked). Failures are reported with a fixed message: the upstream
 * status code and body are not passed back to the user.
 */
export class IcsCalendarProvider implements CalendarProvider {
  readonly provider = 'ics';

  async fetchEvents(
    ctx: ProviderContext,
    _windowStart: Date,
    _windowEnd: Date,
  ): Promise<NormalizedEvent[]> {
    if (!ctx.feedUrl) {
      throw new Error('ICS connection is missing a feed URL');
    }
    const url = normalizeFeedUrl(ctx.feedUrl);

    let text: string;
    try {
      const res = await safeFetch(
        url,
        { headers: { Accept: 'text/calendar, text/plain, */*' } },
        { maxRedirects: 3, timeoutMs: FETCH_TIMEOUT_MS, operatorExemption: 'ics' },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new Error('Feed could not be fetched');
      }
      text = (await readBodyCapped(res, MAX_FEED_BYTES)).toString('utf8');
    } catch (err) {
      if (err instanceof OutboundUrlError) {
        throw new Error('Feed URL is not an allowed destination');
      }
      if (err instanceof OutboundBodyTooLargeError) {
        throw new Error(`Feed too large (> ${MAX_FEED_BYTES} bytes)`);
      }
      throw new Error('Feed could not be fetched');
    }

    if (!/BEGIN:VCALENDAR/i.test(text)) {
      throw new Error('Response is not a valid iCalendar (.ics) document');
    }

    return parseIcs(text);
  }
}
