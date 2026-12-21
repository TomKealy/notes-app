# Notes

Project management for teams that already run everything out of a shared Google Doc:
a blank page that holds **dates, text and tasks**, plus Roam-style links so the notes
connect up across the team.

```sh
npm install
npm start          # http://localhost:3000
npm test
```

Teammates on the same network open `http://<your-machine>:3000`. Data lives in
`data/notes.db` (SQLite). Set `PORT` or `DB_FILE` to change either.

## Writing

| Type          | Does                                                     |
| ------------- | -------------------------------------------------------- |
| `[] `         | task (`[x] ` for a done one), ⌘/Ctrl+Enter ticks it      |
| `- `          | bullet; Tab / Shift+Tab to indent                        |
| `# `          | heading                                                  |
| `[[Page]]`    | link to a page, creating it if needed                    |
| `@name`       | tag a person; the task lands on their page               |
| `((line))`    | embed another line, which stays in sync (⠿ copies a ref) |

## Pages

- **Daily notes**: one shared page per day, which is the default home. "Today's heading"
  on any project page adds a `[[date]]` heading, so that meeting also shows up on the day.
- **People**: `@alex` is a page with Alex's open tasks, mentions and done tasks
  from every page. Tasks can be ticked off from there. "My tasks" is your own.
- **Pages**: anything else. Each one lists its linked references at the bottom.
- Pages stop at 300 lines (`PAGE_LIMIT` in `shared/parse.js`). Finite on purpose.

## Together

Edits sync live, line by line. You can see who is on the page (avatars, top right)
and which line they're typing in. That line is locked for everyone else until they
leave it, which is how two people never fight over the same sentence.

There are no passwords: whoever opens the app picks a name, as with a shared doc
link. Run it on a trusted network, or put it behind your SSO proxy, before exposing it.

## Layout

```
server/index.js   HTTP (static + read API) and WebSocket (edits, presence)
server/store.js   SQLite schema and queries: pages, blocks, links
shared/parse.js   link syntax, used by server and browser
public/           the browser app, no build step
```
