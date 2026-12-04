/**
 * Host-side guest management for Partiful events.
 * Endpoint shapes follow what the partiful.com web app sends (observed Oct 2026); they are
 * private and may change without notice.
 */
import { type Credentials, type Doc, PartifulError, Transport, WEB } from "./client.ts";

/** Friendly status -> Partiful's raw guest statuses. */
export const STATUSES = {
  going: ["GOING", "APPROVED"],
  maybe: ["MAYBE"],
  cant_go: ["DECLINED"],
  invited: ["READY_TO_SEND", "SENDING", "SENT", "SEND_ERROR", "DELIVERY_ERROR"],
  waitlist: ["WAITLIST", "WAITLISTED_FOR_APPROVAL"],
  pending: ["PENDING_APPROVAL"],
} as const;
export type Status = keyof typeof STATUSES;
const OTHER: Record<string, string> = {
  INTERESTED: "interested",
  WITHDRAWN: "withdrawn",
  REJECTED: "rejected",
  RESPONDED_TO_FIND_A_TIME: "responded_to_poll",
};

export function statusName(raw?: string): string {
  for (const [name, values] of Object.entries(STATUSES)) if ((values as readonly string[]).includes(raw ?? "")) return name;
  return OTHER[raw ?? ""] ?? (raw ?? "unknown").toLowerCase();
}

export interface EventSummary {
  id: string;
  title: string;
  startAt: string | null;
  endAt: string | null;
  timezone: string | null;
  status: "active" | "canceled" | "draft";
  guestApproval: boolean;
  counts: Record<Status, number>;
  url: string;
  raw: Record<string, any>;
}

export interface Guest {
  id: string;
  name: string | null;
  status: string;
  rawStatus: string;
  count: number;
  plusOnes: string[];
  checkedIn: boolean;
  rsvpAt: string | null;
  message: string | null;
  userId: string | null;
  answers: { question: string; answer: string }[];
  raw: Doc;
}

export interface ListGuestsOptions {
  status?: Status | string;
  checkedIn?: boolean;
}

export class Partiful {
  readonly http: Transport;

  constructor(creds: Credentials) {
    this.http = new Transport(creds);
  }

  async whoami(): Promise<{ uid: string; name: string | null; phone: string | null }> {
    const uid = await this.http.uid();
    const data = await this.http.call("getCurrentUser", { targetUserId: uid });
    return { uid, name: data?.user?.name ?? null, phone: data?.user?.phoneNumber ?? null };
  }

  /** Events you host or cohost. */
  async listEvents(when: "upcoming" | "past" | "all" = "upcoming"): Promise<EventSummary[]> {
    const uid = await this.http.uid();
    const items: any[] = [];
    if (when !== "past") {
      const d = await this.http.call("getMyUpcomingEventsForHomePage");
      items.push(...[...(d?.upcomingEvents ?? [])].sort(byStart));
    }
    if (when !== "upcoming") {
      const d = await this.http.call("getMyPastEventsForHomePage");
      items.push(...[...(d?.pastEvents ?? [])].sort(byStart).reverse());
    }
    return items.filter((e) => (e.ownerIds ?? []).includes(uid)).map(toSummary);
  }

  async getEvent(eventId: string): Promise<EventSummary> {
    const d = await this.http.call("getEventInfo", { eventId: parseEventId(eventId) });
    if (!d?.event) throw new PartifulError("No such event.", 404);
    return toSummary({ id: parseEventId(eventId), ...d.event });
  }

  /** The event, refused unless this account hosts it. */
  async hostedEvent(eventId: string): Promise<EventSummary> {
    const [uid, ev] = await Promise.all([this.http.uid(), this.getEvent(eventId)]);
    if (!(ev.raw.ownerIds ?? []).includes(uid)) throw new PartifulError("You are not a host of this event.", 403);
    return ev;
  }

  /** Every guest document of an event, oldest RSVP first (Firestore events/{id}/guests). */
  async rawGuests(eventId: string): Promise<Doc[]> {
    const id = parseEventId(eventId);
    const out: Doc[] = [];
    let token: string | undefined;
    for (let page = 0; page < 20; page++) {
      const { docs, next } = await this.http.firestoreList(`events/${id}/guests`, 300, token);
      out.push(...docs);
      if (!(token = next)) break;
    }
    return out.sort((a, b) => String(a.rsvpDate ?? a.createdAt ?? "").localeCompare(String(b.rsvpDate ?? b.createdAt ?? "")));
  }

  async listGuests(eventId: string, opts: ListGuestsOptions = {}): Promise<Guest[]> {
    const ev = await this.hostedEvent(eventId);
    let rows = (await this.rawGuests(ev.id)).map((d) => toGuest(d, ev.raw));
    if (opts.status && opts.status !== "all") rows = rows.filter((g) => g.status === opts.status);
    if (opts.checkedIn !== undefined) rows = rows.filter((g) => g.checkedIn === opts.checkedIn);
    return rows;
  }

  /** Approve pending guests on a Guest Approval event. Partiful notifies each approved guest. */
  async approve(eventId: string, guestIds: string[] | "all"): Promise<{ approved: string[]; stillPending: number }> {
    return this.moveFromPending(eventId, guestIds, "APPROVED");
  }

  /**
   * Decline pending guests. EXPERIMENTAL: uses updateGuestStatuses with toStatus REJECTED, which
   * mirrors approve but has not been verified against the web app's own Decline button.
   */
  async decline(eventId: string, guestIds: string[]): Promise<{ declined: string[]; stillPending: number }> {
    const r = await this.moveFromPending(eventId, guestIds, "REJECTED");
    return { declined: r.approved, stillPending: r.stillPending };
  }

  private async moveFromPending(eventId: string, guestIds: string[] | "all", toStatus: "APPROVED" | "REJECTED") {
    const ev = await this.hostedEvent(eventId);
    if (!ev.guestApproval) throw new PartifulError("This event does not use Guest Approval.");
    const pending = new Set((await this.rawGuests(ev.id)).filter((g) => g.status === "PENDING_APPROVAL").map((g) => g.id));
    let ids: string[];
    if (guestIds === "all") {
      if (!pending.size) throw new PartifulError("Nobody is pending on this event.");
      ids = [...pending];
      if (toStatus === "APPROVED") {
        await this.http.call("approveAllGuests", { eventId: ev.id, fromStatus: "PENDING_APPROVAL" });
      } else {
        await this.http.call("updateGuestStatuses", { eventId: ev.id, guestIds: ids, toStatus });
      }
    } else {
      ids = [...new Set(guestIds)];
      if (!ids.length) throw new PartifulError("No guest ids given.");
      const wrong = ids.filter((id) => !pending.has(id));
      if (wrong.length) throw new PartifulError(`Not pending on this event: ${wrong.join(", ")}`);
      await this.http.call("updateGuestStatuses", { eventId: ev.id, guestIds: ids, toStatus });
    }
    // Re-read Firestore: getEventInfo's counts are cached and lag behind.
    const stillPending = (await this.rawGuests(ev.id)).filter((g) => g.status === "PENDING_APPROVAL").length;
    return { approved: ids, stillPending };
  }

  /** Check guests in at the door (or undo). Guests are not notified. */
  async checkIn(eventId: string, guestIds: string[], undo = false): Promise<{ changed: number; checkedInTotal: number }> {
    const ev = await this.hostedEvent(eventId);
    const ids = [...new Set(guestIds)];
    const before = new Map((await this.rawGuests(ev.id)).map((g) => [g.id, isCheckedIn(g)]));
    const missing = ids.filter((id) => !before.has(id));
    if (missing.length) throw new PartifulError(`Not on this event's guest list: ${missing.join(", ")}`);
    await this.http.call("updateCheckInStatus", { eventId: ev.id, guestIds: ids, checkIn: !undo });
    const after = new Map((await this.rawGuests(ev.id)).map((g) => [g.id, isCheckedIn(g)]));
    return {
      changed: ids.filter((id) => before.get(id) !== after.get(id)).length,
      checkedInTotal: [...after.values()].filter(Boolean).length,
    };
  }

  /**
   * Send a Text Blast (SMS + email) to guests with the given statuses. Irreversible; Partiful caps
   * each event at 10 blasts and refuses blasts to an "invited" group larger than 100.
   */
  async textBlast(
    eventId: string,
    message: string,
    statuses: Status[],
    opts: { showOnEventPage?: boolean } = {},
  ): Promise<{ recipients: number }> {
    const text = message.trim();
    if (!text) throw new PartifulError("Message is empty.");
    if (text.length > 480) throw new PartifulError("Message is over 480 characters.");
    if (!statuses.length) throw new PartifulError("Choose at least one status.");
    const ev = await this.hostedEvent(eventId);
    const recipients = (await this.rawGuests(ev.id)).filter((g) => statuses.includes(statusName(g.status) as Status)).length;
    if (!recipients) throw new PartifulError("No guests have those statuses.");
    await this.http.call("createTextBlast", {
      eventId: ev.id,
      message: {
        text,
        to: statuses.flatMap((s) => STATUSES[s]),
        showOnEventPage: opts.showOnEventPage ?? true,
        notificationChannels: ["Sms", "Email"],
      },
    });
    return { recipients };
  }
}

// ---------- helpers ----------

/** Accepts a bare id or a partiful.com/e/<id> URL. */
export function parseEventId(input: string): string {
  const m = input.match(/partiful\.com\/e\/([A-Za-z0-9_-]+)/);
  return m ? m[1]! : input.trim();
}

const byStart = (a: any, b: any) => String(a.startDate ?? "").localeCompare(String(b.startDate ?? ""));

function iso(v: unknown): string | null {
  return typeof v === "string" && /^\d/.test(v) ? v : null;
}

function toSummary(e: any): EventSummary {
  const raw = e.guestStatusCounts ?? {};
  const counts = Object.fromEntries(
    Object.entries(STATUSES).map(([k, vals]) => [k, vals.reduce((n, v) => n + Number(raw[v] ?? 0), 0)]),
  ) as Record<Status, number>;
  return {
    id: e.id,
    title: e.title ?? "(untitled)",
    startAt: iso(e.startDate),
    endAt: iso(e.endDate),
    timezone: e.timezone ?? null,
    status: ({ CANCELED: "canceled", UNSAVED: "draft" } as const)[e.status as "CANCELED" | "UNSAVED"] ?? "active",
    guestApproval: e.guestAction === "APPLY",
    counts,
    url: `${WEB}/e/${e.id}`,
    raw: e,
  };
}

function isCheckedIn(d: Doc): boolean {
  const v = d.checkIn;
  return v && typeof v === "object" ? Boolean(v.date || v.checkedInBy) : v === true;
}

function answerText(v: any): string {
  if (v && typeof v === "object" && !Array.isArray(v)) v = v.value ?? v.text ?? "";
  if (Array.isArray(v)) return v.join(", ");
  return v == null ? "" : String(v);
}

function toGuest(d: Doc, event: any): Guest {
  const resp = d.questionnaireResponse ?? {};
  const versions: any[] = event.questionnaireVersions ?? [];
  const asked: any[] =
    (Number.isInteger(resp.questionnaireVersion) ? versions[resp.questionnaireVersion]?.questions : null) ??
    (event.questionnaire ?? versions.at(-1) ?? {}).questions ??
    [];
  const texts = new Map(asked.map((q) => [q?.id, q?.text]));
  return {
    id: d.id,
    name: d.name ?? null,
    status: statusName(d.status),
    rawStatus: d.status ?? "",
    count: Number(d.count ?? 1),
    plusOnes: (d.plusOnes ?? []).map((p: any) => p?.name).filter(Boolean),
    checkedIn: isCheckedIn(d),
    rsvpAt: iso(d.rsvpDate),
    message: d.rsvpMessage || null,
    userId: typeof d.user === "string" ? d.user.split("/").pop()! : null,
    answers: Object.entries(resp.answers ?? {})
      .map(([k, v]) => ({ question: texts.get(k) ?? k, answer: answerText(v) }))
      .filter((a) => a.answer),
    raw: d,
  };
}
