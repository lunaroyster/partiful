#!/usr/bin/env node
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { AuthError, PartifulError } from "./client.ts";
import { CONFIG_PATH, loadCredentials, saveCredentials } from "./config.ts";
import { type Guest, Partiful, STATUSES, type Status } from "./partiful.ts";

const HELP = `partiful — manage guests on Partiful events you host (unofficial)

Usage: partiful <command> [args] [--json]

Auth
  login [--token <refresh>]        Save your session (prints how to get the token)
  whoami                           Show the signed-in account

Events
  events [--past | --all]          Events you host (default: upcoming)
  event <event>                    One event with guest counts

Guests
  guests <event> [--status <s>] [--checked-in | --not-checked-in] [--csv]
                                   List guests. Statuses: ${Object.keys(STATUSES).join(", ")}
  approve <event> <guestId...>     Approve pending guests (or --all). Partiful notifies them.
  decline <event> <guestId...>     Decline pending guests (experimental)
  checkin <event> <guestId...>     Check guests in at the door (--undo to reverse)
  blast <event> --to <s,s> <msg>   Text Blast (SMS + email) to guests with those statuses
                                   [--hide-from-page] — irreversible, max 10 per event

<event> is an event id or a partiful.com/e/... URL.
Commands that message guests ask for confirmation; pass --yes to skip.
Auth comes from PARTIFUL_REFRESH_TOKEN or ${CONFIG_PATH}.`;

// DevTools' copy() is gone once the async body resumes, so capture it synchronously; fall back to a prompt dialog.
const LOGIN_SNIPPET = `((cp)=>(async()=>{const copy=t=>{try{cp(t)}catch{window.prompt('Copy your Partiful token (Cmd+C):',t)}};const db=await new Promise((r,j)=>{const q=indexedDB.open('firebaseLocalStorageDb');q.onsuccess=()=>r(q.result);q.onerror=j});const all=await new Promise(r=>{const q=db.transaction('firebaseLocalStorage').objectStore('firebaseLocalStorage').getAll();q.onsuccess=()=>r(q.result)});const u=all.find(x=>String(x.fbase_key).startsWith('firebase:authUser'));if(!u)return console.error('Not signed in to Partiful in this tab');copy(u.value.stsTokenManager.refreshToken);console.log('Refresh token copied to clipboard for',u.value.displayName||u.value.phoneNumber||u.value.uid)})())(typeof copy==='function'?copy:null)`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    json: { type: "boolean" },
    csv: { type: "boolean" },
    yes: { type: "boolean", short: "y" },
    all: { type: "boolean" },
    past: { type: "boolean" },
    undo: { type: "boolean" },
    status: { type: "string" },
    to: { type: "string" },
    token: { type: "string" },
    "checked-in": { type: "boolean" },
    "not-checked-in": { type: "boolean" },
    "hide-from-page": { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});
const [cmd, ...args] = positionals;

function out(data: unknown, human: () => void) {
  if (flags.json) console.log(JSON.stringify(data, (k, v) => (k === "raw" ? undefined : v), 2));
  else human();
}

function need(arg: string | undefined, what: string): string {
  if (!arg) die(`Missing ${what}. See \`partiful --help\`.`);
  return arg;
}

function die(msg: string, code = 1): never {
  console.error(`error: ${msg}`);
  process.exit(code);
}

/** Read one line from the terminal; with `hidden`, typed or pasted text is not echoed. */
async function ask(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    const write = (rl as any)._writeToOutput?.bind(rl);
    (rl as any)._writeToOutput = (s: string) => (s.startsWith(question) ? write?.(s) : undefined);
  }
  try {
    return await rl.question(question);
  } finally {
    if (hidden) process.stdout.write("\n");
    rl.close();
  }
}

async function confirm(question: string) {
  if (flags.yes) return;
  if (!process.stdin.isTTY) die("Refusing to send without --yes when not interactive.");
  const answer = await ask(`${question} [y/N] `);
  if (!/^y(es)?$/i.test(answer.trim())) die("Aborted.", 2);
}

function parseStatuses(s: string | undefined): Status[] {
  const list = need(s, "--to <statuses>").split(",").map((x) => x.trim()).filter(Boolean);
  const bad = list.filter((x) => !(x in STATUSES));
  if (bad.length) die(`Unknown status: ${bad.join(", ")}. Use: ${Object.keys(STATUSES).join(", ")}`);
  return list as Status[];
}

function fmtDate(iso: string | null, tz: string | null) {
  if (!iso) return "TBD";
  return new Date(iso).toLocaleString("en-US", {
    timeZone: tz ?? undefined, month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
  });
}

function table(rows: Record<string, unknown>[]) {
  if (!rows.length) return console.log("(none)");
  const cols = Object.keys(rows[0]!);
  const w = cols.map((c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(w[i]!)).join("  ").trimEnd();
  console.log(line(cols.map((c) => c.toUpperCase())));
  for (const r of rows) console.log(line(cols.map((c) => String(r[c] ?? ""))));
}

function csv(guests: Guest[]) {
  const questions = [...new Set(guests.flatMap((g) => g.answers.map((a) => a.question)))];
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ["guest_id", "name", "status", "count", "plus_ones", "checked_in", "rsvp_at", "message", ...questions];
  console.log(header.map(esc).join(","));
  for (const g of guests) {
    const ans = new Map(g.answers.map((a) => [a.question, a.answer]));
    console.log(
      [g.id, g.name, g.status, g.count, g.plusOnes.join("; "), g.checkedIn, g.rsvpAt, g.message, ...questions.map((q) => ans.get(q))]
        .map(esc).join(","),
    );
  }
}

async function login() {
  let token = flags.token;
  if (!token) {
    console.log(`1. Open ${"https://partiful.com"} in Chrome while signed in.
2. Open DevTools (Cmd+Opt+J) and paste this into the Console:

${LOGIN_SNIPPET}

3. Paste the copied token below. It is a long-lived credential for your account; it is
   stored at ${CONFIG_PATH} with 0600 permissions.
`);
    token = (await ask("Refresh token (input hidden): ", true)).trim();
  }
  if (!token) die("No token given.");
  const me = await new Partiful({ refreshToken: token }).whoami();
  saveCredentials({ refreshToken: token });
  console.log(`Logged in as ${me.name ?? me.phone ?? me.uid}. Saved to ${CONFIG_PATH}`);
}

async function main() {
  if (flags.help || !cmd || cmd === "help") return console.log(HELP);
  if (cmd === "login") return login();

  const p = new Partiful(loadCredentials());

  switch (cmd) {
    case "whoami": {
      const me = await p.whoami();
      return out(me, () => console.log(`${me.name ?? "(no name)"}  ${me.phone ?? ""}  uid=${me.uid}`));
    }

    case "events": {
      const events = await p.listEvents(flags.all ? "all" : flags.past ? "past" : "upcoming");
      return out(events, () =>
        table(events.map((e) => ({
          id: e.id,
          title: e.title.slice(0, 40),
          when: fmtDate(e.startAt, e.timezone),
          status: e.status,
          going: e.counts.going,
          maybe: e.counts.maybe,
          pending: e.guestApproval ? e.counts.pending : "-",
          waitlist: e.counts.waitlist,
        }))),
      );
    }

    case "event": {
      const e = await p.getEvent(need(args[0], "<event>"));
      return out(e, () => {
        console.log(`${e.title}\n${fmtDate(e.startAt, e.timezone)} (${e.timezone ?? "?"}) · ${e.status} · ${e.url}`);
        console.log(`Guest approval: ${e.guestApproval ? "on" : "off"}`);
        console.log(Object.entries(e.counts).map(([k, v]) => `${k}: ${v}`).join("  "));
      });
    }

    case "guests": {
      const guests = await p.listGuests(need(args[0], "<event>"), {
        status: flags.status,
        checkedIn: flags["checked-in"] ? true : flags["not-checked-in"] ? false : undefined,
      });
      if (flags.csv) return csv(guests);
      return out(guests, () => {
        table(guests.map((g) => ({
          id: g.id,
          name: (g.name ?? "").slice(0, 30),
          status: g.status,
          party: g.count,
          in: g.checkedIn ? "✓" : "",
          rsvp: g.rsvpAt ? new Date(g.rsvpAt).toLocaleDateString() : "",
          note: (g.message ?? "").replace(/\s+/g, " ").slice(0, 40),
        })));
        console.log(`\n${guests.length} guest(s), ${guests.reduce((n, g) => n + g.count, 0)} people incl. plus-ones`);
      });
    }

    case "approve": {
      const event = need(args[0], "<event>");
      const ids = flags.all ? "all" : args.slice(1);
      if (ids !== "all" && !ids.length) die("Give guest ids or --all.");
      await confirm(`Approve ${ids === "all" ? "ALL pending guests" : `${ids.length} guest(s)`}? Partiful will notify them.`);
      const r = await p.approve(event, ids);
      return out(r, () => console.log(`Approved ${r.approved.length}. Still pending: ${r.stillPending}.`));
    }

    case "decline": {
      const event = need(args[0], "<event>");
      const ids = args.slice(1);
      if (!ids.length) die("Give guest ids.");
      await confirm(`Decline ${ids.length} guest(s)? (experimental endpoint)`);
      const r = await p.decline(event, ids);
      return out(r, () => console.log(`Declined ${r.declined.length}. Still pending: ${r.stillPending}.`));
    }

    case "checkin": {
      const event = need(args[0], "<event>");
      const ids = args.slice(1);
      if (!ids.length) die("Give guest ids.");
      const r = await p.checkIn(event, ids, !!flags.undo);
      return out(r, () => console.log(`${flags.undo ? "Unchecked" : "Checked in"} ${r.changed}. Total checked in: ${r.checkedInTotal}.`));
    }

    case "blast": {
      const event = need(args[0], "<event>");
      const statuses = parseStatuses(flags.to);
      const message = need(args.slice(1).join(" ") || undefined, "<message>");
      await confirm(`Text "${message}" to all ${statuses.join("/")} guests? This cannot be undone.`);
      const r = await p.textBlast(event, message, statuses, { showOnEventPage: !flags["hide-from-page"] });
      return out(r, () => console.log(`Sent to ${r.recipients} guest(s).`));
    }

    default:
      die(`Unknown command: ${cmd}. See \`partiful --help\`.`);
  }
}

main().catch((err) => {
  if (err instanceof AuthError) die(err.message, 3);
  if (err instanceof PartifulError) die(err.message);
  throw err;
});
