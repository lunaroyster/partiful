/**
 * Low-level transport for Partiful's private API.
 *
 * Partiful has no public API. The web app talks to two backends, both authed with the
 * signed-in user's Firebase ID token (valid one hour):
 *   - Firebase callables: POST https://api.partiful.com/<fn>  body {data:{params}} -> {result:{data}}
 *   - Firestore REST on project "getpartiful" (the host's guest list is read straight from here)
 * The ID token is minted from the long-lived refresh token the web app keeps in IndexedDB.
 */

export const WEB = "https://partiful.com";
export const API = "https://api.partiful.com";
// Public web API key of Firebase project "getpartiful" (shipped in partiful.com's JS bundle).
export const FIREBASE_KEY = "AIzaSyCky6PJ7cHRdBKk5X7gjuWERWaKWBHr4_k";
const SECURETOKEN = `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_KEY}`;
const FIRESTORE_DB = "projects/getpartiful/databases/(default)";
const FIRESTORE = `https://firestore.googleapis.com/v1/${FIRESTORE_DB}/documents`;
// Google refuses the key without a partiful.com origin/referer.
const BROWSER_HEADERS = { origin: WEB, referer: `${WEB}/` };
const REFRESH_MARGIN_MS = 5 * 60_000;

export class PartifulError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "PartifulError";
  }
}
export class AuthError extends PartifulError {
  override name = "AuthError";
}

export interface Credentials {
  refreshToken: string;
}

export class Transport {
  private idToken?: string;
  private expiresAt = 0;
  private userId?: string;

  constructor(private readonly creds: Credentials) {
    if (!creds.refreshToken) throw new AuthError("No refresh token. Run `partiful login`.");
  }

  /** Firebase uid of the signed-in account. */
  async uid(): Promise<string> {
    await this.token();
    return this.userId!;
  }

  async token(): Promise<string> {
    if (this.idToken && this.expiresAt - Date.now() > REFRESH_MARGIN_MS) return this.idToken;
    const res = await fetch(SECURETOKEN, {
      method: "POST",
      headers: { ...BROWSER_HEADERS, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.creds.refreshToken }),
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (res.status === 400) {
      throw new AuthError(
        `Session expired or revoked (${body?.error?.message ?? "INVALID_REFRESH_TOKEN"}). Run \`partiful login\` again.`,
        400,
      );
    }
    if (!res.ok || !body.id_token) throw new PartifulError(`Token refresh failed: HTTP ${res.status}`, res.status);
    this.idToken = body.id_token as string;
    this.userId = body.user_id as string;
    this.expiresAt = Date.now() + Number(body.expires_in ?? 3600) * 1000;
    return this.idToken;
  }

  private async authed(url: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
    const { json, ...rest } = init;
    const headers: Record<string, string> = {
      ...BROWSER_HEADERS,
      authorization: `Bearer ${await this.token()}`,
      ...(json !== undefined ? { "content-type": "application/json" } : {}),
    };
    const res = await fetch(url, { ...rest, headers, body: json !== undefined ? JSON.stringify(json) : rest.body });
    if (res.status === 401) throw new AuthError("Partiful rejected the session (401). Run `partiful login` again.", 401);
    return res;
  }

  /** Call a Firebase callable on api.partiful.com and return `result.data`. */
  async call<T = any>(fn: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await this.authed(`${API}/${fn}`, { method: "POST", json: { data: { params } } });
    const body = (await res.json().catch(() => null)) as Record<string, any> | null;
    if (!res.ok || !body || !("result" in body)) {
      const msg = body?.error?.message ?? `HTTP ${res.status}`;
      throw new PartifulError(`Partiful refused ${fn}: ${msg}`, res.status, body?.error?.status);
    }
    return (body.result ?? {}).data as T;
  }

  /** One page of a Firestore collection, decoded to plain objects with `id`. */
  async firestoreList(path: string, pageSize = 300, pageToken?: string): Promise<{ docs: Doc[]; next?: string }> {
    const q = new URLSearchParams({ pageSize: String(pageSize), ...(pageToken ? { pageToken } : {}) });
    const res = await this.authed(`${FIRESTORE}/${path}?${q}`);
    if (res.status === 403) throw new PartifulError("Forbidden: only a host of this event can read its guest list.", 403);
    if (res.status === 404) throw new PartifulError("No such event.", 404);
    if (!res.ok) throw new PartifulError(`Firestore read failed: HTTP ${res.status}`, res.status);
    const body = (await res.json()) as { documents?: FirestoreDoc[]; nextPageToken?: string };
    return { docs: (body.documents ?? []).map(decodeDoc), next: body.nextPageToken || undefined };
  }
}

// ---------- Firestore typed-value decoding ----------

export type Doc = Record<string, any> & { id: string };
interface FirestoreDoc {
  name: string;
  fields?: Record<string, FirestoreValue>;
}
type FirestoreValue = Record<string, any>;

function decodeValue(v: FirestoreValue): any {
  if ("mapValue" in v) return decodeFields(v.mapValue.fields);
  if ("arrayValue" in v) return (v.arrayValue.values ?? []).map(decodeValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("referenceValue" in v) return String(v.referenceValue).split("/documents/").pop();
  if ("nullValue" in v) return null;
  for (const k of ["stringValue", "booleanValue", "doubleValue", "timestampValue"]) if (k in v) return v[k];
  return null;
}
function decodeFields(fields: Record<string, FirestoreValue> = {}): Record<string, any> {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decodeValue(v)]));
}
function decodeDoc(d: FirestoreDoc): Doc {
  return { id: d.name.split("/").pop()!, ...decodeFields(d.fields) };
}
