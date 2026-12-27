# Code map

Made by `npm run map` (scripts/ci/map.ts). Do not edit it by hand: change the file's first comment, or the script.

## Where to start

- Run states: `src/contract.ts`, `src/core/machine.ts`, `src/engine/engine.ts`, `web/src/common.tsx`, `desktop/src/model.rs`
- A check: `src/engine/check.ts`, `src/engine/prepare.ts`, `src/core/guards.ts` (config)
- The sandbox: `src/engine/sandbox.ts`, `src/engine/sandbox-linux.ts`, `src/engine/self-test.ts`
- A sign-in: `src/connections/connections.ts`, `src/connections/signin.ts`, `src/connections/tools/adapter.ts`
- A screen: `desktop/src/screens/mod.rs`, `desktop/src/app.rs`, `desktop/src/model.rs`
- A component: `desktop/ui/src/components/mod.rs`, `desktop/src/bin/gallery.rs`
- A theme: `desktop/ui/src/theme.rs`, `desktop/ui/themes`, `desktop/ui/src/tokens.rs`
- Paperclip: `src/paperclip/paperclip.ts`, `src/paperclip/tasks.ts`
- The installer: `scripts/package/linux.sh`, `scripts/package/mac.sh`, `.github/workflows/package.yml`
- CI: `.github/workflows/ci.yml`, `scripts/ci/affected.ts`, `scripts/ci/local.sh`

## One run, from request to published (desktop window)

`desktop/src/app.rs` → `desktop/client/src/service.rs` → `src/server/server.ts` → `src/engine/engine.ts` →
`src/store/store.ts` and `src/core/machine.ts` → `src/engine/git.ts` (copy) → `src/connections/worker.ts` (build) →
`src/engine/check.ts` → `src/connections/worker.ts` (review) → approval in `desktop/src/screens/run.rs` →
`src/server/server.ts` → `src/engine/engine.ts` → `src/engine/git.ts` (publish)

## Modules

- Window and design system: `desktop/ui`, `desktop/src`
- Service and approval rules: `src/core`, `src/store`, `src/server`, `src/engine/engine.ts`, `gate.ts` and `git.ts` beside it
- AI tools and sandboxes: `src/connections`, the rest of `src/engine`
- Connections to other programs: `src/paperclip`
- Builds and packages: `scripts`, `.github`, `desktop/wsl`

Window and service agree in two files that must match: `src/contract.ts` and `desktop/client/src/types.rs`.

## desktop/client/src
- `http.rs`: Just enough HTTP for our own service on this computer. Has: Client, Change, Events.
- `lib.rs`: Starts the local TypeScript service and talks to it. Has: Error. Uses: http.rs, service.rs, types.rs.
- `service.rs`: The service as our child process. Has: Options, bundle_resources, Service, project.
- `types.rs`: Mirrors the parts of app/src/contract.ts that the client's calls return or send. Has: RunState, Run, SourceKind, RunSource, ActorKind, +27.

## desktop/src
- `app.rs`: What the window knows and what its buttons do. Has: Screen, Link, Ask, Draft, PROVIDERS, +1. Uses: desktop/client/src/lib.rs, model.rs, open.rs, projects.rs, settings.rs, +1.
- `drive.rs`: Runs the window from a script, for proof without a display. Has: start. Uses: desktop/client/src/lib.rs, app.rs, model.rs, open.rs, desktop/ui/src/lib.rs.
- `main.rs`: Factory desktop: the window of the factory service. Uses: app.rs, drive.rs, model.rs, open.rs, projects.rs, +3.
- `model.rs`: What the screens say about what the service sent. Has: Failures, state_word, paperclip_word, paperclip_switches, paperclip_removable, +30. Uses: desktop/client/src/lib.rs, app.rs, desktop/ui/src/lib.rs.
- `open.rs`: Choosing a project folder, setting it up, and moving the service to it. Has: Form, Then. Uses: desktop/client/src/lib.rs, app.rs, projects.rs, settings.rs, desktop/ui/src/lib.rs.
- `projects.rs`: The projects the person has set up, as `src/project.ts` saved them. Has: Project, known, Reply, Refusal, refusal, +1.
- `settings.rs`: What the app itself remembers, in its data folder. Has: folder, theme, project, save_theme, save_project. Uses: desktop/ui/src/lib.rs.

## desktop/src/bin
- `gallery.rs`: Every component in every state, with a theme picker. Uses: desktop/ui/src/lib.rs.

## desktop/src/screens
- `connections.rs`: Which tool does the work, and how it signs in. Uses: desktop/client/src/lib.rs, desktop/src/app.rs, desktop/src/model.rs, desktop/ui/src/lib.rs.
- `dialogs.rs`: The questions asked before something is done. Uses: desktop/src/app.rs, desktop/src/model.rs, desktop/ui/src/lib.rs.
- `mod.rs`: The window: sidebar, the screen that is chosen, and the open question. Uses: desktop/src/app.rs, desktop/src/model.rs, connections.rs, dialogs.rs, project.rs, +4.
- `project.rs`: The first screen, the form for a project's setup, and the project's card under Settings. Uses: desktop/src/app.rs, desktop/src/open.rs, desktop/ui/src/lib.rs.
- `run.rs`: One run: where it stands, what was made, and what a person can do. Uses: desktop/client/src/lib.rs, desktop/src/app.rs, desktop/src/model.rs, desktop/ui/src/lib.rs.
- `runs.rs`: Every run, newest first. Uses: desktop/src/app.rs, desktop/src/model.rs, desktop/ui/src/lib.rs.
- `settings.rs`: The theme, and what this program is made of. Uses: desktop/src/app.rs, desktop/src/model.rs, desktop/ui/src/lib.rs.

## desktop/ui/src
- `assets.rs`: Icons, the brand mark and fonts, built into the program. Has: Assets. Uses: brand.rs.
- `brand.rs`: Who the product is. Has: NAME, SHORT_NAME, BUNDLE_ID, WEBSITE, LOGO, +3.
- `lib.rs`: The design system: brand, themes, sizes and components. Has: brand, shots, theme, tokens, init. Uses: assets.rs, brand.rs, desktop/ui/src/components/mod.rs, root.rs, shots.rs, +3.
- `root.rs`: The root of every window. Has: window_root. Uses: tokens.rs.
- `shots.rs`: Screenshots drawn by the app itself, so they work with the screen locked. Has: save_and_quit, take.
- `text.rs`: Text a person checks before deciding: every character is visible and no two are drawn as one. Has: right_to_left, visible, visible_line.
- `theme.rs`: Theme files, the theme in use and how one is chosen. Has: Appearance, Theme, contrast, shipped_files, Library, +3. Uses: brand.rs.
- `tokens.rs`: Sizes. Has: space, radius, control, layout, icon, +4.

## desktop/ui/src/components
- `button.rs`: Buttons: with words, an icon or both, in several kinds and sizes. Has: ButtonKind, ControlSize, Button. Uses: desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `code.rs`: Fixed-width text a person checks before deciding: logs and diffs. Has: CodeBlock, DiffView. Uses: desktop/ui/src/text.rs, desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `data.rs`: Showing data: badges, the card, the list row, and a name with its value. Has: Badge, Status, StatusBadge, Card, ListRow, +2. Uses: desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `feedback.rs`: Spinner, empty state, error note and dialog. Has: Spinner, EmptyState, ErrorNote, Dialog. Uses: desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `field.rs`: Form fields: labelled text input and text area, switch and tabs. Has: TextInput, TextArea, Switch, Tabs. Uses: desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `layout.rs`: Icon, logo, sidebar, page header and scroll area. Has: Icon, Logo, Sidebar, PageHeader, ScrollArea. Uses: desktop/ui/src/brand.rs, desktop/ui/src/theme.rs, desktop/ui/src/tokens.rs.
- `mod.rs`: Components: `gpui-base` gives behaviour, focus and keyboard use; these give the look. Uses: button.rs, code.rs, data.rs, feedback.rs, field.rs, +1.

## desktop/wsl/inside
- `provision.sh`: Sets up our Linux system on Windows: packages, its user and folders.
- `relay.js`: Joins this process's input and output to the service's socket file: one request, or the event stream.

## desktop/wsl/src
- `lib.rs`: Hyperfactory on Windows (beta): the unchanged Linux service in a private WSL 2 system of ours, without Windows drives … Has: project, BOUNDARY, DISK_FULL, Running, NO_VIRTUALIZATION, +3. Uses: desktop/client/src/lib.rs, desktop/wsl/inside/provision.sh, desktop/wsl/inside/relay.js, project.rs, run.rs, +1.
- `main.rs`: `hyperfactory-wsl`: what the Windows app will do, from a command line. Uses: desktop/client/src/lib.rs, lib.rs.
- `project.rs`: The person's project: a git bundle of it goes in, and one branch comes out, treated as hostile. Has: BUNDLE_LIMIT, plain_branch, bundle, take. Uses: run.rs.
- `run.rs`: Running a program with a time limit, and keeping only so much of what it says. Has: TOO_LONG, Input, Done, command, run, +1.
- `windows.rs`: What is Windows' own: its programs, the checked files, WSL itself and its "Virtual Machine Platform". Has: windows_folder, system32, wsl_program, powershell, Held, +16. Uses: run.rs.

## scripts
- `deps-check.ts`: Checks every locked npm package and Rust crate: from the official registry, at least 7 days old, no known high, …

## scripts/ci
- `affected.ts`: Which jobs does a change need? Has: Graph, Jobs, SANDBOX, everything, nothing, +2.
- `local.sh`: The Mac's CI. Uses: affected.test.ts, affected.ts, locked.pl.
- `locked.pl`: Runs a heavy job alone on this Mac, with a time limit that starts once the shared lock is held.
- `map.ts`: Writes CODE_MAP.md, the map of our own code. Has: firstComment, build, check.

## scripts/package
- `apparmor`: AppArmor profile for the sandbox of the installed Linux app. Uses: bwrap.
- `bwrap`: The path Hyperfactory's AppArmor profile is attached to.
- `check-linux-vm.sh`: Runs check-linux.sh in a new virtual machine, started from the system's own cloud image once that matches its published … Uses: check-linux.sh, demo-run.mjs, installed-app.mjs, probe.c, routes.sh, +1.
- `check-linux.sh`: Checks a package made by linux.sh. Uses: apparmor, bwrap, demo-run.mjs, installed-app.mjs, probe.c, +4.
- `check-mac.sh`: Checks an installer image made by mac.sh: scripts/package/check-mac.sh <dmg> [commit it must be built from]. Uses: desktop/ui/src/brand.rs, demo-run.mjs, src/main.ts, src/project.ts.
- `demo-run.mjs`: Starts the bundled service as the window does and takes one demo run to DONE over its API. Uses: src/main.ts.
- `installed-app.mjs`: Drives the service that the installed application started, for check-linux.sh: one action over its API.
- `linux.sh`: Makes hyperfactory_<version>_<arch>.deb from what is committed (HEAD). Uses: desktop/ui/src/brand.rs, apparmor, bwrap, notices.mjs, postinst, +1.
- `mac.sh`: Makes Hyperfactory.app for Apple chips in a .dmg, from what is committed (HEAD), and checks it. Uses: desktop/ui/src/brand.rs, scripts/ci/locked.pl, check-mac.sh, notices.mjs.
- `notices.mjs`: Writes every notice that has to go along with the app into one file.
- `postinst`: Ubuntu 23.10 and later keep unprivileged programs from the user namespaces the sandbox is made of. Uses: apparmor.
- `postrm`: Takes back what postinst added: our own profile, nothing of anyone else's.
- `probe.c`: For check-linux.sh: says whether it can make a user namespace and use rights in it.
- `routes.sh`: For check-linux.sh, as an ordinary user: ways to get a user namespace with rights through our script. Uses: bwrap.
- `stand-in-pi`: Stands in for Pi in check-linux.sh: looks around the sandbox it is started in, then builds or reviews.

## scripts/windows
- `acts.mjs`: Acts that would get out of our system, for scripts/windows/trial.mjs. Uses: src/engine/sandbox.ts, src/main.ts.
- `files.ps1`: Puts the program and the files beside it into one folder, as the installer will.
- `reach.sh`: What code that got out of our sandbox could reach, in our system, with Windows programs and drives off.
- `trial.mjs`: The whole of the Windows beta on a throwaway GitHub machine: set-up from nothing, a run, the escape acts, kills in the … Uses: acts.mjs, reach.sh, src/main.ts, test/attacks-linux.test.ts, test/main.test.ts, +1.

## src
- `contract.ts`: The contract between the parts: runs, states, events, config, and what the engine, store and worker offer. Has: RunState, TERMINAL_STATES, ACTIVE_STATES, Run, RunSource, +25.
- `main.ts`: Starts the service: clears the environment, reads the config, checks the project, then starts the parts. Uses: src/connections/claude-env.ts, src/connections/connections.ts, src/connections/signin.ts, src/core/guards.ts, src/engine/engine.ts, +7.
- `project.ts`: What the desktop app asks about a project folder, and how it saves the person's choice. Uses: src/connections/detect.ts, contract.ts, src/core/guards.ts, src/engine/git.ts, src/engine/prepare.ts, +1.

## src/connections
- `claude-env.ts`: The variables that choose how Claude Code signs in. Has: claudeEnvNames.
- `codex-renewal.ts`: Lets the user's own codex renew its sign-in before a stage, so that a stage only reads it. Has: TESTED, testedVersion, Renewal, renewCodex.
- `connections.ts`: What the Connections screen does: lists tools, saves keys, chooses, installs, signs in; gives the engine its worker. Has: ConnectionsError, ConnectionsOptions, ConnectionsService, createConnections. Uses: detect.ts, install.ts, keychain.ts, secret-store.ts, selection.ts, +9.
- `detect.ts`: Finds a tool's program and asks its version and sign-in state; also the environment a tool is started with. Has: Places, installFolder, executable, findProgram, findTool, +3. Uses: claude-env.ts, src/connections/tools/adapter.ts, src/connections/tools/claude.ts, src/engine/process.ts.
- `install.ts`: Installs a tool's pinned npm package into the data folder, and keeps it only if it starts. Has: install. Uses: detect.ts, src/connections/tools/adapter.ts, src/engine/process.ts.
- `keychain.ts`: API keys on macOS, in the login Keychain through `security`. Has: Keychain, oneAtATime, openKeychain. Uses: src/contract.ts, src/engine/process.ts.
- `prompts.ts`: What the build and review stages tell an AI tool; the work item and the diff are marked as data. Has: buildPrompt, reviewPrompt. Uses: src/contract.ts.
- `redact.ts`: Takes an API key out of a tool's output. Has: redact.
- `secret-store.ts`: API keys on Linux, in the system's own key store (GNOME Keyring, KWallet) through `secret-tool`. Has: KeyStoreError, openSecretStore. Uses: keychain.ts, src/contract.ts, src/engine/process.ts.
- `selection.ts`: The chosen tool, sign-in, provider and model: checks a choice, and reads and writes connections.json. Has: parseSelection, readSelection, writeSelection. Uses: src/contract.ts.
- `signin.ts`: Opens a tool's own sign-in in a terminal window, on macOS and Linux. Has: signIn, NoTerminal, DESKTOP, signInOnLinux. Uses: detect.ts, src/connections/tools/adapter.ts, src/engine/process.ts.
- `worker.ts`: Runs a build or review stage with the chosen AI tool, and takes the key out of what comes back. Has: WINDOWS_REFUSAL, programFolders, connectedWorker. Uses: detect.ts, keychain.ts, prompts.ts, redact.ts, selection.ts, +9.

## src/connections/tools
- `adapter.ts`: What the adapter of each AI tool has to give, and helpers to read a tool's JSON output. Has: StageOptions, Invocation, Output, Sign, Ask, +8. Uses: src/connections/codex-renewal.ts, src/contract.ts.
- `claude.ts`: The adapter for Claude Code: its sign-in state, command line and output. Has: unsupported, claude. Uses: adapter.ts.
- `codex.ts`: The adapter for Codex: its sign-in state, command line and output. Has: codex. Uses: src/connections/codex-renewal.ts, adapter.ts, src/engine/relay.ts, src/engine/sweep.ts.
- `opencode.ts`: The adapter for OpenCode: its command line, settings and output. Has: opencode. Uses: adapter.ts.
- `pi.ts`: The adapter for Pi: its command line and output. Has: pi. Uses: adapter.ts.

## src/core
- `guards.ts`: Pure checks of data from outside: protected paths, the reviewer's answer and the config. Has: touchedProtected, parseReview, parseConfig. Uses: src/contract.ts.
- `machine.ts`: The state machine of a run: which event moves it from which state to which. Has: transition. Uses: src/contract.ts, guards.ts.

## src/engine
- `check.ts`: The one way a check is run, by the engine and by the self-test. Has: runCheck. Uses: prepare.ts, sandbox.ts, sweep.ts.
- `demo-worker.ts`: A worker without AI, to try the flow: its build writes one file and its review finds nothing. Has: demoWorker. Uses: src/contract.ts.
- `descendants.ts`: Finds and stops the processes that a process started, and theirs. Has: Process, descendants, running, end.
- `engine.ts`: Drives runs: queue, build, checks, review and publishing, with every event recorded. Has: createEngine. Uses: src/contract.ts, src/core/guards.ts, src/core/machine.ts, check.ts, gate.ts, +3.
- `gate.ts`: What runs commands from the repository or the model never runs while an agent with an API key does. Has: Kind, createGate.
- `git.ts`: All git work: our own copy of the project, worktrees, commits, diffs and publishing a branch. Has: DIFF_LIMIT, LOCKED_ENV, git, revParse, projectMark, +19. Uses: process.ts.
- `inherited.ts`: Closes the files that whoever started the service left open (Linux). Has: closeInherited.
- `internet.ts`: The only way out of an agent's sandbox on Linux. Has: MAX_CONNECTIONS, refusal, ownAddresses, target, Way, +1.
- `prepare.ts`: What a check needs besides the commit under check. Has: findCheckFolders, checkFolder, inside, canStart, unseen, +1. Uses: src/connections/detect.ts, git.ts, process.ts, sandbox.ts.
- `process.ts`: Runs a program without a shell, in its own process group, with limits on output and a way to stop it. Has: LOG_LIMIT, SIGN_FD, ProcessResult, ProcessOptions, run. Uses: descendants.ts, watchdog.ts.
- `relay.ts`: Runs inside an agent's Linux sandbox: an HTTP proxy on the sandbox's own 127.0.0.1, then the tool, `node relay.ts … Has: PROXY_PORT, proxyEnv.
- `sandbox-linux.ts`: Linux sandbox for checks and agents: bubblewrap, with a system-call filter of our own. Has: BWRAP, filter, within, isFolder, neededByChecks, +12. Uses: process.ts.
- `sandbox.ts`: The sandbox for checks and agents. Has: rustupHome, checkSees, sandboxed, notStarted. Uses: relay.ts, sandbox-linux.ts.
- `self-test.ts`: Run at every start on Linux, before the service listens: one real check that tries what is forbidden and what must work. Has: selfTest. Uses: check.ts, git.ts, process.ts, sandbox-linux.ts.
- `sweep.ts`: Ends what a stage's processes left running outside their process group. Has: MARKER, newMarker, runStage. Uses: process.ts, sandbox-linux.ts.
- `watchdog.ts`: Kills what the factory started once the factory is gone. Uses: descendants.ts.

## src/paperclip
- `api.ts`: Paperclip's own HTTP API, on this computer, in its no-login mode. Has: ID, id, Reply, Api, api, +1.
- `config.ts`: Sets the database port in Paperclip's config file, or makes the file before the first start. Has: setDatabasePort.
- `paperclip.ts`: Paperclip as a second program on this computer. Has: PaperclipError, PaperclipService, createPaperclip, freePort. Uses: src/connections/redact.ts, src/contract.ts, src/engine/process.ts, src/engine/sandbox-linux.ts, api.ts, +3.
- `state.ts`: What is remembered between starts: <dataDir>/paperclip.json. Has: Saved, openState.
- `tasks.ts`: From task to run and back. Has: Link, createTasks. Uses: src/contract.ts, api.ts, state.ts.

## src/server
- `server.ts`: The local HTTP API and the built web page; the API takes a token, Paperclip's calls their own secret. Has: createServer. Uses: src/connections/connections.ts, src/contract.ts, src/paperclip/paperclip.ts.

## src/store
- `store.ts`: Runs and their append-only events, in one SQLite file. Has: openStore. Uses: src/contract.ts.

## web/src
- `App.tsx`: The frame of the web page: navigation, and the view that the address names. Has: App. Uses: src/contract.ts, RunPage.tsx, common.tsx, views.tsx.
- `RunPage.tsx`: One run on the web page: its actions, timeline and diff. Has: RunPage. Uses: src/contract.ts, common.tsx.
- `common.tsx`: What the web views share: state names, the badge, calls to the service and live updates. Has: STAGES, label, needsYou, runHref, short, +5. Uses: src/contract.ts.
- `main.tsx`: Starts the web page. Uses: App.tsx.
- `views.tsx`: The web page's overview, board, list of runs and new-run form. Has: Blueprint, Board, Runs, NewRun. Uses: src/contract.ts, common.tsx.

## Tests
- `desktop/client/tests/fake/src/main.ts`: A stand-in for the service.
- `desktop/client/tests/service.rs`: The client against a stand-in service: start, calls, errors and stop.
- `desktop/src/window_tests.rs`: The window at its smallest, drawn without a screen.
- `desktop/tests/screens.rs`: Screens use only components and tokens: no colour and no raw size.
- `desktop/ui/src/components/code/tests.rs`: How code and diffs are split into rows, copied and scrolled.
- `desktop/ui/src/theme/tests.rs`: Loading theme files and choosing a theme.
- `desktop/wsl/tests/bomb.rs`: What a small bundle that unpacks to much costs on the way out.
- `desktop/wsl/tests/hostile_names.rs`: On real Windows, a branch with `.git` under another spelling is refused.
- `scripts/ci/affected.test.ts`: Which CI jobs a change starts (affected.ts).
- `test/adapters.test.ts`: The tool adapters: valid selections, command lines and redaction.
- `test/agent-leftovers.test.ts`: Nothing of one stage is there for the next: no file in the tool's home, no process.
- `test/agent-runs.test.ts`: Whole stages and runs of an agent tool: its key stays out of sight, and a run that cannot go on says why.
- `test/agents.test.ts`: What an agent tool is given and what it can reach, with stand-in tools (tools.ts).
- `test/attacks-linux.test.ts`: Attacks on the Linux sandbox that sandbox-linux, sandbox and hostile-check do not try.
- `test/claude-sign-in.test.ts`: "Claude Code is run as the user set it up", with a stand-in `claude`.
- `test/claude-worker.test.ts`: Stages with a stand-in `claude`: arguments, prompt, exit codes and abort.
- `test/codex-real.test.ts`: What the real codex does with its sign-in, against a pretend server where every renewal token works once.
- `test/codex-renewal.test.ts`: Letting codex renew its sign-in before a stage (connections/codex-renewal.ts), with a stand-in for codex.
- `test/codex-sign-in.test.ts`: Codex with its own sign-in in its sandbox.
- `test/connections-server.test.ts`: The server's routes for connections.
- `test/connections.test.ts`: The Connections screen's side: finding, installing, signing in, keys.
- `test/desktop-linux.test.ts`: Linux: what the desktop's variables must reach, and what they must not.
- `test/engine-steps.test.ts`: The engine's steps: checks, review, diffs and a new copy for every step.
- `test/engine.test.ts`: Whole runs through the engine, and the queue.
- `test/factory.ts`: For tests that need a whole factory.
- `test/fixtures/factory.ts`: A factory in its own process, for the tests that kill it.
- `test/fixtures/fake-paperclip.ts`: A stand-in for Paperclip: the program, its database process and the few routes the factory uses.
- `test/fixtures/paperclip-host.ts`: A small service around the Paperclip connection, to be killed from outside.
- `test/fixtures/syscalls.c`: Asks the kernel directly for what the sandbox's filter refuses.
- `test/gate.test.ts`: The gate that keeps agents with a key and checks apart.
- `test/git-lies.test.ts`: What a rigged project can say about its own content, and what it can lead the factory to write to.
- `test/git-settings.test.ts`: The project may come from an archive, so all of its `.git` is untrusted: the factory works in a repository of its own …
- `test/git.test.ts`: Removing copies of the repository, also after a crash.
- `test/guards.test.ts`: Protected paths, the reviewer's answer and the config.
- `test/helpers.ts`: Helpers that the tests share.
- `test/hostile-check.test.ts`: What a check cannot reach or change.
- `test/hostile-worker.test.ts`: A worker that attacks its worktree.
- `test/internet-linux.test.ts`: An agent in its Linux sandbox: what it can see, and that the relay is its only way out.
- `test/internet.test.ts`: The way out of an agent's sandbox (internet.ts, relay.ts).
- `test/key-rule.test.ts`: Checks never run while an agent with a key does.
- `test/keyring.ts`: Linux: a D-Bus session and a GNOME Keyring of one test alone, in a home folder of its own and unlocked with an invented …
- `test/machine.test.ts`: Every state of a run with every event.
- `test/main.test.ts`: Starting the service: refusals, token, socket and port.
- `test/map.test.ts`: The code map (scripts/ci/map.ts) says when a file was added or a first comment is missing.
- `test/mounts-linux.test.ts`: Linux: a mount that goes while bubblewrap makes a sandbox (a container that stops, a disk pulled out) stops it.
- `test/paperclip-spec.test.ts`: SPEC.md, "Paperclip", from the outside: what test/paperclip.test.ts leaves open.
- `test/paperclip.test.ts`: The Paperclip connection, against a stand-in.
- `test/prepare.test.ts`: What a check needs besides the commit: the project's ignored folders, its program, and an AI tool.
- `test/process.test.ts`: Time limits, cancel, and no process left behind.
- `test/project.test.ts`: Looking at a project folder and saving its setup.
- `test/publish-truth.test.ts`: What the app says about a run and what the project has must agree: a run ends as published or as cancelled, never both, …
- `test/real-tools.test.ts`: A real tool, in our sandbox, with an invented key and a pretend model server: it is told to run a command and to change …
- `test/refusal-linux.test.ts`: The service refuses to start where checks cannot be kept in.
- `test/rust-linux.test.ts`: Linux: what a check has of Rust in its empty home folder.
- `test/sandbox-linux.test.ts`: What only the Linux sandbox promises, or keeps in its own way.
- `test/sandbox.test.ts`: Sign-ins in the home folder stay closed to a sandboxed command.
- `test/secret-store.test.ts`: Keys on Linux.
- `test/serve.ts`: A factory with its HTTP server, for tests that talk to it.
- `test/server.test.ts`: The HTTP API: a whole run, refusals and the token.
- `test/signin.test.ts`: The terminal window for a tool's own sign-in on Linux, with stand-ins for the terminals.
- `test/store.test.ts`: Saving runs and events, with one user of the file at a time.
- `test/tools.ts`: Stand-ins for the agent tools, npm, `open` and the Keychain, for tests of src/connections.
- `test/wsl.test.ts`: On the Windows Subsystem for Linux (our own system there) AI tools stay refused: no key or sign-in is put there.
