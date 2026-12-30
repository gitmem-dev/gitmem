# Changelog

All notable changes to gitmem will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.15.1] - 2026-12-30

Run `npx gitmem-mcp init` again in each repo to get the new hook scripts. Nothing to change on the database.

### Fixed

- **Two chats in the same project no longer share one gitmem session.** The Claude desktop app and Cursor run one gitmem
  server for all of their chats, so a second chat in a project joined the first one's session: their recalls, threads and
  closing notes were mixed, and closing one closed both. Each chat now has its own. Terminals each have their own server
  and work as before. (GIT-103)
- **One chat's unconfirmed scar no longer blocks another chat's push.** On Windows this happened between terminals too.
  (GIT-103)
- **A call that could belong to more than one chat is refused, with the open sessions listed.** gitmem used to take it as
  coming from the chat that started last. (GIT-103)
- **Records a chat files through a second gitmem server go to that chat's session and project.** (GIT-103)

### Changed

- **`session_start` takes a `chat_id`**, and every tool that works on a session takes `gitmem_session_id`. The session
  start hook tells your agent to pass both. Run `npx gitmem-mcp init` again in each repo to get the new hooks. (GIT-103)

### Security

- **The MCP SDK is now at least 1.32.3.** Older versions are flagged by scanners. The flaws are in its web server and login
  code, which gitmem does not use, and new installs already got a fixed version.

## [1.15.0] - 2026-12-30

Run `npx gitmem-mcp init` again in each repo to get the new hook scripts. Nothing to change on the database, on any
version since 1.8.0.

### Added

- **Move records from one project to another** with `npx gitmem-mcp migrate-project --from default --to my-api`. It moves
  learnings, decisions, sessions, threads and the links between them, on free and Pro. `--dry-run` shows what would move,
  `--match <text>` moves only part of it, and `--undo <file>` takes a move back. The counts it prints are read back from
  the store. (GIT-140)
- **Name the project once with `GITMEM_PROJECT`.** Sub-agents and containers inherit it. The docs used to name
  `GITMEM_DEFAULT_PROJECT`, which never had any effect. (GIT-144)
- **`compaction_suggestions` lists what could be retired, and changes nothing.** It finds records that say nearly the same
  thing and, on Pro, scars that agents said are fixed, corrected by another record or from another project, in the
  agents' own words. Each suggestion comes with the call that would act on it. (GIT-147)
- **`retire_record` takes several `ids` at once**, for one reason. All are retired, or none, and
  `reopen_record(batch: …)` brings them back together. (GIT-147)
- **`create_decision` takes `amends`**, for a decision that changes an older one only in part. The old one stays, and
  `session_start`, `search` and `list_decisions` show the change beside it. (GIT-147)
- **`log` has `offset`** and says when there is more. Each entry now shows its ID. (GIT-147)
- **Read credentials from files.** Add `_FILE` to `GITMEM_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
  `OPENROUTER_API_KEY` or `OPENAI_API_KEY` and give a file's path, for example a Docker secret. `activate` never copies such
  a value into its own config. If the file cannot be used, gitmem says so and does not quietly use another key. (GIT-141)
- **`health` shows the embedding provider**, or why embeddings are off. (GIT-141)

### Changed

- **`OPENAI_BASE_URL` now applies to gitmem.** If you use `OPENAI_API_KEY` for embeddings and already set this variable for
  another tool, gitmem's OpenAI requests go there too. An unusable value turns embeddings off; gitmem never falls back to
  OpenAI's public address or another provider. (GIT-141)
- **`init` names a new repo after its folder**, so its records do not mix with other repos' in `default`. It says so, and
  `--project <name>` picks another name. Nothing changes if you already have records in `default`, or on Pro. (GIT-144)
- **`session_start` says when nothing names a project**, in one line with the fix. (GIT-144)
- **What an agent says when it dismisses a scar is kept** with the usage record on Pro. Before, only `N_A` or `REFUTED`
  was. (GIT-147)
- **Critical scars no longer fade.** On Pro with local search, a scar that is often dismissed ranks lower over time. That
  now leaves out critical ones. (GIT-147)

### Fixed

- **Tools called before `session_start` save to the project you configured.** They used `default`, whatever your config
  said. The session start hook now also finds the repo's config from a subfolder. (GIT-144)
- **Resolving a thread records the link in the thread's project**, not in `default`. (GIT-144)
- **On the free tier, two servers saving a learning, decision or session at the same moment no longer lose one of
  them.** The lock they share could also be broken while it was being taken. (GIT-140)
- **On the free tier, `log` listed decisions from every project.** (GIT-147)
- **On the free tier, a damaged store file is reported and left as it is.** gitmem took it for an empty one, so the next
  save replaced everything in it. Files are now also written in one step, so a crash cannot leave half of one. (GIT-147)
- **Free-tier search, and finding duplicates, work in every language.** Only English letters counted before, so a lesson
  in Russian or Japanese was never found. (GIT-147)
- **On Pro, a project name with a dot in it, such as `my.app`, no longer breaks `log` and other lists.** (GIT-147)
- **`log` says when the store could not be read.** It said "No entries found". (GIT-147)
- **`gitmem check` finds the OpenRouter key that `activate` saved.** It looked only at environment variables and reported no
  embedding provider. It now follows `GITMEM_EMBEDDING_PROVIDER` too, as the server does. (GIT-141)
- **Documented the Ollama and embedding settings**, with a warning not to mix embedding sizes in one store. (GIT-141)
- **`session_close` finds the Claude Code transcript** when the folder path has a dot or an underscore in it, and on
  Windows. (GIT-136)

Windows. Every release is now tested on a Windows machine first: a fresh install, whole sessions on free and Pro, and
the hooks. A session in a real client there has not been tried yet.

- **The hooks work in Git Bash.** They took every running session for a dead one, so the check before a push and the
  close reminder never appeared. `GITMEM_DIR` and `GITMEM_HOME` may now hold a path like `C:\Users\me`. (GIT-136)
- **The prompt hook finds gitmem when it runs through `npx`.** Windows keeps npx's cache in another folder, so relevant
  scars were never added to a prompt. (GIT-136)
- **The session start hook finds gitmem set up for your user account**, not only for the repo, when `jq` is not installed.
  (GIT-136)
- **The hooks read `jq`'s output correctly.** With `jq` installed, they misread every value, and the credential guard let
  everything through. (GIT-136)
- **Search results are cached.** The cache used file names Windows does not allow, so nothing was ever kept. The cache
  is now in your user folder instead of `C:\tmp`. (GIT-136)
- **A file that is open elsewhere for a moment no longer loses a confirmation.** gitmem tries again for about half a
  second when a hook or a virus scanner is reading its files. (GIT-136)
- **`index_docs` splits files with Windows line endings at their headings.** Re-index with `force` for files that have
  not changed. (GIT-136)
- **User names in paths on drives other than C: are removed** from diagnostics and feedback. (GIT-136)

### Security

- **Container scans no longer flag zod.** gitmem now uses zod 4.6.6 or later, the first version with the fix for
  GHSA-mrhx-c7xc-m3w5 (CVE-2023-54404). You can drop the ignore entry from your scanner. Nothing changes in how tools
  read their input; messages about wrong input are worded a little differently. (GIT-146)
- **`uuid` is no longer a dependency.** Scans flagged it as well, for GHSA-w5hq-g745-h8pq. gitmem never used the affected
  part, and now makes its IDs with Node itself. (GIT-146)

## [1.14.0] - 2026-12-30

Less noise, mostly for new users. Update the package and restart your editor. Nothing to change on the database, on any
version since 1.8.0.

### Changed

- **New installs start with an empty memory.** `init` used to add 12 general lessons, and early recalls showed little
  else. Add them with `npx gitmem-mcp init --starters`, at any time. If you already have them, nothing changes. (OD-684)
- **On the free tier, `recall` returns nothing when nothing fits.** It always returned its best guess, even when the plan
  and the lesson shared only words like "whether" or "the". Now they must share a distinctive word. `prepare_context` and
  the prompt hook follow the same rule; `search` does not. (OD-684)
- **`confirm_scars` says when it did not record what you sent**, and why, instead of "No recall-surfaced scars to
  confirm". (OD-684)

### Added

- **Leave the starter scars out** with `GITMEM_RECALL_STARTERS=false`, or `include_starters: false` on one `recall` or
  `search`. (OD-684)
- **Quiet mode.** `GITMEM_QUIET=1` drops the color, the logo and the instruction to repeat every result word for word.
  The content is the same. (OD-684)

## [1.13.1] - 2026-12-29

Update the package, run `npx gitmem-mcp init` again in each repo, and restart your editor. Nothing to change on the
database, on any version since 1.8.0.

### Changed

- **The close reminder now goes to you, not to your agent.** It told the agent to run the closing questions, so agents
  closed sessions nobody had asked to close. You now see one line, once per chat: say "closing" when you are finished.
  Your agent is told nothing and no longer gets an extra turn for it. **Run `npx gitmem-mcp init` again in each repo:** the hook
  scripts there are copies. (GIT-68)
- **No more "No recall() was run" warning when an agent saves a learning or a decision.** Writing something down is not
  a risky action. `session_close` still gives it, and so do the hooks before pushes and deploys. (GIT-68)
- **Dismissing a scar that does not apply takes 20 characters instead of 50.** `APPLYING` and `REFUTED` still need 50.
  (GIT-68)

## [1.13.0] - 2026-12-29

Update the package and restart your editor. Nothing to change on the database, on any version since 1.8.0.

### Added

- **Retire a scar or decision that is out of date.** Name the ones a new record replaces in `supersedes` on
  `create_learning` or `create_decision`, or link two existing records with the new `retire_record` tool. When nothing
  replaces it, give `retire_record` the evidence instead: a commit, a PR or the reason. A retired record leaves `recall`
  and session start. `search` still finds it, marked with its replacement or the evidence. Nothing is deleted, and
  `reopen_record` undoes it, or an `archive_learning`. Circular replacements and ones across projects are refused.
  Works the same on free and Pro, and an upgrade from free to Pro keeps it. (GIT-147)
- **Read past decisions.** `list_decisions` lists them by project, date or text, and opens one in full by ID. Before,
  session start showed the last five days and nothing on Pro could show an older one. (GIT-147)
- **Leave wins out of recall** with `GITMEM_RECALL_WINS=false`, or `include_wins: false` on one call. (GIT-147)

### Changed

- **`search` finds decisions on Pro**, as it already did on free. Decisions are matched on words, not meaning, and are
  listed after the learnings on both. (GIT-147)

### Known limits

- Other gitmem servers on the same Pro database stop recalling a retired scar at their next refresh, within 15 minutes.
  Versions before this one still show a retired decision at session start until it is five days old.

## [1.12.2] - 2026-12-29

A patch release for Pro: update the package and restart your editor. If gitmem works for you today, there is nothing to
change on the database.

### Fixed

- **A running Pro server no longer downloads the whole memory index every 15 minutes.** Every server did, whether or
  not anything had changed, for as long as it ran, which could use gigabytes of Supabase egress a day with several
  editors open. It now asks whether anything changed, which costs one small request, and fetches only the rows that did.
  Learnings saved by another session still arrive within 15 minutes, and `gitmem-cache-flush` still downloads
  everything. If you set `GITMEM_CACHE_TTL_MINUTES` or `GITMEM_STALE_CHECK` to work around this, you can remove it.
  ([#65](https://github.com/gitmem-dev/gitmem/issues/65))
- **A Pro server exits when its editor is gone.** The refresh timer kept it running, and polling Supabase, until someone
  killed it. A save that is under way finishes first. ([#65](https://github.com/gitmem-dev/gitmem/issues/65))
- **`GITMEM_CACHE_TTL_MINUTES` is limited to 1 to 10080 minutes (a week).** A value that was not a number, or above
  35,791, made the refresh run continuously. The log now shows the value in use, and says so when it is not the one you
  set. `GITMEM_STALE_CHECK=False` now works like `false`. Both settings are now documented.
  ([#65](https://github.com/gitmem-dev/gitmem/issues/65))
- **Pro works on new Supabase projects.** Projects created since 2026-05-30 no longer give the service role access to
  new tables, and `setup.sql` did not ask for it, so every read and save failed with `permission denied` (`42501`). The
  file now grants the service role what gitmem uses, and nothing to `anon` or `authenticated`. **This is only for new
  installs. If gitmem works for you today, there is nothing to do.** If you set up a new project and got
  `permission denied`, run the SQL from `npx gitmem-mcp setup` again: it is safe to repeat. (GIT-133)
- **A `permission denied` from Supabase now says how to fix it.** `health`, `check` and the server log tell apart tables
  without permissions and a key that is not the service role key. `health` used to call both "store unreachable".
  (GIT-133)

## [1.12.1] - 2026-12-28

A patch release: install it and run `npx gitmem-mcp init` again in each repo, which updates the instructions and hook
scripts already there. Nothing to change on the database.

### Fixed

- **A standard `session_close` works in one call.** The instructions `init` writes told the agent to save the closing
  reflection in `.gitmem/closing-payload.json`, where gitmem no longer looks, so the first close failed and the
  reflection had to be sent again. The four instruction files, the Stop hook, the docs and the tool descriptions now
  say to pass the answers as parameters of `session_close`. **Run `npx gitmem-mcp init` again in each repo to update
  the instructions you already have:** it now replaces the text between the gitmem markers and nothing else. It used to
  leave an existing section as it was. (GIT-137)
- **The Stop hook asks the same 9 questions as the instructions.** It asked 7, and called one of them by a name
  `session_close` does not know. (GIT-137)
- **An old payload file no longer gets in the way of a close.** `init` used to leave a blank payload form in the store,
  whose empty timestamps made a standard close fail on Pro; it no longer writes one, and existing ones are ignored. On
  the free tier a used payload file was never removed, and the next close was refused because the file named the
  previous session; it is now removed, as on Pro. (GIT-137)
- **Search results are cached again after the cache folder is deleted.** If `~/.cache/gitmem` was cleared while gitmem
  was running, every cache write failed until a restart. (GIT-137)
- **The "Memory store found but NOT being read" notice now ends.** It showed at every `session_start`, even after the
  `migrate-root` it asked for, because the copied store stayed where it was and still counted as unread.
  `migrate-root` now checks that everything arrived and writes `migrated-to.json` into the old store, which ends the
  notice. If a file could not be merged it writes nothing, and the notice stays. `migrate-root --dismiss` ends the
  notice without copying anything. If you ran `migrate-root` on an earlier version and still see the notice, run it
  once more: records are matched by id, so nothing is duplicated. (GIT-139)
- **`migrate-root` refuses an option it does not know**, before it copies anything. A misspelt `--dismiss` would
  otherwise have copied the store in. (GIT-139)
- **The Claude Code hooks no longer leave a folder in the temp directory on every tool call.** They took the session
  id from a variable Claude Code does not set and fell back to their own process id, so each run made a new
  `/tmp/gitmem-hooks-<pid>` and nothing removed it. They now use the `session_id` in the hook's input, keep one folder
  per session in `~/.gitmem/hook-state/`, and remove it when the session ends. Each session start also deletes state
  folders unused for a day, including the old ones in `/tmp`. **Run `npx gitmem-mcp init` again in each repo:** the hook
  scripts there are copies, and it now updates them and adds the new `SessionEnd` hook, leaving your other hooks as
  they are. (GIT-138)
- **The recall reminder and the Stop hook's close reminder now count across a session.** Both go by the number of tool
  calls, and for the same reason that count never passed 1. Expect to see them where you did not before: the recall
  reminder after 10 tool calls without a recall, the close reminder once per session after 5 tool calls or 5 minutes.
  (GIT-138)
- **Running the hook tests no longer wipes the hook state of live sessions.** They work in a private folder and refuse to
  run anywhere else. `uninstall-hooks`, which deleted the state of every session on the machine, now deletes only
  folders unused for a day. (GIT-124)

### Changed

- **`session_start` shows the path of the store it reads**, on every start. (GIT-139)
- **`session_close` declares all its parameters**: the 9 fields of `closing_reflection`, `learnings_created`,
  `open_threads`, `decisions` and `scars_to_record`, also under the names `gitmem-sc` and `gm-close`. A payload file
  still works, and `session_start` shows the path to write it to. (GIT-137)

## [1.12.0] - 2026-12-26

Contributed by Tyler (TenTides) in pull requests #82, #83 and #84.

### Added

- **`GITMEM_LICENSE_URL` sends the license check through a gateway**, so the license key can stay in a gateway or
  secret manager and the processes that run gitmem hold only a stand-in. It is a base URL: the check posts to
  `<GITMEM_LICENSE_URL>/rest/v1/rpc/gitmem_validate_license` with the same headers and body, the key in `p_api_key`.
  It is read from the environment only; `activate` does not save it. Unset, nothing changes. A value that isn't an
  http(s) URL, or has a username, password, query or fragment in it, is refused with a warning, and no license check is
  made: the license counts as invalid (the server runs on the free tier, `activate` stops). It never falls back to
  gitmem's license server. A plain `http` base on a non-local host works but warns once. A cached license answer now
  counts only for the URL that gave it. `deactivate` always uses gitmem's license server. (#82)
- **The Pro setup guide explains routing Supabase calls, OpenRouter calls and the license check through a gateway**
  that holds the real keys, with `activate --no-save-keys`: the paths and headers a gateway has to handle, why to set
  `GITMEM_SEARCH_MODE`, and that every gitmem process on a licensed machine sends the machine's own install id, since
  one machine is one activation. (#82)
- **`deactivate --keys-only` removes the saved keys without releasing the device.** It removes `api_key`,
  `supabase_url`, `supabase_key`, `openrouter_key` and `database_url` from `config.json`, as `deactivate` does, keeps
  every other field, and deletes `license-cache.json` (it holds the first 16 characters of the license key), but makes
  no request to the license server, so the device stays registered and a later `activate` carries on where it was.
  gitmem then reads the license key and credentials from the environment only. It prints key names, never values, and
  leaves a `config.json` with none of the keys untouched. Use it when the keys move to a secret manager. (#83)

### Changed

- **`activate --no-save-keys` now points at `deactivate --keys-only`** when earlier keys are still in `config.json`,
  which removes them and keeps the device registered. It pointed at `deactivate`, which also releases the device. (#83)
- **`deactivate` refuses an option it does not know**, with exit 1, before it changes or sends anything. It used to
  ignore its arguments, so a misspelt `--keys-only` would have released the device. (#83)

### Fixed

- **Transcript search, transcript indexing at `session_close`, the decay refresh at `session_start` and `gitmem check`
  find the Supabase URL and key where the rest of gitmem does.** They read the environment only, and all but the decay
  refresh read only `SUPABASE_SERVICE_ROLE_KEY`. So with the values in `config.json` (where `activate` saves them),
  recall worked while these failed, and recall's "dismissed N/M times" note, which shares the decay refresh's settings,
  never appeared; with the key in `SUPABASE_KEY`, transcript search, transcript indexing and `gitmem check` failed.
  They now read the environment first (`SUPABASE_SERVICE_ROLE_KEY`, then `SUPABASE_KEY`) and then `config.json`, like
  the rest of gitmem. With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set, nothing changes. One message changes:
  on a Pro tier with no Supabase URL anywhere, `gitmem check`'s Supabase check still fails, but its error now reads
  `Failed to parse URL from /rest/v1/...` where it read `Failed to parse URL from undefined/rest/v1/...`. (#84)

## [1.11.5] - 2026-11-22

The two Security items and the `--no-save-keys` note were contributed by Tyler (TenTides) in pull request #79.

### Security

- **An existing `config.json` and `license-cache.json` are tightened to owner-only (`0600`) when the gitmem server
  starts**, on macOS and Linux. Until now a file written by an earlier version stayed readable by other accounts until
  you ran `activate` or `deactivate` again, so an install that never re-runs `activate` kept the open file after
  upgrading. A failure to change the mode is logged with the `chmod` command to run, and the server starts anyway.
  Nothing changes on Windows.
- **`migrate-root` creates the `config.json` it copies at `0600`**, whatever the mode of the file in the project
  store, with the same bytes. It used to keep the source's mode, usually `0644`, and so left the copy readable by
  other accounts.

### Changed

- **`activate --no-save-keys` says when earlier keys are still in `config.json`.** It names which of `api_key`,
  `supabase_url`, `supabase_key`, `openrouter_key` and `database_url` are still there (never their values) and points
  to `deactivate`, which removes them. It used to print only "Credentials not saved".

### Fixed

- **`confirm_scars` no longer holds one chat to scars another chat recalled** when both share a gitmem server, as
  all chats in the Claude desktop app do. Each recalled scar now records the session it was recalled under. Pass your
  session id to `recall` and `confirm_scars` (`gitmem_session_id`, or `session_id` where your client keeps it) and
  you are asked only for your own scars; you cannot confirm another session's, and one session confirming a scar no
  longer clears another session's pending copy of it. Without an id nothing changes, except that the rejection now
  names the session each unaddressed scar belongs to. A session id the server does not know is refused.

## [1.11.4] - 2026-11-12

Contributed by Tyler (TenTides) in pull request #76, gitmem's first outside contribution.

### Security

- **`config.json` is now readable only by your user account** (mode `0600`) on macOS and Linux. `activate` keeps
  your license key, Supabase service-role key and OpenRouter key there, and your `DATABASE_URL` if it applied the
  schema with one. The file used to get your system's default mode, usually `0644`, so other accounts on the machine
  could read it. An existing file is tightened the next time `activate` or `deactivate` writes it, and the command tells
  you. To do it now: `chmod 600 ~/.gitmem/config.json`. If another account or a container user has to read it, give
  that process the values as environment variables instead. Nothing changes on Windows, where the default location is
  inside your user profile. `license-cache.json` is owner-only too. (#76)
- **`deactivate` removes `database_url`**, which holds your database password, along with the keys it already removed.
  (#76)
- **The credential guard hook blocks reading `.gitmem/config.json`**, the same way it blocks `.env` and
  `mcp-config.json`. `grep -c` structure checks still work. It is best effort: it matches the default `.gitmem` folder
  name, so a store under a custom `GITMEM_DIR` is not covered. (#76)

### Added

- **`OPENROUTER_BASE_URL` sends OpenRouter calls somewhere else**, such as a proxy, a gateway or an
  OpenRouter-compatible endpoint. Embeddings, transcript embeddings, variant generation and `gitmem check` all use it.
  It is read from the environment only; `activate` does not save it. Unset, nothing changes: calls go to
  `https://openrouter.ai/api/v1`. A value that isn't an http(s) URL, or has a username, password, query or fragment in
  it, is refused with a warning, and gitmem makes no OpenRouter calls until it's fixed. It never falls back to
  openrouter.ai. A plain `http` base on a non-local host works but warns once that the key is sent unencrypted. If you
  already set `OPENROUTER_BASE_URL` for another tool, gitmem uses it too. (#76)
- **`activate --no-save-keys`** keeps your license key, Supabase URL and service-role key, OpenRouter key and
  `DATABASE_URL` out of `config.json`, for people who supply them from a secret manager. gitmem already reads
  `GITMEM_API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `OPENROUTER_API_KEY` from the environment first.
  Without the option, `activate` saves what it resolved, as before. The option does not remove values an earlier
  `activate` saved; delete them from `config.json` by hand. (#76)

## [1.11.3] - 2026-10-24

**Two agents on one machine no longer share a session.** If you ran Claude Code next to Claude
Desktop (or Brain through the desktop bridge) against the same gitmem store, one agent's
`confirm_scars` could open the other's push gate, and could replace confirmations the other had
already made. Now:

- A session belongs to the app that started it. Another app's gitmem server will not take it over,
  even after the first one's server restarts. The app that owns it still picks it up again after a
  restart.
- Confirmations and surfaced scars are only ever added, never replaced. Each entry records which
  agent, server and app wrote it.
- The push gate checks your own session, scar by scar. A scar from a new `recall` holds the gate
  until you confirm it.
- `confirm_scars` no longer says ACCEPTED when its write did not land.

Nothing to change on your database. For the full fix, update every gitmem install on the machine:
an older server still ignores who owns a session. Thank you to everyone running more than one
agent at a time. Your reports showed us this. (GIT-128)

## [1.11.2] - 2026-10-04

**Just upgrade the package. Nothing to change on your database.** No schema change; setup.sql is
untouched, and this release was checked against a project on the 1.8.0 `setup.sql` and on the
current one.

**`session_close` closes the session you name, or refuses.** On 2026-10-04 a close that named one
session landed on another, already-closed one and overwrote its close. The Claude remote-devices
bridge strips a parameter called `session_id`, so the server received no id and silently fell back
to the session it was bound to. Now:

- `session_close` accepts the same id as `gitmem_session_id`, a name a proxy will not claim. If
  both are given and differ, it refuses. Prefer `gitmem_session_id`.
- Closing a session that is already closed is refused unless you pass `reclose: true`. A close that
  only partly saved (some threads did not sync) can still be retried.
- A close with no id is refused while several sessions are live on the machine, and the live ones
  are listed. It used to guess.
- A resolved id that differs from the requested one is refused before anything is written, and the
  result and display show the full id actually written. The incoming id is logged to stderr.
- `closing-payload.json` now lives in the session's own folder (`sessions/<id>/closing-payload.json`)
  and is refused if it names another session. The old shared file at the store root is still read
  for one release when it carries a `session_id` naming the session being closed (the Stop hook,
  `gitmem init` and the agent templates now tell agents to include it), or, with no `session_id`,
  only while a single session is live. (GIT-122, #69)

**Closing a session twice no longer fails every thread.** `session_close` reported every open
thread as failed when a session was closed a second time, or closed after the server restarted.
Threads stored on the session row come back as JSON strings and were handed to the Supabase thread
sync unparsed, so each had no id and the sync threw
`Cannot read properties of undefined (reading 'includes')`. The close returned `PARTIAL` with
`undefined (...)` entries. Stored threads are now parsed first, and a thread with no id fails with a
clear message. No data was lost: the unsynced threads stayed in `threads.json` and the next close
retried them. (#67)

**For contributors: running the e2e suite no longer deletes your real `~/.gitmem`.**
`cursor-cross-tool.test.ts` ran `gitmem uninstall --all` with your real HOME, and `--all` removes
the memory store. Those tests now run against a scratch HOME, every e2e helper refuses a gitmem
process whose store is outside `os.tmpdir()`, and the other e2e files that used your real store are
sandboxed too. Test-only change; the product and `uninstall --all` are unchanged. (GIT-123, #68)

## [1.11.1] - 2026-09-22

**Just upgrade the package. Nothing to change on your database.** Every fix below works on a project
still on the `setup.sql` you first ran, back to 1.8.0, and was checked against a project on exactly
that schema and on the current one.

**Recall works when it has to ask your database.** When the local index was not ready, or with
`GITMEM_SEARCH_MODE=remote`, recall called a database function that `setup.sql` never created. It
got an error and returned no scars. It now calls `gitmem_scar_search`, which every project has, and
falls back to the older function only where that exists. (GIT-114)

**A fresh install now finds its starter lessons.** `gitmem init` put your memory in the repo's
`.gitmem/`, but gitmem reads `~/.gitmem`, so a new install started with none of its starter lessons
and was told its memory was "NOT being read". `init` now puts your memory where gitmem reads it
(`GITMEM_DIR`, else `GITMEM_HOME/.gitmem`, else `~/.gitmem`). The repo's `.gitmem/` keeps only
`config.json`, with the project name, and the hook scripts. A repo set up that way no longer
triggers the warning. `gitmem uninstall` removes the repo's files and keeps your memory, which every
project shares, unless you pass `--all`. The session-start hook now finds the project name without
jq. (GIT-115)

If an older `init` put lessons of your own in a repo's `.gitmem/`, session_start still points them
out. `npx gitmem-mcp migrate-root` copies them into `~/.gitmem`.

**`install-hooks` and `uninstall-hooks` keep your own hooks.** They used to replace or delete every
hook in `.claude/settings.json` or `.cursor/hooks.json`. Now they add or remove only gitmem's hooks,
back the file up first, and print what changed. A file that is not valid JSON is left alone instead
of being replaced. `gitmem init` and `gitmem uninstall` use the same matching, so a hook of yours
that shares a matcher with gitmem's, or lives in a folder named gitmem, is no longer removed or
mistaken for gitmem's. (GIT-120, GIT-115)

### Fixed

- **Hooks work on a stock Mac.** The prompt hook ran `timeout`, which macOS does not have, so it
  never returned scars there. The time limit now lives inside gitmem. When gitmem or node cannot be
  found, the hook says so instead of staying silent. (GIT-116)
- **A thread that failed to sync is no longer marked synced.** `session_close` reports PARTIAL and
  names the thread ids that did not reach your database. Those threads stay in `threads.json` and
  the next session tries again. (GIT-117)
- **A failed index reload no longer empties recall.** If reloading scars from your database fails,
  gitmem keeps the index it had, falls back to the on-disk cache, and retries in the background.
  `create_learning` says when the new learning is saved but not yet searchable. (GIT-118)
- **`archive_learning` accepts a short id.** Archiving by id prefix failed on every project with
  "operator does not exist". Archiving an id that does not exist used to report success; it now says
  nothing was archived. (GIT-119)
- **Updates that change no row are reported as not saved.** This covers thread resolve, touch and
  auto-archive, session embeddings, superseded sessions, relevance data and transcript paths. Each
  one used to count as success. (GIT-119)

## [1.11.0] - 2026-09-21

**Just upgrade the package. Nothing to change on your database.** Every fix in this release works on
a project still on the `setup.sql` you first ran, back to 1.8.0. Each one was checked against a
project on exactly that schema.

**A chat in one project no longer continues another project's session.** The desktop app runs one
gitmem process for every chat. Starting a session for project Y while a project X chat was open used
to resume X's session, swapping the project you asked for for X's and saying so only on stderr.
`session_start(project: Y)` now starts a Y session and leaves X open and resumable. Called with no
project, it resumes the most recent session and names that session's project in its output.
`force: true` carries activity forward only from a session of the same project. (GIT-86)

**Every write now says whether it was actually saved.** `create_learning`, `create_decision`,
`create_thread`, `resolve_thread`, `archive_learning`, `record_scar_usage` (single and batch),
`session_close`, `promote_suggestion` and `save_transcript` now report `durable` and `stored_in`
alongside `success`. `success` means the record reached your database. Before this,
`resolve_thread` reported success even when your database never recorded the resolve, so other
sessions still saw the thread as open. Now it says `RESOLVED LOCALLY ONLY — not durable`. (GIT-101)

**Stop enforcement was inactive on machines without jq; fixed.** (GIT-112)

### Fixed

- **Sessions start without re-downloading the whole index.** On Pro, nearly every `session_start`
  changes a few scar scores, and the next start used to download every learning with its embedding
  again. Now only the changed rows are fetched: in testing, 42 KB instead of 922 KB for 250
  learnings. (GIT-98)
- **The hooks read the same store as the server.** They looked for `.gitmem` in the current directory
  instead of `GITMEM_DIR`, then `GITMEM_HOME`, then `~/.gitmem`, so they could see no session or
  someone else's. They now skip sessions whose server process has exited, and the Stop hook prints
  the exact path of `closing-payload.json`. (GIT-99)
- **`session_close` says where it looked for your payload.** With no `closing-payload.json` and no
  inline reflection, it now reports `closing-payload.json not found at <path>` instead of asking you
  to answer the closing questions again. (GIT-99)
- **The startup write check can no longer hang silently.** It gives up after 10 seconds and reports
  "timed out, durability UNVERIFIED", and a database that refuses the connection is reported as
  unreachable rather than OK. `health` now shows the latest verdict. (GIT-102)
- **`session_close` warnings say what failed.** Each warning names the part that failed and why, and
  says whether the session itself was saved. Before, a close showed only `WARN N write failures`.
  (GIT-102)
- **No more `metrics` failure at `session_start`.** A metrics row now waits for its session row to
  exist. (GIT-73, listed under *Known issues* in 1.10.0)
- **Knowledge-graph links for threads are saved.** They wrote a thread id where the database expects a
  UUID, so every one was rejected. (GIT-105, listed under *Known issues* in 1.10.0)
- **`migrate-root` merges your memory instead of skipping it.** If your home store already had
  learnings, threads, decisions or sessions, the project store's were skipped as "already exists". They
  are now merged record by record: the newer version wins and the other is written to
  `migrate-root-conflicts.json`, after a backup. Running it again changes nothing. (GIT-100)
- **No false "Memory store found but NOT being read" on macOS.** Paths under `/var` and
  `/private/var` (and any symlink) were compared as text, so the store gitmem was reading could be
  reported as unread. (GIT-107)

### Changed

- **Releases are gated on a database still on 1.8.0's `setup.sql`, and on the hooks passing
  without jq.** Nothing is published unless both pass. (GIT-83, GIT-109)

## [1.10.0] - 2026-09-21

**Sessions that weren't being saved now save.** On your own Supabase project, a `session_close` was
rejected by the database, and the session never saved, whenever it carried sub-agent observations,
child-agent records, or a Claude Code session id. gitmem attaches that id whenever it finds the
session's transcript, which is most Claude Code CLI and desktop sessions. The close reported
`FAILED`, but the session was gone. Those closes now save. (GIT-110)

**Re-running `setup.sql` is recommended, not required. It's safe to run more than once.** If you
skip it, everything still works. The one difference: the scar-scoring function keeps its old
behaviour, rewriting every scored scar on each `session_start`. That makes the next process start
re-download your embedding index instead of reading it from disk. Re-running `setup.sql` installs
the version that only rewrites scars whose score actually changed.

**`health` will probably show more failures than before. That isn't a regression.** Those writes
were already failing; `health` used to count them as successes. The ones that remain are listed
under *Known issues*.

This release is for Pro stores, meaning your own Supabase project. Before it, gitmem assumed columns
and tables that a project set up from `setup.sql` doesn't have. Anything written to them failed, and
in the worst case a whole session was lost. gitmem now writes only what your project has, whether or
not you've re-run `setup.sql`.

### Fixed

- **Session closes were being lost (GIT-110).** If a Claude Code CLI or desktop session found its
  transcript, or recorded sub-agent observations or child agents, `session_close` sent columns your
  project doesn't have. The database rejected the whole write, and the session was never saved (the
  close did report `FAILED`). gitmem now checks once per process which optional columns your
  project has, using a
  small read-only query, and writes only those.
- **Scar usage is recorded again.** Usage was written to a table name that doesn't exist on your
  project, so every usage record was lost. That also meant the scar-scoring and blindspot features
  had nothing to work from. (GIT-84)
- **`confirm_scars` relevance is now saved.** Which surfaced scars you applied, and how relevant you
  rated each one, is now stored in the recall row of `gitmem_query_metrics`, inside its existing
  `metadata` field (`memories_applied`, `memory_relevance`). Before, it went to a column that doesn't
  exist and was matched against the wrong kind of value, so nothing was ever saved. (GIT-109)
- **`archive_learning` now archives.** It also wrote an `archived_at` column your project doesn't
  have, so the update was rejected and the scar stayed active. The column is now written only where
  it exists; the row's `updated_at` still records when it was archived.
- **Analytics, the `session_start` insights and the `session_close` blindspot check work again.**
  They asked the usage table for title and severity columns it has never had. Those now come from
  your learnings. (GIT-108)
- **`health` reports failed writes as failures.** It used to count as a success any write that
  failed but didn't throw an error. That's why the problems above went unnoticed. (GIT-104)
- **`setup.sql` can be re-run.** A second run used to fail partway through. (GIT-84)

### Changed

- **A/B testing of scar enforcement variants is off outside dev tier.** It depends on tables
  `setup.sql` doesn't create, so on your project every variant read and write failed. (GIT-106)
- **Transcripts are uploaded only where the project is set up for them.** `setup.sql` creates
  neither the Storage bucket nor the table transcript upload needs.
- **`hook-scars.json` is now readable only by your user account** (mode `0600`), like the embedding
  cache. It holds learning text. Existing files are tightened on the next start. (GIT-109)
- **The scar-scoring function only rewrites scars whose score changed.** A scored scar stays cached
  on disk across sessions unless its score actually moves. This needs the re-run `setup.sql`.
  (GIT-84)

### Known issues

- **One `metrics` failure at `session_start` can appear in `health`.** A metrics row sometimes
  arrives before its session row exists. Nothing is lost except that one metrics row. (GIT-73)
- **A knowledge-graph link for new threads fails in `health`.** It writes a thread id where the
  database expects a UUID. (GIT-105)

## [1.9.0] - 2026-09-20

**No schema change. You do not need to re-run `setup.sql`.**

This release is about Pro stores, meaning your own Supabase project. It covers two things: gitmem now
works fully on a project that has only `setup.sql` in it, which is every customer project. And it
no longer downloads your whole memory every time a process starts.

### Fixed

- **gitmem no longer depends on an edge function your project doesn't have.** Some reads went
  through `/functions/v1/ww-mcp`, an edge function that exists only on nTEG's own Supabase project
  and was never shipped with the package. On your project every one of those reads returned 404,
  and gitmem quietly carried on without the data. Every read and write now goes directly to your
  project's REST API (PostgREST). What you'll notice:
  - **The `session_start` thread panel now matches `list_threads`.** It used to fall back to the
    local `threads.json` file, which can be stale, while `list_threads` read your Supabase table,
    so the two could show different threads. Both now show the same threads from Supabase. A failed
    session-history read also no longer throws away a successful thread read.
  - **Your last session and recent decisions load at `session_start` again.** Before, that step
    failed silently with `Failed to load last session`.
  - Filter values containing a `.`, such as a title or a version string, are now always treated as
    data. (GIT-97)

### Added

- **An on-disk copy of your embedding index, so short-lived processes stop re-downloading it.** In
  local search mode, every gitmem process downloaded every learning with its 1536-number embedding
  at startup and threw it away on exit. Sub-agents, parallel workers and CI jobs each paid that cost
  again, and one user used up a Supabase egress allowance this way.
  - **How it works now:** each start asks your store one small question, how many learnings it holds
    and when the newest changed (about 100 bytes). If that matches the copy on disk, gitmem loads
    from disk and skips the download. With 250 learnings, a second start went from about 920 KB
    received to about 100 bytes.
  - **Staleness:** any mismatch, corruption or unreadable file counts as a miss, and gitmem
    downloads fresh. It never serves a copy it can't confirm is current.
  - **Parallel starts:** when several processes start at once, one of them downloads and the others
    wait for its copy, instead of all downloading at the same time.
  - **`cache-flush`** skips the disk copy and rewrites it.
  - **Where it lives:** `<gitmem dir>/cache/learnings-vectors-<hash>.json`. The gitmem dir is
    `~/.gitmem`, or `GITMEM_DIR` if you set it. `<hash>` is derived from your Supabase URL, so
    different stores never share a file.
  - **What it contains:** a local copy of your learnings, including titles, descriptions and
    embeddings. The file is written with mode `0600`, so only your user account can read it.
    Deleting it is always safe; gitmem downloads again on the next start.
  - **Opting out:** set `GITMEM_VECTOR_DISK_CACHE=0` (or `false`) to download on every start, as
    before. (GIT-98)

### Known issues

- **A session that changes scar scores can still cause one re-download.** At `session_start`, gitmem
  recalculates scar scores from their usage history. Any scar whose score changes gets a new
  timestamp, and the next process start downloads the index again. Stores with no usage history
  aren't affected. This goes away when per-row delta sync lands.
- **Scar usage and `confirm_scars` relevance aren't recorded on your project yet.** The usage write
  still targets a table name that doesn't exist on customer stores. It's fixed separately (GIT-84)
  and isn't part of this release.

## [1.8.0] - 2026-08-09

**No one loses any information.** Nothing is deleted, nothing is moved, nothing is overwritten.

gitmem now reads one memory store — `~/.gitmem` — no matter which directory a process starts in.
That has been the default since v1.0.10 in February, so for almost everyone this changes nothing
visible. If you are one of the rare installs that still keeps memory in a project-local `.gitmem/`,
your first `session_start` after upgrading will show you exactly where it is, how many learnings,
threads and sessions are in it, and the one command that copies them across. `migrate-root` copies
and leaves the original untouched. Pro users' Supabase memory is unaffected either way.

The rest of this release is about a quieter problem: gitmem was reporting success for failures. A
session that survived an MCP restart was told it had none. A scar search that never reached the
store was answered with "proceed freely". Both are fixed, and both now say what actually happened.

### Fixed

- **A session no longer loses its identity when the MCP server restarts.** Identity was bound to
  `process.pid` and looked up through the active-sessions registry, so any restart — an app update,
  a rebuild, a relaunch — orphaned the entry and every session-required tool reported "No active
  session" for the rest of the session, while writes continued to land correctly. Identity now
  resolves from the durable per-session store on disk; PID is only a disambiguator, and the registry
  is repaired from disk rather than gating access to it. A live session belonging to another server
  is still never claimed, so concurrent sessions remain isolated. `session_close` also no longer
  requires you to pass `session_id` — it resolves the session itself, which is the case a restart
  exists to break. (GIT-89)
- **Scar retrieval failed on every call whenever the local index was cold.** The Supabase fallback
  built its RPC name from the table prefix and a verb, producing a function that exists under no
  prefix, on any deployment — so a `recall` issued before the in-memory index finished loading
  returned nothing at all. That window includes the first `recall` of a session. The RPCs are now
  called by their deployed names. (GIT-93)
- **`confirm_scars` reported a failed retrieval as a clean check.** With nothing surfaced it replied
  "No recall-surfaced scars to confirm. Proceed freely" — the same answer whether the search had run
  and matched nothing or had never reached the store. It now distinguishes the two and names the
  underlying error, and the distinction survives a restart. This is why the retrieval defect above
  could persist unnoticed. (GIT-93)
- **The pre-publish clean-room images could not build.** Every clean-room Dockerfile installed
  `npm@latest` onto a Node 20 base, which stopped working once npm began requiring Node 22.22+. The
  gate that tests the packaged tarball the way a user installs it had been failing silently, because
  a gate only run by hand has no failure signal between uses. (GIT-91)

### Added

- **`npx gitmem-mcp migrate-root`** — copies a project-local memory store into `~/.gitmem`. It copies
  rather than moves, never overwrites a file that already exists at the destination, and reports
  every file it skipped and why. `--dry-run` shows the exact plan first. (GIT-91)
- **A first-run signpost for project-local stores.** If one is found, `session_start` names the path,
  the record counts it holds, and the one command that copies it in. Detection only — the store is
  never read from behind your back, and never silently unread either. (GIT-91)
- **`GITMEM_HOME`** — relocates the developer-scoped root without short-circuiting resolution the way
  `GITMEM_DIR` does. Useful for containers and CI. (GIT-91)

### Changed

- **The `.gitmem` root no longer depends on the working directory.** Resolution used to walk up from
  `process.cwd()`, which meant the MCP server and the SessionStart hook — which do not share a
  directory — could bind one session to two different stores, with writes landing where identity
  resolution never looked. Project-local stores are still fully supported and are now selected
  explicitly with `GITMEM_DIR`. (GIT-91)
- **CI gates publishing on a real restart.** The release pipeline now runs an end-to-end test that
  kills the MCP server process and drives a recovered session over the MCP protocol, so the identity
  fix above cannot regress into a release. (GIT-89)

## [1.7.0] - 2026-08-07

**No destructive changes, no data loss, no migration.** But if you start seeing errors after
upgrading, those failures were occurring before and being reported as success. 1.7.0 makes them
visible.

That is the whole shape of this release. The response contracts changed — new refusal semantics on
dedup, hard errors on sessionless Pro writes, `success: false` closes, a third cache-health status —
so a write that quietly did nothing now says so. Nothing that worked before stops working.

### Fixed

- **`create_learning` silently dropped fields for most learning types.** `applies_when` was assigned
  only inside the `win` branch, so every scar, pattern and anti-pattern since 2026-02-03 had the
  field validated, acknowledged, and discarded. `problem_context` and `solution_approach` had the
  identical defect at the identical site, and `anti_pattern` had no branch at all, reaching the row
  with no severity. All four are fixed together, guarded by a parameterized test asserting that
  every schema-accepted field persists to the stored row for every learning type. Nineteen affected
  records were recovered from session transcripts and row-verified. (GIT-76)
- **`session_close` could fail to persist against a correctly-provisioned store.** The upsert payload
  was built by spreading the existing session record, which on the Supabase-miss path is the local
  file record — a different shape, carrying rendering fields the table does not define. One unknown
  key failed the entire close, so a fresh Pro install could not close its first session. The payload
  is now filtered to the table's known columns, which fixes the shape-drift class rather than the one
  field that surfaced it. (GIT-74)
- **`syncThreadsToSupabase` created duplicate threads at session close.** An unordered 200-row dedup
  window silently truncated the candidate set, so a text-matching thread outside the window fell
  through to "genuinely new" and was created again. The candidate load is now deterministically
  ordered and complete. (GIT-70)
- **Thread scope was resolved four different ways.** `session_start`'s panel, `list_threads`,
  `resolve_thread` and dedup candidate selection each implemented their own view, which is how a
  `weekend_warrior` thread appeared in a `gitmem` session panel while `list_threads` correctly
  excluded it. All four now import one resolver. (GIT-69)
- **Session identity survives an MCP server restart**, instead of the enforcement layer reporting
  "No active session" while the process kept serving. (GIT-51)
- **Write tools no longer fabricate IDs for writes that did not land.** With no active session or an
  unreachable store, `create_thread` returns an unambiguous failure with no minted ID, rather than a
  success payload and an enforcement banner in the same response. (GIT-67, GIT-63)

### Changed

- **Scar surfacing is tiered by confidence.** Recall renders a stub below 0.55, a compact body from
  0.55 to 0.75, an extended body at 0.75 or for the top hit, and the full body for
  blocking-verification scars regardless of score. Measured against the real corpus: high-yield
  recall dropped from 2565 to 487 tokens (81%), low-yield from 246 to 115 (53%). The citation line,
  the acknowledge line that drives `confirm_scars`, and one footer were deliberately left in place —
  they are load-bearing, and trimming honesty to hit a round number is the metric becoming the
  target. (GIT-74, GIT-50)
- **One citation rule, every surface.** `recall`, `search`, `prepare_context` and the compact hook
  path had four separately-drifting copies. They now share one constant — and the two surfaces that
  instructed agents to cite record IDs while rendering none now render them, because an instruction
  ships only where the capability to obey it does. (GIT-74)
- **Compact renderings show honest fields or nothing.** The one-line lesson is drawn from
  `why_this_matters` and `applies_when`; when neither exists the tier is the header alone. The
  previous first-sentence-of-description heuristic rendered provenance metadata or an echoed title
  about as often as a lesson, and a fragment that looks like a judgment is worse than an absent line.

### Known gaps

Consumer verification for three fixes (GIT-67, GIT-69, GIT-70) is deferred to 1.7.1 and tracked in
GIT-83. The test environment is provisioned and standing; the deferral is scope discipline, not an
unknown.


## [1.6.6] - 2026-06-27

### Changed
- **`recall` stubs low-confidence scars to cut wasted tokens**: scars scoring below the `0.55` similarity threshold (already flagged `[low confidence]`, ~66% N/A rate in that band) now render as a one-line stub — title, severity, score, short id, and the `[low confidence]` tag — instead of hydrating their full body (description, counter-arguments, applies-when, why-this-matters, action-protocol, self-check, related triples). High-confidence scars (≥ 0.55) are unchanged, and blocking-verification scars always render in full regardless of score. The `0.55` cutoff is now a single named constant (`LOW_CONFIDENCE_THRESHOLD`) shared by the tag and the stub so they can't drift apart. The scar's id stays visible, so an agent can still pull detail on demand. (GIT-49)

## [1.6.5] - 2026-06-27

### Fixed
- **`resolve_thread` can now resolve threads created by other sessions**: `list_threads` reads the Supabase source-of-truth, but `resolve_thread` previously matched only the local/session cache — so a thread created by another session showed up in `list_threads` yet returned "Thread not found" when you tried to resolve it. These "visible-but-unresolvable" threads piled up across sessions. `resolve_thread` now falls back to looking the thread up in Supabase (by ID, or by text for `text_match`) before failing, resolves it in the source-of-truth, and syncs the local cache. (GIT-46)

## [1.6.4] - 2026-06-11

### Fixed
- **Init wizard upgrades stale configs**: Running `npx gitmem-mcp@latest init` on a project with an existing gitmem config now detects `"gitmem-mcp"` without `@latest` in the args and upgrades it in-place. Previously it skipped with "already configured" and left the stale reference untouched.

## [1.6.3] - 2026-06-11

### Fixed
- **Stale npx cache**: All MCP server configs now use `gitmem-mcp@latest` instead of `gitmem-mcp`. Without `@latest`, npx can serve a cached older version indefinitely — the `-y` flag only auto-confirms prompts, it does not force a registry check. Affects: init wizard, configure command, README, docs, and distribution configs.

## [1.6.2] - 2026-06-11

### Fixed
- **`archive_learning` short-ID resolution**: Accepts 8-character ID prefixes (e.g., `6edd41e6`) in addition to full UUIDs, matching the short IDs shown by `recall` and `search`.

### Added
- **Write-path health check**: New startup diagnostic detects two silent failure classes — (1) Supabase credentials present but tier resolved to FREE (writes go to local files instead of Supabase), and (2) pro/dev tier but resolved tables don't exist (prefix mismatch). Logs a loud warning at startup instead of failing silently on the first write.
- **`GITMEM_TABLE_PREFIX` documentation**: Pro setup guide now documents custom table prefix configuration, mismatch symptoms, and troubleshooting steps.

## [1.6.1] - 2026-05-25

### Fixed
- **Embeddings not generated on Pro tier**: `embedding.ts`, `variant-generation.ts`, and `transcript-chunker.ts` only checked `process.env.OPENROUTER_API_KEY` — never read the key from `.gitmem/config.json` written by `activate`. Now falls back to `getProConfig()` matching how `supabase-client.ts` already resolves credentials.
- **Lossy free→pro migration**: Migration sent all local JSON fields to PostgREST — unknown columns caused 400 rejections, silently dropping records (only first 3 errors shown). Added `KNOWN_COLUMNS` whitelist per table, type coercion for `action_protocol`/`self_check_criteria` (array→TEXT), and full error visibility (no cap).
- **Migration log file**: `.gitmem/migration.log` now written with per-record outcomes (OK/FAIL/SKIP) for debugging.
- **Mid-migration recovery**: `activate` now detects `.pre-migration` backup files from a previous failed upgrade and re-imports them automatically. No new command — just re-run `activate`.
- **Credential exposure**: `activate` now auto-adds `.gitmem/` to the project's `.gitignore` when inside a git repo.

### Changed
- **E2E stress test v1.4**: Restructured from 6 to 8 simulated days. Day 0 wipes Supabase to blank slate. Day 1 seeds realistic 3+ month free-tier user data (starter scars, unknown fields, type mismatches, mixed projects) and tests full upgrade journey including mid-failure recovery and real embeddings from config.json (not env var). 178 tests total.

## [1.6.0] - 2026-05-25

### Added
- **Free→Pro migration**: Running `activate` with existing local `.gitmem/` data automatically migrates learnings, sessions, decisions, and scar usage to Supabase. Local files are archived with `.pre-migration` suffix.
- **Schema auto-apply via DATABASE_URL**: `activate` now falls back to direct Postgres connection when `SUPABASE_ACCESS_TOKEN` is unavailable, using `DATABASE_URL` from env, config, or interactive prompt.

### Fixed
- **Idempotent schema SQL**: `setup.sql` now uses `CREATE TABLE IF NOT EXISTS`, `CREATE OR REPLACE`, and `DO $$ ... END $$` guards throughout — safe to re-run for upgrades without errors.

## [1.5.1] - 2026-05-13

### Fixed
- **CI smoke test tool count**: Updated `EXPECTED_TOOL_COUNTS` to reflect `index_docs` and `search_docs` additions (+2 per tier). The 1.5.0 release failed to publish because the smoke test expected 23 free-tier tools but found 25.

## [1.5.0] - 2026-05-11

### Added
- **`index_docs` tool**: Scan a directory of markdown files, chunk them, and store in a local doc index for semantic search. Supports incremental indexing (only re-processes changed files), force re-index, and project-scoped indexes. Aliases: `gitmem-idx`.
- **`search_docs` tool**: Search indexed repository documentation using semantic similarity (pro tier) or BM25 keyword search (free tier). Returns relevant chunks with file paths for targeted reading. Aliases: `gitmem-sd`.
- **Citation protocol**: `recall`, `search`, and `prepare_context` now include a citation rule instructing agents to cite record IDs when referencing facts from institutional memory.
- **Low confidence tagging**: Recall and search results with similarity below 0.55 are tagged `[low confidence]` — these matches have a 66% N/A rate historically.
- **Session duration on resume**: `session_start` now shows elapsed session time and loaded scar count when resuming or refreshing an existing session.

### Changed
- **Quick close hard gate**: `session_close` with `close_type: "quick"` now rejects sessions over 30 minutes, requiring standard close instead.
- **Standard close recall gate**: `session_close` with `close_type: "standard"` now requires at least one `recall()` call during the session (exemptions: quick close, autonomous agents, sessions with inline reflection).

## [1.4.4] - 2026-03-31

### Fixed
- **Project drift on session resume eliminated**: When resuming an existing session (same hostname+PID), the stored project now overrides whatever the agent passes. Previously, context compaction could cause agents to send the wrong project (e.g., `orchestra_dev` instead of `weekend_warrior`), creating a session under the wrong project with wrong threads and decisions. The active-sessions registry already stored the correct project — it just wasn't used on resume.
- **`closing_reflection` array coercion**: Values passed as arrays in `closing_reflection` are now coerced to strings, preventing schema validation errors on session close.
- **`create_thread` no longer triggers false enforcement warnings**: Removed from `CONSEQUENTIAL_TOOLS` list — creating threads is lightweight and shouldn't require prior recall.

## [1.4.3] - 2026-02-24

### Fixed
- **NULL agent values in query metrics eliminated**: `recordMetrics()` now auto-detects agent via `getAgentIdentity()` when callers don't provide it. Previously 15 of 18 tools omitted the agent field, resulting in NULL values in `gitmem_query_metrics`.

### Performance
- **session_start ~200-300ms faster**: Sessions and threads queries now run in parallel (`Promise.all`) instead of sequentially inside `loadLastSession`.
- **session_close transcript upload no longer blocks**: Transcript save moved from blocking `await` to fire-and-forget via effect tracker. Removes 500-5000ms variable cost from `latency_ms`. Claude session ID extraction remains synchronous.

## [1.4.2] - 2026-02-22

### Fixed
- **Scar usage `execution_successful` nulls eliminated**: N_A confirmations now record `true` (was null/undefined). Q6 text matches now include `execution_successful: true` (was omitted). Fixes 80% null rate in scar effectiveness data.
- **Auto-bridge fires on all session closes**: Previously required Q6 `scars_applied` to be non-empty. Now fires whenever no explicit `scars_to_record` is provided, ensuring confirmations from `confirm_scars` always get recorded.
- **Surfaced scars survive MCP restart**: `getSurfacedScars()` now recovers from the active-sessions registry when `currentSession` is null after MCP restart. Scars surfaced early in a session are no longer silently lost.
- **Session close display shows scar titles**: `reference_context` now leads with the scar title instead of boilerplate. Display uses +/! indicators for applied/refuted scars.

## [1.4.1] - 2026-02-22

### Added
- **AGENTS.md generation**: Init wizard now creates an IDE-agnostic `AGENTS.md` file alongside the client-specific instructions file. Contains tool table, core workflow, sub-agent patterns (`prepare_context`, `absorb_observations`), and example JSON tool calls. Read by Codex, Copilot, Gemini, Cursor, and other AI coding assistants for automatic project discovery.

## [1.4.0] - 2026-02-22

### Changed
- **Starter scar penalty doubled** (0.7x → 0.4x): Earned scars now decisively outrank starter scars in recall and search results. 6 community reports of starter scars drowning out project-specific lessons.
- **Display protocol footer trimmed**: Removed the "Success: You echoed..." line from the display suffix — reduced noise without losing the echo instruction.
- **First-recall message rewritten**: Replaced patronizing welcome text with actionable nudge: "No project-specific lessons yet. Use create_learning to capture your first."
- **Session close description simplified**: Tool descriptions now clearly present two modes (inline params or payload file) instead of demanding the file-first approach.

### Added
- **Thread positional resolve (`#N`)**: `resolve_thread` now accepts `#3` to resolve the 3rd thread in display order. Matches the `#` column shown by `list_threads`.
- **Thread ID column in list_threads**: Thread table now shows short IDs (e.g., `t-24aefd13`) alongside positional numbers — agents can reference by either.
- **Provenance `[starter]` tag**: Recall and search results now annotate starter scars with a dim `[starter]` tag, so agents can distinguish earned vs bundled lessons.
- **Inline `closing_reflection` parameter**: `session_close` schema now exposes `closing_reflection` and `human_corrections` as direct parameters — no payload file needed for simple closes.

### Fixed
- **`log` tool missing `anti_pattern` type**: TypeScript type for `learning_type` filter excluded `"anti_pattern"`, causing type errors when filtering by anti-patterns.

## [1.3.5] - 2026-02-22

### Fixed
- **Free tier recall→confirm_scars flow broken**: Recall on free tier returned scars to the agent but never tracked them in session state, causing confirm_scars to respond with "No recall-surfaced scars to confirm" even when valid confirmations were submitted. Reported across 3 clean room sessions.

### Added
- **E2E regression test for recall→confirm_scars**: Verifies the full free tier flow — create scar, recall it, confirm it — catches the session state tracking gap.

## [1.3.4] - 2026-02-22

### Added
- **Expanded starter scar pack** (7 → 12): Five new community-proposed scars covering multi-agent delegation, memory hygiene, and communication patterns.
- **Closing payload pre-seeded during init**: `closing-payload.json` template created at install time, preventing Write permission prompt on first session close.
- **`contribute_feedback` tool**: Agents can submit anonymous feedback (feature requests, bugs, friction) to help improve gitmem.

### Fixed
- **`is_active` filter for free tier**: `list()` now treats missing `is_active` as `true` instead of filtering out all learnings without the field.
- **`learning_type` in recall results**: Recall now returns `learning_type` in search results so agents can distinguish scars from wins and patterns.
- **Explicit `is_active: true` on learning creation**: New learnings are created with `is_active: true` to prevent filter mismatches.

## [1.3.1] - 2026-02-22

### Fixed
- **Archived learnings excluded from free tier search/log**: `keywordSearch` and `log` on the free tier (local JSON storage) now filter out `is_active === false` learnings, matching pro tier behavior.

### Changed
- **Removed uninstall line from init success footer**: Cleaner post-install output.

## [1.3.0] - 2026-02-22

### Added
- **Expanded starter scars** (3 → 7): New scars covering testing, config drift, dependency management, and root-cause debugging.
- **Real UUIDs on starter scars**: Replaced placeholder `00000000-*` IDs with real v4 UUIDs — fixes 8-char prefix matching in `confirm_scars`.
- **First-recall welcome message**: When all recall results are starter scars, shows "This is your first recall — results will get more relevant as you add your own lessons."
- **Starter thread**: Fresh installs get a welcome thread nudging users to add their first project-specific scar.
- **Clean room Dockerfile for local builds**: `testing/clean-room/Dockerfile.local` for testing local tarballs.

### Fixed
- **Enforcement false positives**: `recall()` returning 0 scars no longer triggers "No recall() was run" warning. Tracks `recallCalled` boolean independently of result count.
- **Init wizard brand styling**: Unified color system and ripple branding in both init and uninstall wizards.

### Changed
- **Clean room Dockerfiles**: Updated npm to latest to suppress upgrade nag during testing.

## [1.2.1] - 2026-02-21

### Added
- **MCP Registry metadata**: Added `mcpName` field to package.json and `server.json` for official MCP Registry listing.

## [1.2.0] - 2026-02-20

### Added
- **Telemetry CLI**: `npx gitmem-mcp telemetry` command for viewing scar effectiveness metrics and recall statistics.
- **Confirm-scars prefix matching**: `confirm_scars` now accepts 8-character ID prefixes instead of requiring full UUIDs — faster agent workflows.
- **Session-close timing**: `session_close` now tracks and reports ceremony duration for performance visibility.

### Fixed
- **Test assertion alignment**: Updated smoke and E2E test assertions to match current CLI output format (branded `((●))` display, lowercase identifiers).
- **No-console-log allowlist**: CLI commands correctly excluded from console.log lint rule.

## [1.1.4] - 2026-02-20

### Changed
- **Recall default switched to c-review**: Production nudge header changed from "INSTITUTIONAL MEMORY ACTIVATED" to "N scars to review". Nudge-bench testing (54 runs × 3 models) showed 89% scar reference rate vs 44% — a 2x improvement across Opus, Sonnet, and Haiku.

### Fixed
- **Thread display cleanup**: Removed internal thread IDs from `list_threads` output. Threads now show `# | Thread | Active` — IDs were implementation detail with no user value.

## [1.1.3] - 2026-02-19

### Added
- **Multi-client init wizard**: `npx gitmem-mcp init` now supports VS Code, Windsurf, and generic MCP clients in addition to Claude Code and Cursor.
- **Server-side enforcement layer**: Universal compliance enforcement that works across all MCP clients — recall before consequential actions, scar confirmation gates.
- **Scar framing guidance**: `create_learning` tool now guides agents to frame scars as "what we now know" (factual discovery) rather than "what I did wrong" (self-criticism).
- **Auto-detect agent and session**: Scar usage tracking automatically detects the current agent identity and session context.
- **Closing payload schema**: Session close payload schema now ships with `init` and `session_start` for client reference.
- **npm discoverability keywords**: Added `mcp-server`, `claude-code`, `ai-memory`, `ai-agent` keywords for npm search.
- **Documentation site**:
  - Restored Fumadocs source for gitmem.ai/docs with emerald theme.
  - Redesigned docs landing page with improved messaging and branding.
  - Added FAQ page with 11 questions.
  - Added MCP one-liner explainer for new users.
  - Added 3 docs examples (scar stories): credential leak, phantom deploy, and first scar.
  - Inline mailing list signup form in docs pages.
  - Rich installation page with multi-client instructions.

### Fixed
- **Thread display output**: `list_threads` and `cleanup_threads` replaced ASCII box-drawing tables with markdown tables. Thread text truncation increased from 40-48 to 60 characters. Output now renders cleanly in all MCP clients instead of clipping on narrow terminals.
- **Version reporting**: Server now reads version from `package.json` instead of hardcoded `1.0.3`.
- **Log header clarity**: `gitmem log` header now says "most recent learnings" instead of ambiguous label.
- **Analyze output**: Relabeled misleading "Open Threads" to "Threads Referenced" in analyze output.
- **Stale thread cleanup**: Drop stale local-only threads on `session_start` when Supabase is authoritative source.
- **Package name in docs**: Corrected to `npx gitmem-mcp init` (was `npx gitmem init`).
- **Docs fixes**: Removed duplicate h1 headers, fixed sidebar nav duplicate entry, corrected GitHub URLs after org migration.

## [1.1.2] - 2026-02-17

### Changed
- **Repository migration**: Moved from `nTEG-dev/gitmem` to `gitmem-dev/gitmem`. All references updated.

### Added
- **OpenClaw distribution**: SKILL.md and listing materials for OpenClaw skill directory.

## [1.1.1] - 2026-02-17

### Removed
- **Dead dependency `@huggingface/transformers`**: Massive package (ONNX runtime + model files) was declared as a runtime dependency but never imported anywhere. Embedding service uses raw `fetch()` to external APIs. Shipped unused since initial release, bloating every `npx gitmem-mcp` install.

### Added
- **CI dependency audit**: `depcheck` now runs in CI pipeline. Unused runtime dependencies will fail the build. This gap allowed the dead dependency to ship through 15+ versions undetected.

## [1.1.0] - 2026-02-17

### Added
- **Cursor IDE support**: `npx gitmem-mcp init` auto-detects Cursor projects (`.cursor/` directory) and generates Cursor-specific config: `.cursor/mcp.json`, `.cursorrules`, `.cursor/hooks.json` with camelCase event names. Also supports `--client cursor` flag for explicit selection.
- **Cursor uninstall**: `npx gitmem-mcp uninstall` cleanly removes gitmem from Cursor config while preserving user hooks, other MCP servers, and existing `.cursorrules` content.
- **Cursor clean room testing**: Docker container (`Dockerfile.cursor`) with Cursor CLI v2026.02.13 + gitmem for end-to-end validation. Includes comprehensive test plan (16 tests across 3 phases).
- **34 new E2E tests**: Cross-tool Cursor integration tests covering init/uninstall for both clients, idempotency, content isolation, and edge cases.
- **454 new unit tests**: Confirm-scars rejection rate tests, recall threshold tests.

### Fixed
- **Confirm-scars rejection rate**: Reduced false rejections by improving scar matching tolerance.
- **Recall relevance threshold**: Added minimum relevance floor to reduce noise in recall results.
- **Recall nudge**: Improved guidance when recall returns low-relevance results.

### Validated
- Independent Cursor AI agent scored gitmem **88% (18.5/21)** across 7 test scenarios run 3 times each. Verdict: "GitMem is a must-have." ([OD-695](https://linear.app/nteg-labs/issue/OD-695), [OD-696](https://linear.app/nteg-labs/issue/OD-696), [OD-697](https://linear.app/nteg-labs/issue/OD-697), [OD-698](https://linear.app/nteg-labs/issue/OD-698) filed from findings.)

## [1.0.15] - 2026-02-16

### Fixed
- **Thread dedup without API key**: Dedup silently fell back to exact text match when no embedding API key (OpenAI/OpenRouter/Ollama) was set — which is the default for free tier users. Near-duplicate threads with the same topic but different wording slipped through. Added zero-dependency token overlap coefficient as a middle tier (threshold 0.6, lowered to 0.4 when threads share an issue prefix like `OD-692:`). Also upgraded `deduplicateThreadList` with the same logic. +18 unit tests.

## [1.0.12] - 2026-02-16

### Fixed
- **Table prefix for pro tier**: `getTableName()` was resolving to `gitmem_*` tables for pro tier, but those tables don't exist yet. All tiers now default to `orchestra_` prefix until schema migration is complete.

### Changed
- **Dynamic table names**: Replaced all hardcoded `orchestra_*` table name strings across 22 source files with `getTableName()` calls, making table prefixes configurable via `GITMEM_TABLE_PREFIX` env var.
- **Release status script**: Added `npm run release-status` to check unpublished commits vs npm.

## [1.0.11] - 2026-02-16

### Changed
- **CI pipeline cleanup**: `build` script is now just `tsc` (was `tsc && npm run test:unit`). Tests ran 8x per CI run due to `build`, `test`, and `prepublishOnly` all triggering the same 764-test suite. Now each step does one thing: typecheck, compile, test, smoke, publish.

## [1.0.10] - 2026-02-16

### Fixed
- **CI smoke test**: `session_close` test looked for `active-sessions.json` at `process.cwd()` instead of `GITMEM_DIR`, failing in CI where they differ.
- **CI peer dependencies**: Added `--legacy-peer-deps` to `npm ci` for `zod@4` conflict with `claude-agent-sdk`.
- **CI unit test**: `quick-retrieve.test.ts` now sets `GITMEM_DIR` so disk cache tests resolve correctly in CI.

## [1.0.9] - 2026-02-16

### Fixed
- **Closing payload field name mismatch**: `CLAUDE.md.template` documented wrong field names (`institutional_memory` instead of `institutional_memory_items`, bogus `started_at`/`completed_at` in task_completion) causing agents to write payloads that `session_close` couldn't parse. Fixed template and added `institutional_memory` as normalizer alias.
- **Missing Q8/Q9 in closing template**: Added `collaborative_dynamic` and `rapport_notes` fields to payload example.

## [1.0.6] - 2026-02-16

### Fixed
- **Session close crash on malformed scars_to_record**: Agents writing `{title, description, severity}` (create_learning shape) instead of `{scar_identifier, reference_type, reference_context}` (ScarUsageEntry shape) in closing payload caused `Cannot read properties of undefined (reading 'length')` crash in `formatCloseDisplay`. Now auto-coerces salvageable entries and drops invalid ones with warnings.
- **Defensive property access in formatCloseDisplay**: Guard against undefined `scar_identifier`, `reference_type`, and `reference_context` as belt-and-suspenders protection.

## [1.0.3] - 2026-02-15

### Changed
- **Tool alias consolidation**: Reduced advertised tools from 55 to 20 (free tier). Aliases still work when called directly. Set `GITMEM_FULL_ALIASES=1` to restore all.
- **Starter scars reduced**: Ship with 3 high-quality starter scars instead of 12. Starter scars deprioritized with 0.7x score multiplier so earned scars outrank them.
- **Recall similarity threshold**: Weak matches below threshold (0.4 BM25, 0.35 embeddings) are suppressed. Empty results show helpful guidance instead of noise.
- **Adaptive session closing**: Auto-detects ceremony level (micro/standard/full) based on session activity. Removed hard rejection gate that blocked standard closes on short sessions.
- **Scar relevance feedback**: Optional `relevance` field (high/low/noise) on `confirm_scars` for recall quality improvement. Defaults derived from decision type.
- **Pro tier messaging**: Rewritten from agent's perspective with concrete value propositions.

### Added
- **Agent briefing**: Generates `.gitmem/agent-briefing.md` at session close with memory state summary for MEMORY.md bridge.
- **PMEM/GitMem boundary docs**: README section documenting how GitMem complements MEMORY.md/cursorrules.

## [1.0.2] - 2026-02-15

### Fixed
- **Free tier crash**: `markSessionSuperseded` called Supabase without `hasSupabase()` guard
- **Session close UX**: Write health block only shown when failures exist (was always visible)
- **E2E test suite**: Updated for display protocol changes (session_id extraction, display format assertions, recall display text, CLAUDE.md template wording)

## [1.0.0] - 2026-02-10

### Added
- **Hooks plugin bundled**: `gitmem install-hooks` / `uninstall-hooks` CLI commands
- **CLI `check` command wired**: `gitmem check` now reachable from CLI (was defined but unreachable)
- **Fresh-install E2E tests**: 16 integration tests covering CLI commands, hooks, and MCP server lifecycle
- **README rewrite**: External-developer-facing docs with no internal jargon
- **CONTRIBUTING.md**: Dev setup, testing tiers, and PR guidelines
- **First public npm release**

### Changed
- Package name standardized to `gitmem-mcp` for npm
- `gitmem configure` output uses `gitmem-mcp` (matching npm package name)
- Removed internal project defaults from CLI commands

## [0.2.0] - 2026-02-08

### Added
- **Full monorepo sync**: Standalone repo is now source of truth
- **Zod schemas**: 14 schema files for all tool parameter validation (`src/schemas/`)
- **Diagnostics suite**: Health checks, channel instrumentation, anonymization (`src/diagnostics/`)
- **Single source of truth constants**: Closing questions defined once (`src/constants/closing-questions.ts`)
- **Multi-agent tools**: `prepare_context` and `absorb_observations`
- **Tool definitions module**: Centralized tool registration (`src/tools/definitions.ts`)
- **Commands module**: `gitmem check` CLI health diagnostics (`src/commands/check.ts`)
- **Full test suite**: 354+ unit tests across 20 test files, plus integration, e2e, and performance benchmarks
- **Vitest configs**: Separate configs for unit, integration, e2e, and performance tests
- **Compliance validator warnings**: Q3/Q5 substantive answers warn if no learnings created

### Fixed
- **Critical**: GitMem now loads ALL learning types (scars, patterns, wins, anti-patterns) instead of just scars
- Closing reflection schema now includes Q7 (`institutional_memory_items`) field

### Changed
- `build` script now runs unit tests after compilation (`tsc && npm run test:unit`)
- Version bumped to 0.2.0 to reflect full feature parity with monorepo

## [0.1.0] - 2026-02-03

### Added
- Initial MCP server implementation
- Predict tool (scar search with temporal decay)
- Session lifecycle (session_start, session_close)
- Learning capture (scars, wins, patterns)
- Decision logging
- Scar usage tracking
- Local vector search with OpenRouter embeddings
- Cache management (status, flush, health)
- Agent identity detection

[Unreleased]: https://github.com/gitmem-dev/gitmem/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/gitmem-dev/gitmem/compare/v0.2.0...v1.0.0
[0.2.0]: https://github.com/gitmem-dev/gitmem/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/gitmem-dev/gitmem/releases/tag/v0.1.0
