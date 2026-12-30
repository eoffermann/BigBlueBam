import { eq, and, or, sql, desc, isNull, isNotNull, type SQL } from 'drizzle-orm';
import { db } from '../db/index.js';
import { bondActivities, bondDeals, bondContacts, bondCompanies } from '../db/schema/index.js';
import { notFound } from '../lib/utils.js';
import { publishBoltEvent } from '../lib/bolt-events.js';
import {
  loadActor,
  loadOrg,
  loadContactById,
  loadCompanyById,
  loadDealEnrichment,
  contactDisplayName,
  contactUrl,
  companyUrl,
  dealUrl,
} from '../lib/bolt-enrichment.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ActivityFilters {
  organization_id: string;
  contact_id?: string;
  deal_id?: string;
  company_id?: string;
  activity_type?: string;
  limit?: number;
  offset?: number;
  /** "Own only" visibility (lib/own-only.ts); see activityVisibleTo. */
  visibility_owner_id?: string;
}

/**
 * "Own only" visibility for activities (lib/own-only.ts), with ownerId set.
 * An activity belongs to the most specific record it names, and is visible
 * when that record is: the deal, when it names one (as a deal's contacts
 * are, the whole timeline of the caller's own deal is visible); otherwise
 * the contact; an activity that names only a company is visible, as
 * companies are shared. ownerId undefined: no condition.
 */
export function activityVisibleTo(ownerId: string | undefined): SQL | undefined {
  if (!ownerId) return undefined;
  const ownDeal = sql`exists (select 1 from ${bondDeals} where ${bondDeals.id} = ${bondActivities.deal_id} and ${bondDeals.owner_id} = ${ownerId})`;
  const ownContact = sql`exists (select 1 from ${bondContacts} where ${bondContacts.id} = ${bondActivities.contact_id} and ${bondContacts.owner_id} = ${ownerId})`;
  return or(
    and(isNotNull(bondActivities.deal_id), ownDeal),
    and(isNull(bondActivities.deal_id), or(isNull(bondActivities.contact_id), ownContact)),
  );
}

export interface CreateActivityInput {
  contact_id?: string;
  deal_id?: string;
  company_id?: string;
  activity_type: string;
  subject?: string;
  body?: string;
  metadata?: Record<string, unknown>;
  performed_at?: string;
}

export interface UpdateActivityInput {
  subject?: string;
  body?: string;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// List activities
// ---------------------------------------------------------------------------

export async function listActivities(filters: ActivityFilters) {
  const conditions: SQL[] = [eq(bondActivities.organization_id, filters.organization_id)];
  const visible = activityVisibleTo(filters.visibility_owner_id);
  if (visible) conditions.push(visible);

  if (filters.contact_id) {
    conditions.push(eq(bondActivities.contact_id, filters.contact_id));
  }
  if (filters.deal_id) {
    conditions.push(eq(bondActivities.deal_id, filters.deal_id));
  }
  if (filters.company_id) {
    conditions.push(eq(bondActivities.company_id, filters.company_id));
  }
  if (filters.activity_type) {
    conditions.push(eq(bondActivities.activity_type, filters.activity_type));
  }

  const limit = Math.min(filters.limit ?? 50, 100);
  const offset = filters.offset ?? 0;

  const [rows, countResult] = await Promise.all([
    db
      .select()
      .from(bondActivities)
      .where(and(...conditions))
      .orderBy(desc(bondActivities.performed_at))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(bondActivities)
      .where(and(...conditions)),
  ]);

  return {
    data: rows,
    total: countResult[0]?.count ?? 0,
    limit,
    offset,
  };
}

// ---------------------------------------------------------------------------
// Create activity
// ---------------------------------------------------------------------------

/**
 * The contact condition for an own-only activity write: the caller owns
 * the contact, or `dealId` is given and the contact is linked to it.
 */
function ownOrDealContact(ownerId: string, dealId: string | null | undefined): SQL {
  const own = eq(bondContacts.owner_id, ownerId);
  if (!dealId) return own;
  return or(
    own,
    sql`exists (select 1 from bond_deal_contacts dc where dc.deal_id = ${dealId} and dc.contact_id = ${bondContacts.id})`,
  )!;
}

export async function createActivity(
  input: CreateActivityInput,
  orgId: string,
  userId: string,
  visibilityOwnerId?: string,
) {
  // With visibilityOwnerId ("own only"), the record the activity belongs
  // to must be the caller's own (activityVisibleTo); anything else is not
  // found, as on read.
  // Validate at least one entity is referenced
  if (!input.contact_id && !input.deal_id && !input.company_id) {
    throw notFound('Activity must reference at least one contact, deal, or company');
  }

  // Validate entity ownership within org (must be non-soft-deleted).
  if (input.contact_id) {
    const [c] = await db
      .select({ id: bondContacts.id })
      .from(bondContacts)
      .where(
        and(
          eq(bondContacts.id, input.contact_id),
          eq(bondContacts.organization_id, orgId),
          isNull(bondContacts.deleted_at),
          // Own only: the contact is the caller's own, or (when the
          // activity names a deal, which must be the caller's own, checked
          // below) a contact already linked to that deal. Any other contact
          // is not found, whether or not it exists.
          ...(visibilityOwnerId ? [ownOrDealContact(visibilityOwnerId, input.deal_id)] : []),
        ),
      )
      .limit(1);
    if (!c) throw notFound('Contact not found');
  }

  if (input.deal_id) {
    const [d] = await db
      .select({ id: bondDeals.id })
      .from(bondDeals)
      .where(
        and(
          eq(bondDeals.id, input.deal_id),
          eq(bondDeals.organization_id, orgId),
          isNull(bondDeals.deleted_at),
          ...(visibilityOwnerId ? [eq(bondDeals.owner_id, visibilityOwnerId)] : []),
        ),
      )
      .limit(1);
    if (!d) throw notFound('Deal not found');
  }

  if (input.company_id) {
    const [co] = await db
      .select({ id: bondCompanies.id })
      .from(bondCompanies)
      .where(
        and(
          eq(bondCompanies.id, input.company_id),
          eq(bondCompanies.organization_id, orgId),
          isNull(bondCompanies.deleted_at),
        ),
      )
      .limit(1);
    if (!co) throw notFound('Company not found');
  }

  const [activity] = await db
    .insert(bondActivities)
    .values({
      organization_id: orgId,
      contact_id: input.contact_id,
      deal_id: input.deal_id,
      company_id: input.company_id,
      activity_type: input.activity_type,
      subject: input.subject,
      body: input.body,
      metadata: input.metadata ?? {},
      performed_by: userId,
      performed_at: input.performed_at ? new Date(input.performed_at) : new Date(),
    })
    .returning();

  // Update last_contacted_at on contact
  if (input.contact_id) {
    await db
      .update(bondContacts)
      .set({ last_contacted_at: new Date() })
      .where(eq(bondContacts.id, input.contact_id));
  }

  // Update last_activity_at on deal
  if (input.deal_id) {
    await db
      .update(bondDeals)
      .set({ last_activity_at: new Date() })
      .where(eq(bondDeals.id, input.deal_id));
  }

  // Emit Bolt event (fire-and-forget) — enriched payload (Phase B / Tier 1)
  void (async () => {
    const a = activity!;
    const actor = await loadActor(userId);
    const org = await loadOrg(orgId);
    const contact = input.contact_id ? await loadContactById(input.contact_id) : null;
    const dealEnrichment = input.deal_id ? await loadDealEnrichment(input.deal_id) : null;
    const company = input.company_id ? await loadCompanyById(input.company_id) : null;
    await publishBoltEvent(
      'activity.logged',
      'bond',
      {
        activity: {
          id: a.id,
          type: a.activity_type,
          subject: a.subject,
          body: a.body,
          performed_at: a.performed_at,
          contact_id: a.contact_id,
          contact_name: contactDisplayName(contact),
          contact_email: contact?.email ?? null,
          deal_id: a.deal_id,
          deal_title: dealEnrichment?.deal.name ?? null,
          deal_amount: dealEnrichment?.deal.value ?? null,
          deal_currency: dealEnrichment?.deal.currency ?? null,
          company_id: a.company_id,
          company_name: company?.name ?? null,
        },
        contact: contact
          ? {
              id: contact.id,
              name: contactDisplayName(contact),
              email: contact.email,
              url: contactUrl(contact.id),
            }
          : null,
        deal: dealEnrichment
          ? {
              id: dealEnrichment.deal.id,
              title: dealEnrichment.deal.name,
              amount: dealEnrichment.deal.value,
              currency: dealEnrichment.deal.currency,
              stage_id: dealEnrichment.deal.stage_id,
              stage_name: dealEnrichment.stage?.name ?? null,
              pipeline_id: dealEnrichment.deal.pipeline_id,
              pipeline_name: dealEnrichment.pipeline?.name ?? null,
              owner_id: dealEnrichment.deal.owner_id,
              url: dealUrl(dealEnrichment.deal.id),
            }
          : null,
        company: company
          ? { id: company.id, name: company.name, url: companyUrl(company.id) }
          : null,
        actor: actor
          ? {
              id: actor.id,
              name: actor.name,
              email: actor.email,
              avatar_url: actor.avatar_url,
            }
          : { id: userId },
        org: org ? { id: org.id, name: org.name, slug: org.slug } : { id: orgId },
      },
      orgId,
      userId,
      'user',
    );
  })();

  return activity!;
}

// ---------------------------------------------------------------------------
// Get activity
// ---------------------------------------------------------------------------

export async function getActivity(id: string, orgId: string, visibilityOwnerId?: string) {
  const [activity] = await db
    .select()
    .from(bondActivities)
    .where(
      and(
        eq(bondActivities.id, id),
        eq(bondActivities.organization_id, orgId),
        activityVisibleTo(visibilityOwnerId),
      ),
    )
    .limit(1);

  if (!activity) throw notFound('Activity not found');
  return activity;
}

// ---------------------------------------------------------------------------
// Update activity
// ---------------------------------------------------------------------------

export async function updateActivity(
  id: string,
  orgId: string,
  input: UpdateActivityInput,
  visibilityOwnerId?: string,
) {
  const [updated] = await db
    .update(bondActivities)
    .set(input)
    .where(
      and(
        eq(bondActivities.id, id),
        eq(bondActivities.organization_id, orgId),
        activityVisibleTo(visibilityOwnerId),
      ),
    )
    .returning();

  if (!updated) throw notFound('Activity not found');
  return updated;
}

// ---------------------------------------------------------------------------
// Delete activity
// ---------------------------------------------------------------------------

export async function deleteActivity(id: string, orgId: string, visibilityOwnerId?: string) {
  const [deleted] = await db
    .delete(bondActivities)
    .where(
      and(
        eq(bondActivities.id, id),
        eq(bondActivities.organization_id, orgId),
        activityVisibleTo(visibilityOwnerId),
      ),
    )
    .returning({ id: bondActivities.id });

  if (!deleted) throw notFound('Activity not found');
  return deleted;
}
