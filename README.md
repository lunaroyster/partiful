# partiful

Unofficial library + CLI for managing guests on Partiful events you host. Partiful has no
public API; this calls the same private endpoints the partiful.com web app uses, with your own
session. Endpoints can change without notice.

Courtesy of [bangerlore.com](https://bangerlore.com).

> Not affiliated with or endorsed by Partiful. If you're from the Partiful team: we're happy to
> relinquish the package name, just reach out to me at [x.com/itsarnavb](https://x.com/itsarnavb).

## Install

    npm install -g partiful     # or: npx partiful <command>
    partiful login                   # walks you through copying your session token from partiful.com

Requires Node 18.17+. Your session token is saved to `~/.config/partiful/auth.json` (mode 0600),
or set `PARTIFUL_REFRESH_TOKEN`. It grants full access to your Partiful account; keep it private.

## CLI

    partiful events                          # upcoming events you host
    partiful guests <event> --status pending
    partiful guests <event> --csv > guests.csv
    partiful approve <event> <guestId> ...   # or --all
    partiful checkin <event> <guestId> ...   # --undo to reverse
    partiful blast <event> --to going,maybe "Doors at 8!"

Add `--json` to any command for machine-readable output.

## Library

```ts
import { Partiful, loadCredentials } from "partiful";

const p = new Partiful(loadCredentials());
const pending = await p.listGuests(eventId, { status: "pending" });
await p.approve(eventId, pending.filter(g => g.answers.length).map(g => g.id));
```

## Endpoints used

| Operation      | Call                                                         |
|----------------|--------------------------------------------------------------|
| auth           | securetoken.googleapis.com refresh → Firebase ID token       |
| list events    | `getMyUpcomingEventsForHomePage`, `getMyPastEventsForHomePage` |
| event          | `getEventInfo`                                               |
| guest list     | Firestore `events/{id}/guests`                               |
| approve        | `updateGuestStatuses {toStatus: APPROVED}`, `approveAllGuests` |
| decline (exp.) | `updateGuestStatuses {toStatus: REJECTED}` (unverified)      |
| check in       | `updateCheckInStatus`                                        |
| text blast     | `createTextBlast`                                            |

## License

MIT
