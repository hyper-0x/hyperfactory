# Desktop app: design system and first window

The desktop app is the only front end (macOS, Windows, Linux). It is a client of the service in `../src`; it holds no product rules.

## Order
**Version 1 (now):** brand file, tokens, theme loading and picking, only the components the first window uses, gallery, Runs, Run and Connections screens. **Version 2:** theme editor, import and export, web windows.

## Layers
1. `ui/` (crate `factory-ui`): brand, theme, tokens, components. Knows nothing about runs or the service.
2. `client/` (crate `factory-client`): starts the service and talks to it. No GPUI.
3. `src/` (crate `hyperfactory`): screens. **Screens use only `factory-ui` components and tokens**: no colour, font size, radius or raw pixel size in a screen file. `tests/screens.rs` fails if a screen file contains `rgb(`, `rgba(`, `hsla(`, `px(` or a `#rrggbb` string.
4. `src/bin/gallery.rs`: a window with every component in every state, with a theme picker. New components appear there first.

## Brand (`ui/src/brand.rs`, one file)
Name ("Hyperfactory"), short name, bundle id, logo and icon file, default theme names, website. Nothing else in the code spells the name. White-labelling means changing this file and `ui/assets/brand/`. The Licences page lists `THIRD_PARTY.md` and cannot be switched off.

## Theme
- File format: the HyperOx theme JSON (`background, foreground, selection, cursor, ansi[16], colors{...}`), so those themes load unchanged. Our own optional extra keys: `name`, `appearance` (`"light"` or `"dark"`; missing means judged from the background's lightness).
- Built in: one dark and one light, plus the HyperOx set. The user's own live in `<app data>/themes/*.json`. Built-in ones are never overwritten; editing one makes a copy.
- Setting: follow the system, or a fixed theme; one choice each for light and dark. Takes effect at once, without a restart.
- Loading checks every colour (`#rgb`, `#rrggbb`, `#rrggbbaa`). A bad file gives a message naming the key and leaves the current theme in place. A colour the file does not name is first derived from the theme's own palette (`background`, `foreground`, `selection`, `cursor`, `ansi`), as HyperOx does; what cannot be derived comes from the built-in theme of the same appearance. Unknown keys are kept when saving.
- Editor (version 2): list of tokens with colour fields and a live preview, contrast warning below 4.5:1 for text on its background, then Save, Duplicate, Import, Export, Reset, Delete (own themes only).

## Tokens
- **Colour:** the theme's names. Our two themes are Forge Night and Forge Day; `waiting` and `waiting_foreground` are optional keys that follow a file's `accent` and `accent_foreground`. Any other key a file leaves out follows our current default theme of its appearance, so such a file changes when our default does. Run states map in one place: working = `working`, needs a person = `blocked`, waiting for approval = `waiting`, published = `done`, queued or cancelled = `idle`. State is never shown by colour alone: always an icon or word too. Cancelled has its own icon.
- **Space:** 2, 4, 8, 12, 16, 24, 32. **Radius:** 6 (chips), 8 (buttons, fields, tabs, run rows), 12 (blocks, decision bar), 16 (panels, dialogs); full only for the state pill. **Row height:** 22, 32 (tab), 36 (block heading), 58 (run). **Control height:** 24, 28, 36.
- **Text:** 11 caption, 12 small, 13 body, 15 heading, 20 title; one interface font, one fixed-width font.
- **Motion:** 120 ms, off when the system asks for reduced motion.
- **Layout sizes** (sidebar, dialog, reading width) are named tokens too, so screens need no raw pixels. `layout::SHELL` alone says which panels there are, in which order and how wide.

## Components
Version 1 builds only those the first window needs; the rest come with the screen that needs them.

Button (primary, plain, quiet, danger; sizes; busy, disabled), IconButton, Input, TextArea, Checkbox, Switch, Select, Tabs, Chip, StatePill, Block, ListRow, Dialog, Toast, Tooltip, EmptyState, ErrorNote, Spinner, CodeBlock, DiffView, Shell, Panel, PanelHead, KeyValue, ScrollArea. Built on `gpui-base`, which gives behaviour, focus and keyboard use; ours give the look. Every control has a visible focus ring, works from the keyboard. A page or dialog scrolls to what Tab goes to; Tab leaves a text area. Where a panel's actions would squeeze its title, they go under it. Give an accessible name wherever `gpui-base` offers one; whether screen readers see it is not yet tested.

**Readable before deciding:** in the decision bar, dialogs, error notes, the buttons that decide, and the rows of diffs and logs (text, signs and marks, each on its row's own ground), a theme's colour with less than 4.5 to 1 on its ground gives way to `foreground`, else black or white (`theme::readable`).

**New look:** Shell, Panel, Block, RunRow, StatePill, Chip, StageTrack, DecisionBar, GroupHeading, TimelineLine, Tabs with counts. They take plain data. The decision bar draws every fact it is given and shortens none. What failed (a check, the review, a cut change) is in `blocked`, a hint (not scrolled to the end, packages not tried) in `foreground`, both with an icon; gold is for waiting alone. Where the facts do not fit, they and the buttons scroll as one, the buttons after the last fact; the buttons stand beside the facts only where these are short. In a narrow window the run id at the end of the tabs is the first thing left out, never the state. The gallery's pages "Run parts", "Run blocks" and "Frame" show them; `--narrow` is the smallest window and `--facts` every warning at once.

**Controls:** only the main button is filled; a plain or a danger button is its border, a quiet one has none. A focused button or field has a ring of 2 px in `ring`, 1 px outside it, which takes no room. Left and right move between tabs and choose. A code box or a diff inside a block is `bare()`: no border of its own.

## First window
Two places (`tokens::layout::SHELL`): the run list at the left, on the frame, and the panel of the chosen screen at the right. The list holds the project (folder and branch; it leads to the runs screen), New request, the runs in three groups, and Connections and Settings at its foot. The groups and their order are one function, `model::run_groups`: "Waiting for you" (awaiting approval, then needing attention), "Working", "Earlier"; each newest first by the time shown, equal times as the service sent them; a state this app does not know is in "Earlier". Up and down move along the list and stop at its ends. While the service is not running the list shows no runs. A run from Paperclip has its task's name as a chip after the state, at most `layout::CHIP_MAX` wide, on the next line where it does not fit beside the state; the same chip stands before the state in the run's head. An installed Paperclip that is starting, on or failed is said in a line under Connections, part of that entry.
- **Runs:** the list is from `GET /api/state`, kept current through `GET /api/events`; new requests.
- **New request** (the panel while no run is open; New request and Cmd+N lead to it): one field, whose first line is the title and the rest the description, sent as before; the title's limit and an empty first line are said in words. Enter makes a new line, Cmd+Enter starts. Beneath it the tool, the base branch and the number of checks as the service reports them, and the stages ahead. The text stays until the service has taken it, and one request is on its way at a time. With no tool, starting leads to Connections. A refusal says the request was not started; any other failure, and a connection or project that changed on the way, says it may have been accepted and to look in the list first. The panel holds, in its middle, "What should change in <folder>?" (one line), the field, the facts and Start, one line of help and the stages; where that does not fit it starts at the top and scrolls. While a run is queued, the service's reason for not starting it (`waiting`) is above the field.
- **Run:** a head (title on one line, state, stage track, Cancel run; while publishing there is no Cancel and the service's words say why), the views Overview, Checks, Review, Changes and Events with counts, and, while the run needs a person, a bar at the foot of every view. A run that waits for approval opens on Changes, any other on Overview; after that the view is the person's. The bar of a waiting run asks "Approve exactly this commit?", with the commit, what is in order and what is not, Reject and Approve; Approve asks the same question as before about that commit, and names first what speaks against it: failed checks, the review's findings and a cut change (`model::against`, which the bar uses too). Without the project's state the bar offers no Approve but a new load, and the question is answerable only while the run, its change and the state are loaded. An empty change is always said. A change drawn behind a question is not seen. The question says what was true of its commit when it was opened, and closes with a sentence if the run moves on. Only events of this run and its commit count, the highest numbered of each kind. A failure message about the run is the first thing in the scrolling view, never between it and the bar. The facts are `model::facts`: counts and the service's own words only, never text an agent wrote or a file name. "Seen to the end" is held per run, attempt and commit, and set only when the end row of the change was drawn in view. A run that needs attention has a bar with the whole reason and Retry, edged in `blocked`. A bar that says something new starts at its top. The view keeps `layout::CONTENT_MIN` beside a long bar. A run and its diff are read again if the run moved on between the two.
- **Connections:** the tools with path, version, sign-in, billing and notes; choose a tool; save or delete a key (never shown again); install (asks first) and sign in.
- **Settings:** the project (another one, its checks); theme; About with licences.
- **With no project** (first start, or its folder is gone): the mark, one sentence and "Choose a project folder", without the run list; then the project form. See SPEC.md, "Desktop app".
- **What an agent wrote is shown as it is:** no ligatures; characters that can mislead (bidirectional controls, zero width) are written out as `\u{202E}`; diffs and logs can be selected and copied. A line with right-to-left letters is marked. In names and titles, line breaks and tabs are written out too. A row is clipped to its own height.
- **The whole change is shown.** A diff is never shortened by the app: only the rows on screen are drawn, and a long line becomes several rows that copy as one. Where the service cut the diff, Changes and the approve question both say so and name the branch. A scrolling box says how many lines it has and ends in the app's own "End of the change" row; the page does not take over the wheel until that row has been drawn, and approving before it was on screen says so without blocking.
- **Times** are in the computer's time zone, with the date only when it is not today.
- Empty, loading, service stopped and error states exist for every screen.

## Service
The app starts the service itself (`node src/main.ts`, `PORT=0`, `FACTORY_PARENT=1`, a short environment), reads the first stdout line for address and token, keeps the token in memory only, and sends it as `Authorization: Bearer`. When the service stops, the window says so and offers to start it again. Closing the app closes the service's stdin, which stops it. With a run working, the close button, Cmd+W and Cmd+Q ask first; logout, the Dock's Quit and SIGTERM do not. The menus and keys are a Mac's own (Settings Cmd+,, Hide, a Window menu); the window has a smallest size, and the title bar follows the chosen theme. A new start waits for the one before it to end. For development, `FACTORY_SERVICE_DIR` says where the service is, and `FACTORY_CONFIG` may name a config instead of a chosen project.

The packaged app must bring its own Node: an app started from Finder has a short PATH. In an app bundle the Node and service inside it are used; otherwise `FACTORY_NODE` or the first `node` found in PATH, `/opt/homebrew/bin` or `/usr/local/bin` is used, and the version must be 26 or newer.

## Web windows (version 2)
Paperclip and Huly each open in their own window, run by a helper program with `wry` (architecture entry 20). It may only go to the address it was started for; other sites open in the system browser, except sign-in addresses listed in the config. Each has its own storage folder inside the app's data.

## Before the new look
Measured on 28 December 2026 at 3e3dad1, to compare against when the new look is done (step L8). Mac with an Apple chip, release build with `--features shots`, the window hidden (`FACTORY_DRIVE`), the service started by the app with no tool chosen and no runs, an empty home and app-data folder.
- **Launch to first window drawn:** 0.79 s the first time after the build, 0.12 s after that (median of six, 0.10 to 0.14). Timed from starting the program to the first script step, which runs after the window's first draw.
- **CPU over 60 idle seconds:** app 0.00 s, service 0.00 s (`ps`, 0.01 s resolution).
- **Open:** a visible window also has a display link and the system's compositing, which a hidden one does not. Its idle CPU is not measured.
- **After it** (the same day, same way): 0.80 s the first time, 0.14 s after that (0.12 to 0.14); idle CPU over 60 s, app 0.00 s, service 0.01 s.
