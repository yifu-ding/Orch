# Task 11 frontend verification

The browser entry is `orch/runtime/page/dist/index.html` relative to the repository root. Vite emitted eight files, all visible to Git. The workspace does not need a Node server. The root ignore file excludes `web/node_modules/` and makes an exception for the Python dashboard bundle.

## Offline checks

Run from `/root/nas_work/orch-v2/web` with the installed dependencies.

```sh
export PATH=/root/.nvm/versions/node/v24.24.0/bin:/root/nas_work/orch-v2/web/node_modules/.bin:$PATH
npm test
node tests/offline.ts
npm run build
node tests/bundle.mjs
```

| Check | Result |
| --- | --- |
| Vitest 4.1.12 | 39 passed across five files |
| Node 24.24.0 | Nine shared core cases passed independently |
| TypeScript and Vite 7.3.8 | Passed, 2,171 modules transformed |
| Built entry and dynamic imports | Passed the offline Happy DOM smoke test. Standalone Markdown mounted zero transcripts, returning to the workspace mounted one. |
| Git visibility | Eight generated files visible, React dependency ignored |

Vite reported 152.28 kB gzip for the main JavaScript and 5.05 kB for the main stylesheet. Separate JavaScript chunks are Files at 111.60 kB gzip, Terminal at 85.68 kB and Rubrics at 31.81 kB. The Files panel loads when the workspace mounts.

## Review map

| Rubric | Implementation and checks |
| --- | --- |
| Talk | `src/Conversation.tsx`, `src/Talk.tsx`, `src/stream.ts`. Tests cover input reminder isolation, lazy output loading, call grouping across prose, nested virtualization, separate job and turn stops, delivery, slash commands, question routing, discussion, milestones and mobile view changes. |
| Team and model configuration | `src/App.tsx`, `src/Models.tsx`, `src/Log.tsx`. Tests cover paired cards, token search, backup precedence, active skills, read-only native entries and both managed scopes. |
| Assignment Board | `src/Board.tsx` adapts the taskflow layout from zihao-jing/Orch#7. The move preview mirrors the controller's incident-edge splice. Tests cover peer ordering, sequential and parallel moves, preserving unrelated branches and rejecting a stale revision without retrying it. |
| Rubrics | `src/Rubrics.tsx` uses Mind Elixir 5.15.1. Tests drive the library's native Tab, Enter, F2, Backspace and Delete handlers and check stable IDs, version-specific verdicts, Day approval and Night edits. |
| Terminal | `src/Terminal.tsx`, `tests/terminal.test.tsx`. A mocked xterm transport checks session resume, resize, input, stale frames and close. |
| File review | `src/Files.tsx`, `src/Preview.tsx`, `src/review.ts`. Tests check Markdown block and image anchors, relative paths, sandbox flags, diff comments, staging notes from two tabs and retaining edits through a SHA conflict. |

Orca adaptations include the native-chat composer action layout and question option label parser, the model combobox and search normalization, Markdown preview block ranges and comment rail, and terminal preview link handling. The client reuses the Task 8 read owners, IndexedDB stores and transcript windows.

## Verification boundary

The component and built-entry checks use local fixtures for HTTP and WebSockets. A local Playwright Chromium launch exited at `sandbox_host_linux.cc:41` with `shutdown: Operation not permitted`. Browser layout, physical touch gestures, live shell I/O and live Task 12 server integration remain unverified. The client reads managed skill content from a supplied content field or the file endpoint using the catalog path. The server must expose one of those for editing an existing skill.
