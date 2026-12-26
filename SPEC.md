# Hyperfactory: behaviour every module follows

One git repository, one fixed workflow. YAGNI: build only what is here. No runtime dependency beyond React for the page. Node 26 runs the `.ts` files directly, so use erasable TypeScript only and `.ts` in import paths.

## Transition table (src/core/machine.ts, export `transition: Transition`)

| From | Event | Condition | Result |
|---|---|---|---|
| QUEUED | start | | BUILDING; attempt+1, triesUsed+1; set baseSha, branch, worktreePath; clear checkedSha, reviewedSha, approvedSha |
| BUILDING | worker_exit | exitCode 0, headSha set, changedFiles not empty, none protected, and on a rebuild (feedback set) headSha differs from the run's headSha | CHECKING; set headSha; clear feedback |
| BUILDING | worker_exit | otherwise | rebuild (below); feedback says what was wrong; save headSha when set |
| CHECKING | checks_done | sha = headSha, one result per configured check in the same order and names, all exit 0 | REVIEWING; checkedSha = sha |
| CHECKING | checks_done | sha = headSha, results match config, any exit code not 0 | rebuild, feedback = names and logs of the failing checks |
| CHECKING | checks_done | sha differs, or results do not match config | NEEDS_ATTENTION |
| REVIEWING | review_done | sha = headSha, review not null, no blocking finding | AWAITING_APPROVAL; reviewedSha = sha |
| REVIEWING | review_done | sha = headSha, blocking findings | rebuild, feedback = the blocking findings |
| REVIEWING | review_done | review null, or sha differs | NEEDS_ATTENTION |
| AWAITING_APPROVAL | approve | human; sha = headSha = checkedSha = reviewedSha | PUBLISHING; approvedSha = sha |
| AWAITING_APPROVAL | reject | human; comment not blank | rebuild, feedback = comment |
| PUBLISHING | published | sha = approvedSha | DONE |
| BUILDING, CHECKING, REVIEWING, PUBLISHING | failed | attempt matches | NEEDS_ATTENTION; reason = event reason |
| NEEDS_ATTENTION | retry | human; approvedSha set and equal to headSha | PUBLISHING |
| NEEDS_ATTENTION | retry | human; otherwise | QUEUED; triesUsed = 0; feedback kept |
| any state but DONE, CANCELLED | cancel | human | CANCELLED |

**Rebuild:** if triesUsed < maxAttempts: BUILDING, attempt+1, triesUsed+1, and clear checkedSha, reviewedSha, approvedSha. Otherwise NEEDS_ATTENTION, keeping feedback, with a reason that names the limit.

- Everything else is refused (`ok: false`, a short plain reason) and changes nothing.
- An event whose `attempt` differs from the run's is refused.
- `start` on a run that already has a worktree (after retry) keeps the original baseSha, branch and worktreePath.
- Entering any state but NEEDS_ATTENTION clears `reason`. An accepted event sets `updatedAt = now`.
- `transition` never throws on well-typed input and never mutates it.

## Guards (src/core/guards.ts)

- `touchedProtected(changedFiles: string[], protectedPaths: string[]): string[]`: an entry covers that exact path and everything below it, with or without a trailing "/" ("src/auth" covers "src/auth" and "src/auth/x.ts", not "src/author.ts"). A changed file that sits where a parent folder of a protected path should be (".github" for ".github/workflows") counts too. Compare case-insensitively and after Unicode NFC normalisation (macOS file system).
- `parseReview(output: string): Review | null`: the whole trimmed output must be one JSON object, optionally inside a single ```json fence. Exactly the keys of `Review`; each finding exactly the keys of `Finding`, with valid values. Anything else gives null.
- `parseConfig(value: unknown): { ok: true; config: FactoryConfig } | { ok: false; error: string }`: all fields required, no unknown keys, repoPath absolute, at least one check, each command non-empty strings, unique check names, integers >= 1 for the limits, stageTimeoutMs from 1000 to 86400000 (a day). A protected path that could never match is an error: one that starts with "/" or "./", or has an empty, "." or ".." part (one trailing "/" is fine).

## Engine (src/engine)

- `worktreePath` is the run's folder, `<dataDir>/worktrees/<runId>`. The copies agents and checks work in are made inside it, each with a new random name that is never used again (the name is also git's name for that worktree). The build's copy is on branch `factory/<runId>`, made from the base branch's commit the first time. If its HEAD is no longer on that branch when the worker ends, the stage fails.
- **The project's git settings are not read** (the project may come from an archive): see "The factory's own repository" below.
- Git is always called with an argument list and a fixed identity `Factory <factory@localhost>`. The user's own checkout, branch, index and config are never changed.
- **The worktree is untrusted.** A worker or a check may have rewritten anything in it, its `.git` file included. So every git command on a worktree names both `--git-dir=<common git dir>/worktrees/<the copy's name>` (our repository's) and `--work-tree=<worktree>`, and never lets git discover a repository from inside the worktree. If the worktree path is not a real folder (a symlink, say), the stage fails and nothing behind it is touched.
- **Fresh copy:** the build, every single check and the review each get a new copy at a new path, deleted afterwards. Copies for checks and review are detached at exactly `headSha`. So no leftover, ignored file, nested repository or index flag can influence a later step, one check cannot change what another looks at, and a process that outlives its check can only write to a folder nobody uses any more. A check that needs installed packages waits for the "prepare" step (not built yet). Deleting never follows a symlink out of the copy and clears every file flag; a copy that cannot be deleted is noted on stderr, does not fail the stage, and is tried again when the run ends. At startup, copies that our repository still lists but that are gone are unregistered. `git worktree` commands on one repository run one at a time, because git fails on an entry that another command is still writing.
- Build: worker runs; the engine (not the worker) then does `git add -A` and commits if anything changed. headSha = HEAD. changedFiles = names between baseSha and headSha, with renames listed as delete plus add. Read names NUL-separated. In a build copy the folders of submodules are read-only (never through a link), and before `git add` a `.git` in one of them fails the stage: to see whether a submodule changed, git runs `git status` inside it, with the settings found there. If the build added a nested git repository (a new or changed index entry with mode 160000), nothing is committed and the stage fails with a reason naming the path: its files would not be in the commit.
- Every git command ends when its stage is aborted, and in any case after 120 s.
- Diffs (reviewer, page) are made with `--text`, so neither `.gitattributes` nor a NUL byte can hide a change. A diff over 1,000,000 characters is never cut silently: the review stage fails with a reason that says the change is too large to review; `Engine.diff` returns the first 1,000,000 characters and a last line saying it was cut.
- Checks run in order, without a shell, each in its own fresh copy; all run even if one fails. A check that cannot start gives exitCode null and the error in `log`. `sha` in checks_done is the commit the copies were made from.
- **Checks run inside the macOS sandbox** (`src/engine/sandbox.ts`, `/usr/bin/sandbox-exec`): no network at all, localhost and unix sockets included, so code under test cannot reach this server; writing only inside that check's own copy and a private temporary folder (under `<dataDir>/tmp/<runId>/`, a new one per check, passed as TMPDIR, removed afterwards); the worktree folder itself cannot be moved or replaced; no access to the Keychain service. Reading files is allowed, except where sign-ins and keys are kept in the home folder: `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.netrc`, `.git-credentials`, `.npmrc`, `.config/gh`, `.config/gcloud`, `.config/git/credentials`, `.claude`, `.claude.json`, `.codex`, `.pi`, `.local/share/opencode`, `Library/Keychains`. `npm test` must still work. `git`, `node` and `sh` must work inside it. Checks get a short environment only: PATH, HOME, USER, LOGNAME, SHELL, LANG, LC_ALL, TERM (when set) and TMPDIR, so no key in the factory's environment reaches them. One more is added: `FACTORY_STAGE`, a random marker by which leftover processes of the stage are found and stopped.
- **No secret in a process a check can look at.** On macOS any program can read the environment of the user's other programs, and the sandbox cannot forbid it (tried with every rule we found). Therefore: (1) `src/main.ts` first replaces itself (`process.execve`) with the same program under a short environment: the names above plus HOME-like settings the agent tools need (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`), `PORT` and `FACTORY_*`; (2) whatever runs commands from the repository or the model (every check, and codex) never overlaps, in any run, with an agent process that was given an API key. Codex with a key runs alone. Whichever comes second waits, in order of arrival; waiting counts towards no time limit; a cancel still acts at once.
- `src/engine/sandbox.ts` exports `sandboxed(command: string[], options: { writable: string[]; readable?: string[]; replaceable?: string[]; closed?: string[]; network?: 'internet'; loopbackPort?: number }): string[]`, the command to run instead. Without `network` there is none at all; `internet` still refuses this computer's own addresses, except the one `loopbackPort`. for an agent the home folder and the `closed` folders cannot be read, except `readable`; `replaceable` are single files that may be rewritten. All but `writable` are for agents, never for checks. On anything but macOS it throws, and `src/main.ts` refuses to start: checks never run unprotected.
- Review: worker.review gets the diff; a non-zero exit code fails the stage, with the end of the output as the reason; output counts as invalid when it is over 1,000,000 characters (the worker is stopped).
- Publish: confirm branch `factory/<runId>` in our repository points at approvedSha, bring the commit into the project (below) and create that branch there, then send `published` with ref `refs/heads/factory/<runId>`. A branch of that name that is already there is accepted only when it is exactly approvedSha. Otherwise send `failed`. Nothing is pushed anywhere.
- Each stage has `stageTimeoutMs`. On timeout or cancel: SIGTERM to the whole process group, SIGKILL after 2 s. Timeout sends `failed`.
- Queue: oldest first, at most `maxActiveRuns` runs in ACTIVE_STATES, also under simultaneous starts. The limit decides when a QUEUED run may start. A human's approve, reject or retry-to-publish acts at once and may go over it.
- `repoPath` must be the top folder of its repository; a subfolder is refused at startup, because git names files from the top and protected paths would silently miss.
- One factory per data folder: `openStore` holds an exclusive lock on the database until it is closed or the process ends. A second one waits up to 10 s, in case the first is still stopping, then fails to start with a plain message.
- If saving an event fails (disk full, say), the engine tries once to save `failed` instead. If that fails too, it says so on stderr and the next start marks the run.
- Folders with sign-ins that were moved by `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_CONFIG_HOME` or `XDG_DATA_HOME` are as unreadable to checks as the usual ones.
- If only the fetch fails, the run's first stage fails with the reason. If the project or its base branch cannot be read, runs stay QUEUED: the engine tries again 30 s later and whenever a run is created, and `Engine.waiting()` says why in one sentence, null once it works; listeners hear of the change. `src/main.ts` therefore checks at startup that repoPath is a git repository and baseBranch exists, and exits with a plain error if not.
- Cancelled runs: remove the worktree, keep the branch. DONE: the same.
- Any unexpected error in a stage becomes `failed`; the process never crashes from one run.
- `src/engine/demo-worker.ts` (`demoWorker(): Worker`): deterministic, no AI. Build writes `factory-demo/<runId>.md` holding title, description, attempt and feedback. Review returns valid JSON with no findings.
- The agent for a build or review comes from `worker.pin()`, see "Connections". `src/engine/gate.ts` keeps checks and agents that hold an API key apart, in order of arrival. The work item and the diff are marked in the prompt as data. Never skip permissions outside our sandbox.
- `src/engine/process.ts`: the one place that starts child processes. If the factory itself dies, even by SIGKILL, every process group it started is killed within 2 s: one helper process (`src/engine/watchdog.ts`) holds a pipe to the factory, is told each group as it starts and ends, and kills what is left when the pipe closes.

### The factory's own repository

Git runs outside the sandbox, so a project setting that names a program, an address or a file would act with all the user's rights. No list of such settings stays complete, so the project's settings are not read while the factory works.

- One bare repository per project, `<dataDir>/git/<hash of the project's path>.git`, made with no template. Only we write its settings, anew at each start; the project's `info/attributes` and `info/exclude` are copied in (plain files up to 1 MB, otherwise the start fails). All copies, run branches, diffs and commits are here. The project gets no worktree, and no branch before approval.
- **Nothing of the project is borrowed, it is fetched**, so git names every object by what it holds: a rigged object file or commit-graph cannot show one content and publish another. Before a new run, ours fetches the project's branches, tags and remotes from its path (not our `refs/heads/factory/*`), with `fsck`; only old faults that leave names and content certain (odd modes, dates, names, a missing author, anything about `.gitmodules`) pass. The run's base is the base branch as it then is in ours. This is the only git command that may use an address, and only `file`. Neither a `url.*.insteadOf` for the path nor the commit-graph reaches it. One fetch at a time, at most 30 minutes; cancel ends it. A run that has a commit but no branch in ours (from before) gets that branch too, at start.
- In the project only: `rev-parse`, `upload-pack` (which runs no program that the project's settings name), and at publishing `update-ref`. New objects go in without its settings: `pack-objects --thin` from ours into `index-pack --fix-thin --strict`, run with our git folder and the project's objects folder. Nothing is published if a folder or file that this writes is a link, or if the project's `reference-transaction` hook (set by name, newer git) would run or its settings cannot be read whole.
- **Branch names** that differ only in case are two branches in ours too: `init` uses `--ref-format=reftable`. With a git older than 2.45 the factory starts only if the data folder's disk tells case apart. git 2.40 or newer is needed at all. A repository of ours keeps the format it was made with; if this git or disk cannot use it, the start is refused.
- Refused at start, because the copies would store in clear what the project encrypts: a `core.attributesFile` of the project's own settings, and a `filter.<name>.clean` or `.process` there that differs from the user's filter of that name.
- `checkProject(project, dataDir)` (src/engine/git.ts) throws all that a start refuses about the project and git, in the same sentences, and writes nothing; for choosing a project. A failure of git itself reads "git could not read this folder: ...".
- The project's `.git` is a folder, or a file as git makes it for a linked worktree that points back to this folder or for a submodule under its parent's `.git/modules`. Anything else is refused at start: `--separate-git-dir`, `.git` as a link, a submodule in a linked worktree. So is a project branch called `factory`.
- **Filters.** A build that changes a file which the project's attributes send through a filter that our git does not have (a project-only git-crypt, say) fails; nothing of it is committed.
- All our git, and every git a tool starts: `GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL=none` (no address can be used), no pager, editor, prompt, hooks or fsmonitor. Every kept output of a process has a limit (50 million characters).
- Our git and the tools' wait up to 60 s for a lock on the refs (`reftable.lockTimeout`). At start, lock files that a killed git left in our repository are removed: one factory holds the data folder.
- **AI tools** also get `diff.ignoreSubmodules=all`. A tool that runs outside our sandbox gets `GIT_DIR` and `GIT_WORK_TREE` of its copy, so a `.git` it rewrites counts for nothing. A tool inside it may read our repository for that project, so its git works; the rest of the data folder stays closed. That is every branch, tag and remote of the project, so their text can reach the AI provider.
- **A partial clone** that lacks any file of the history fails the run, which says how to fetch them, only for a project one trusts.
- **Large files** (git-lfs, set up in the user's own settings) are read from and kept in the project's `lfs` folder, unless that folder holds a link. None is downloaded, whatever `.lfsconfig` says.
- Limits: the user's own global and system settings are trusted, and an `includeIf "gitdir:..."` of theirs for the project does not match our folder. The project's settings (`core.autocrlf`, `core.attributesFile`, `filter`s) do not count in the copies. Large files are taken from the project's store unchecked, and a build's new ones land there before approval. `git lfs install --local` alone leaves pointers in the copies, and a build that changes such a file fails. A moved project counts as a new one: its earlier runs stay behind. Our copy of the project only grows. A stopped publish can leave `tmp_pack_*` files in the project's `objects/pack`. `git lfs install --local --skip-smudge` beside a global git-lfs is refused (another filter command). A program in a check that reads git's files without git (libgit2, JGit) may not know reftable. If the user rewrites history and prunes, a run that has no commit yet may lose its base.

## Server (src/server/server.ts, export `createServer({ engine, store, config, webDir, token, connections }): http.Server`; src/main.ts starts it)

**Only the desktop app may use it.** `createServer` also takes `token: string`. Every request, the page's files included, needs it: `Authorization: Bearer <token>`, or the cookie `factory_token`. Without it, or with a wrong one: 401 `{ "error": "Not signed in" }` and nothing else is revealed or done. Compared in constant time. `GET /?token=<token>` (right token only) answers 303 to `/` and sets the cookie (HttpOnly, SameSite=Strict, Path=/); that is for the temporary test page only, and goes away with it. Browsers send a cookie to every port of 127.0.0.1, so open that page in a private window. The Host and Origin checks below stay and come first.

`src/main.ts` makes a new random token (32 bytes, hex) at each start and never writes it to a file, a log or the event log. When it is listening it prints exactly one line to stdout: `{"factory":1,"url":"http://127.0.0.1:<port>","token":"<token>"}`. The desktop app starts the service as its child and reads that line. When `FACTORY_PARENT=1` is set, the service stops as soon as its stdin closes, so it never outlives the app. Everything else it prints goes to stderr. `PORT=0` picks a free port and is what the desktop app uses.

Listens on 127.0.0.1 only; port 4300 or `PORT`. `src/main.ts` reads the JSON file named by `FACTORY_CONFIG`, data dir from `FACTORY_DATA` (default `.data`).

| Route | Reply |
|---|---|
| GET /api/state | `{ config, runs, waiting }`; `waiting` is `string \| null`, see the engine |
| GET /api/runs/:id | `{ run, events }` |
| GET /api/runs/:id/diff | `{ diff }` |
| POST /api/runs `{title, description}` | 201 `{ run }`; title trimmed 1 to 200 characters, description at most 20000 |
| POST /api/runs/:id/actions, body is a `HumanAction` | 200 `{ run }`, or 409 `{ error }` when refused |
| GET /api/events | server-sent events; `data: {"runId": "..."}` on each change |
| GET anything else | static files from webDir, else index.html |

- Refuse with 403: a Host other than localhost, 127.0.0.1 or [::1]; an Origin that is not the server's own. POST needs `application/json` (415). Body limit 64 KB (413). Bad JSON, wrong fields or unknown fields: 400. Unknown run: 404. Errors are `{ "error": "..." }`.
- The actor is always set by the server: `{ kind: 'human', name: 'local-user' }`.
- Static files must not escape webDir.

## Connections (src/connections, decided in architecture entry 19)

How agents run is chosen on the Connections screen, not in the config file (`worker` is no longer a config key). One selection at a time, read again at the start of every stage.

| Tool | Program | Own sign-in | API key |
|---|---|---|---|
| `demo` | none, no AI | - | - |
| `claude` | `claude` | yes | no |
| `codex` | `codex` | yes | OpenAI |
| `opencode` | `opencode` | no | Anthropic, OpenAI, OpenRouter |
| `pi` | `pi` | no | Anthropic, OpenAI, OpenRouter |

- `Selection` is valid only as in this table. `provider` is set for `key` and null otherwise. `model` is optional text (at most 200 characters, letters, digits and `._:/@#-`, not starting with `-`); `opencode` and `pi` with a key require it.
- **Finding a tool:** first match in PATH, then `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `~/.opencode/bin`, then our own `<dataDir>/tools/<id>/node_modules/.bin`. `version` is the first line of `--version` (5 s limit). A tool that is slow or fails to answer is shown as found with version null: slow is not broken.
- **Installing** (codex, opencode, pi; never claude): only by an explicit request from the app, which first shows package, version and folder. `npm install --prefix <dataDir>/tools/<id>` with an exact pinned version that passed the dependency check (entry 18), and `--ignore-scripts` unless the adapter gives a written reason. Nothing global, no PATH change. One install per tool at a time; 5 minute limit; the last lines of a failure are shown.
- **Own sign-in:** we only start the maker's own command, unmodified, in a Terminal window (a small `.command` file opened with `/usr/bin/open`): `claude auth login`, `codex login`. OpenCode and Pi have no own sign-in here: they keep it together with settings, permissions or commands that they act on later, so an agent that may write it could get out of our sandbox. We never see, ask for, read, store or forward a password, code or plan token, and never open the tools' credential files.
- **Status:** `claude auth status --json`, `codex login status`; OpenCode and Pi report `not-needed`: they work with an API key only. Email addresses and organisation ids are dropped, never sent to the page or logged. Billing: `plan`, `key` or `unknown`, from what the tool itself reports.
- **Claude Code is run as the user set it up,** unmodified, and we show who pays: plan, paid key or cloud provider, from what `claude auth status` reports. Sign-ins that Claude Code keeps itself (plan, Console account, saved key, Anthropic profile) work unchanged. A way that is set by an environment variable (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `_VERTEX`, `_FOUNDRY`, `ANTHROPIC_PROFILE`, `ANTHROPIC_FEDERATION_RULE_ID`) or in the user's Claude settings file (the same variables, `apiKeyHelper`) is **not supported yet**: our short environment and `--restricted` would drop it. Then `signIn` is `unsupported`, `detail` names the way and the reason, and a run is refused with the same text. It is never shown as signed out, and never silently replaced by another sign-in that someone else pays for. The factory and the desktop app pass on only the **names** of such variables (`FACTORY_CLAUDE_ENV`, comma separated), never a value. Not caught: `ANTHROPIC_FEDERATION_RULE_ID` alone in the settings file, because Claude Code itself does not report it.
- **API keys** live only in the macOS login Keychain (service `factory-app`, account = provider). They are written through `security -i` on stdin and never appear in an argument list, the database, the event log, a log line, an error or any reply. The server can say only whether a key is saved. A key is 8 to 512 printable ASCII characters without spaces.
- **Running with a key:** the key goes to the child as one environment variable. The tool gets its own state folder `<dataDir>/state/<id>`, so a saved sign-in is not used by mistake. **Running with own sign-in:** every known provider key variable is removed from the child's environment, so a key in the user's shell is never billed silently.
- Any occurrence of the key in a tool's output is replaced by `[key removed]` before anyone sees it.
- **Limits on agents:** file tools only, no shell, no web tools; codex is the exception, because its shell is its only way to read files. macOS does not allow a sandbox inside a sandbox, so codex runs with its own switched off, only ever inside ours, and refuses to run without it. `codex`, `opencode` and `pi` run inside our sandbox: internet allowed, this computer's own addresses refused (so an agent cannot approve its run) except one free port that `opencode` needs for its own server, writes only in the worktree (build only), the tool's state folder and a private temporary folder, no Keychain service. Review never gets a writable worktree.
- **What an agent can reach:** it cannot read the user's home folder or the factory's data folder, except its own copy, its state folder, the folders of the programs it runs, and with own sign-in the tool's own sign-in file (only that file, not the settings beside it). The tool's home is our state folder for that stage, new each time, so nothing one stage writes there reaches a later stage or the user's own use of the tool. One exception: codex must be able to renew its own sign-in, so it can write that one file, and directly beside it the temporary files (`.auth-*`) and lock (`auth.lock`) it needs to replace it safely; nothing in any subfolder. A misled codex could replace or spoil the sign-in; it cannot make the user's tool run anything with it.
- **Known limits of codex,** shown next to it on the Connections screen: its shell has internet and can send away what it can read: the code, its own sign-in or key, files outside the home folder, and the environment of the user's other programs. A process it starts and hides may go on after the stage; the factory stops the ones it can find. It finds them by a marker or by their working folder, so a person's own shell opened inside a run's copy is stopped too when the stage ends; that copy is deleted then anyway.
- A reply cut off by the length limit is a failed build or review, not a finished one. When a review could not run (signed out, no key, provider error), the run says that reason, not "output not valid".
- **Installing safely:** into a temporary folder, moved into place only after `--version` works there. So an interrupted or incomplete install never counts as found.
- Project files that change an agent tool's settings are ignored where the tool allows it (`opencode`: project config off). `opencode` always needs a key and a model, so code never goes to a free hosted model by accident. The reviewer must not take instructions from files the builder wrote (`CLAUDE.md`, `AGENTS.md` and the like).
- The engine takes the selection once per stage with `worker.pin()`, waits if a check is running and the pinned run uses a key, then runs exactly what it pinned.
- **What was used** is recorded by `worker_exit` and `review_done` in `use` and shown on the run: tool, version, billing, provider, model, tokens and cost when the tool reports them, otherwise null. It is evidence only: no transition reads it.
- Nothing selected, tool missing, key missing or signed out: the build ends with exitCode null and a log that says what to do on the Connections screen.
- Each tool is one small adapter (`src/connections/tools/<id>.ts`). No adapter knows about runs, states or the store.

| Route | Reply |
|---|---|
| GET /api/connections | `Connections` |
| POST /api/connections/select, body `Selection` | 200 `Connections`; 400 when not valid |
| POST /api/connections/keys `{provider, key}` | 200 `Connections`; the reply never holds the key |
| POST /api/connections/keys/delete `{provider}` | 200 `Connections` |
| POST /api/connections/install `{tool}` | 202 `Connections`; 409 when already running or found |
| POST /api/connections/sign-in `{tool}` | 202 `Connections`; 409 when the tool is not found |

GET /api/events also sends `data: {"connections": true}` when an install ends or the selection changes.

## Paperclip (src/paperclip)

Paperclip runs unmodified as a second program on this computer. **It may only ask for a run.** Nothing it says or sends can approve, reject, retry, cancel or publish one, or choose the tool. Off until the user switches it on in the app; the choice is remembered.

**Program.** `<dataDir>/tools/paperclip/node_modules/.bin/paperclipai`; we do not install it yet, so without it the state is `missing`. Started with `onboard --yes --no-install-service --bind loopback --data-dir <dataDir>/paperclip`, a free port in `PORT`, and only these variables: PATH (our own node's folder and the system's folders `/usr/bin:/bin:/usr/sbin:/sbin`, not the user's PATH), LANG, `HOME=<dataDir>/paperclip/home`, `PAPERCLIP_HOME`, `DO_NOT_TRACK=1`, `PAPERCLIP_TELEMETRY_DISABLED=1`, `PAPERCLIP_NO_BROWSER=true`, `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=<our own address>`. So it never sees the user's sign-ins or keys. Its database gets a free port at every start, through `database.embeddedPostgresPort` in Paperclip's own config file; before the first start we write a small config with every folder inside ours. That file's format is Paperclip's: check it again at each upgrade. It is `on` when `/api/health` answers and the company and agent below are ready; 2 minutes at most, else `failed`. If it stops by itself: `failed`, never restarted in a loop. It never outlives the service, also when the service is killed: neither it nor its database. A failure to start never stops the service or a run. A first start that was cut off can leave a half-made database that never starts again: so when no company was ever saved and `<dataDir>/paperclip` already exists, that folder is first renamed to `<dataDir>/paperclip-unfinished-<time>`. Nothing is deleted. A `paperclip.json` that is there but cannot be read is not "never saved": that is `failed`, and nothing is moved.

**Company and agent.** One company "Hyperfactory" and in it one agent "Factory" of type `http`; their ids are kept in `<dataDir>/paperclip.json` and made again only when Paperclip no longer has them. At every start the agent gets our current address, `<our address>/paperclip/call`, and a new random secret in the header `x-factory-secret`. The secret is never logged, printed, or put in our files or an argument list.

**The call.** `POST /paperclip/call` is the only route that does not need the app's token; it needs the secret (compared in constant time, 401 without it), and the secret opens nothing else. Host and Origin rules stay. Body limit 1 MB. `HEAD` answers 405 (Paperclip's own connection test accepts that). While Paperclip is not on: 503. From the body only `agentId` (must be our agent, else 400), `runId` and `context.issueId` are used; title and description are read from Paperclip's API, never taken from the call. We answer 200 at once and work afterwards, one task at a time.

**From task to run.** The task must be assigned to our agent at that moment, else nothing happens. Then:
- No run for this task: make one, with `source`. The link is saved with the run, in one write.
- Its newest run is open (not in `TERMINAL_STATES`): no new run; only the hand-over.
- Its newest run has ended and the task is done or cancelled: only the hand-over, without a status. (Assigning a finished task again changes nothing: Paperclip calls the agent only when the task is reopened, by setting it to `todo` or by a comment, and that makes a new run.)
- Its newest run has ended: a new run, but only if Paperclip was already told of that end; otherwise tell it and hand the task over with that status, so that a late call of Paperclip's own starts nothing.
- Title cut to 200 characters, never leaving half a character (well-formed text). A description over 20000 characters, or an empty title: no run; the task goes to the person as `in_review` with a comment that says why.

**Hand-over.** First wait until Paperclip shows its own run `runId` as finished (10 s at most), then give the task to the person: `assigneeAgentId: null, assigneeUserId: 'local-board'`, with the status for the run's state. In this order, because handing over during the call blocks the task for later use, and a task left with the agent is called again without end. The assignee is changed only while it is our agent. When Paperclip comes on, every task that is with our agent and not done or cancelled goes through the steps above once, as if it had been called; its status is checked again when its turn comes. So a restart between an answer and a run, or between a run and its hand-over, loses nothing. A task in the backlog or blocked never gets a run this way and keeps its status. If its newest run's comment was not told yet, open or ended, it is handed over with that comment and no status, and that counts as told; an open run already told is handed over; with no run, or an ended one already told, it is left alone. The tasks are listed by id (retried once) before anything else is written; each then takes its own turn, so calls and updates come in between, and nothing is told about a listed task before its turn (which is over also when the task could not be read).

**Telling Paperclip.** The task gets its status with one short comment in the same request, whenever the comment for the run's state changes (so also from AWAITING_APPROVAL to NEEDS_ATTENTION). `in_progress`: QUEUED, BUILDING, CHECKING, REVIEWING, PUBLISHING. `in_review`: AWAITING_APPROVAL (the comment says: approve it in Hyperfactory) and NEEDS_ATTENTION (the comment says only that it needs attention in Hyperfactory; reasons can hold paths and tool output, so they are never sent). `done`: DONE. `cancelled`: CANCELLED. What was last told for each run is kept in `<dataDir>/paperclip.json`, so nothing is told twice (a stop can fall between Paperclip's write and ours, so when our newest comment on the task already says it, no second one is written) and changes made while Paperclip was off are told when it is on again. A status the person sets in Paperclip changes nothing in the run, and is not fought over: we write only when our own state changes. A deleted task is ignored. A failed write is tried again at the next change and at the next start; it never touches the run. Comments hold no code, logs, keys or local paths.

| Route (needs the app's token) | Reply |
|---|---|
| GET /api/paperclip | `PaperclipStatus` |
| POST /api/paperclip/on `{}` | 202 `PaperclipStatus`; 409 when missing, starting or on |
| POST /api/paperclip/off `{}` | 202 `PaperclipStatus`; 409 when off or missing |

GET /api/events also sends `data: {"paperclip": true}` when the status changes.

**Known limit:** in its no-login mode any program of this user can use Paperclip, so it could also ask for a run. Agents and checks cannot: our sandbox refuses them this computer's addresses. Newer Paperclip versions can require a credential (`PAPERCLIP_LOCAL_OPERATOR_CREDENTIAL`); use it when we move to one.

## Desktop app: projects and how it runs (desktop/, src/project.ts)

**Which project.** With `FACTORY_CONFIG` set, the window uses that config and `FACTORY_DATA`, and offers no projects. Otherwise it opens the last project (`project` in the app's `settings.json`, unknown keys kept) or, with none, a first screen with "Choose a project folder" (the system's folder dialog), then a short form (folder, base branch, at least one check, protected paths), then Runs. Settings shows the project, opens another (the known ones, each looked at first, or a new folder) and changes its checks. Moving the service (another project, or changed checks) while a run is building, checking, reviewing or publishing asks first. A project folder that is gone is said in plain words, with a way to choose another.

**`src/project.ts`** is run by the app with the same Node and environment as the service, no shell, 60 s. `FACTORY_APP_DATA` names the app's data. Each prints one JSON line, `{ok:false, why, top?}` for a refusal.
- `look <folder>`: `{ok:true, folder, branches, branch, checks, protectedPaths, saved, note?}`. `folder` is the top folder as the file system spells it (a bare repository and a linked worktree count). Refused: not a folder, not a git project, no commit, a subfolder (with `top`), git's own folder, no git (`/usr/bin/git` is not run unless `xcode-select -p` succeeds). `saved` is the config file of a setup that still works, which is opened as it is; else `checks` are the saved ones, or suggested: `npm test` for a `package.json` with a real `test` script, `cargo test` for `Cargo.toml`, `go test ./...` for `go.mod`, otherwise none.
- `save` takes `{folder, baseBranch, checks, protectedPaths}` on stdin, each check as typed: split on spaces, quotes keep spaces, never a shell. Checked with `parseConfig` and written (new file, then rename) to `<app data>/projects/<short name>-<hash of path>/config.json`; the service's data is `data/` beside it. A new setup gets `maxAttempts` 3, `maxActiveRuns` 2, `stageTimeoutMs` 30 minutes; a saved one keeps its own, and its check names.
- git runs as the engine runs it (`src/engine/git.ts`); a git that fails or takes too long is said as such.

**Places.** A program in `X.app/Contents/MacOS/` uses `Contents/Resources/service` and `Contents/Resources/node/bin/node`, whatever the environment says (there `FACTORY_CONFIG` without `FACTORY_DATA` is refused: nothing is written inside the app), and shows the files in `Contents/Resources/licenses` as its licences.

**PATH** of the service: the app's own with `/opt/homebrew/bin` and `/usr/local/bin` put before `/usr/bin` (a newer git from Homebrew is then the one used), then `~/.local/bin`, `~/.cargo/bin`, then the folder of the Node it uses. No login shell.

**Ending.** With a run building, checking, reviewing or publishing, the close button and Cmd+Q ask "Quit while a run is working?" first; logout, the Dock's Quit and SIGTERM end at once. A change of project or checks ends a service that is still starting before it starts the next. Closing the window and Cmd+Q close the service's stdin and wait for it (5 s, then it is killed); logout and the Dock's Quit do so before the app exits; a killed app closes stdin by dying. A second app on the same project starts no second service: the store's lock refuses it, and the window says the project is already open.

## Mac app (scripts/package)

`scripts/package/mac.sh` makes `Hyperfactory.app` for Apple chips in a `.dmg` from the committed state, and `scripts/package/check-mac.sh <dmg>` checks it. The app holds the window (`Contents/MacOS/hyperfactory`), the service (`Contents/Resources/service`: `package.json` and `src/`), its own Node and npm (`Contents/Resources/node`, version and SHA-256 fixed in the script) and the notices (`Contents/Resources/licenses`). Signed ad hoc only. **Nothing inside the app is ever written at run time**, so the window gives the service a data folder outside it. The computer needs git (Apple's command line tools).
