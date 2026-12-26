# Task 8 verification

**Complete.** Node 24 is installed under `/root/.nvm`, dependencies are installed in `orch-v2/web/node_modules` (including upcoming Task 11 UI dependencies for self-contained offline builds), all Vitest and Node offline tests pass, the production static bundle is built in `orch-v2/orch/runtime/page/dist`, and `orch-v2/THIRD_PARTY_NOTICES.md` is populated from the installed package tree. No Python files, git history, reference checkouts, or controller ports (`8765`, `8766`, `8767`) were modified.

## Environment and commands

Node 24 was installed without modifying global aliases or system Python:

```sh
source /root/.nvm/nvm.sh && nvm install 24 --no-alias && nvm use 24
```

- Runtime: `node v24.24.0`, `npm 11.21.3` (installed at `/root/.nvm/versions/node/v24.24.0`)
- Working directory: `/root/nas_work/orch-v2/web`

| Command | Result |
|---|---|
| `npm install --no-audit --no-fund` | Passed (`294` packages installed, `34` direct dependencies verified in `node_modules` and `package-lock.json`) |
| `npx tsc --noEmit` | Passed (`0` errors; `@tanstack/react-virtual@3.15.4` provides `anchorTo`, `followOnAppend`, `scrollEndThreshold`, and `useCachedMeasurements` in `@tanstack/virtual-core`) |
| `npm test` (`vitest run`) | Passed (`3` test files, `14/14` tests: `core.test.ts` 9/9, `storage.test.ts` 3/3, `shell.test.tsx` 2/2) |
| `node tests/offline.ts` | Passed (`9/9` tests) |
| `npm run build` (`tsc --noEmit && vite build`) | Passed (`1797` modules transformed in ~1.8s; wrote `../orch/runtime/page/dist/index.html` [0.39 kB], `assets/index-D43uReAI.css` [8.23 kB], `assets/index-C4SI6r2j.js` [377.10 kB]) |
| `npm run notices` (`node notices.mjs`) | Passed (populated `../THIRD_PARTY_NOTICES.md` with upstream Orca MIT license + `298` installed package license sections) |

## Package and test updates

- `package.json`: retained all existing ranges (all resolved cleanly against published npm releases) and added upcoming UI/test dependencies (`@xterm/addon-fit`, `@xterm/addon-web-links`, `@radix-ui/react-dialog`, `@radix-ui/react-popover`, `@radix-ui/react-tabs`, `@radix-ui/react-dropdown-menu`, `react-markdown`, `remark-gfm`, `rehype-raw`, `rehype-sanitize`, `diff`, `clsx`, `tailwind-merge`, `happy-dom`, `@testing-library/react`).
- `tests/shell.test.tsx`: replaced `import css from '../src/style.css?raw'` (which Vitest 4 stubs to `""` when CSS processing is disabled) with `readFileSync(new URL('../src/style.css', import.meta.url), 'utf8')` so the mobile breakpoint and theme assertions validate the actual stylesheet text.

## Scope and evidence

- `tests/core.test.ts` (9/9) and `tests/offline.ts` (9/9): verify transcript LRU eviction at 90% and 50% quota recovery, `BoundedMap` promotion/oversize rejection, 1,024 root / 4,096 child retention limits, scrollback/live slack/selection-aware trimming, 2 parked + 4 shallow hot (`<= 48 MiB`) + 16 warm (`<= 8 MiB`) read-owner registry with in-flight send exemption, `(epoch, seq)` cursor + `subscriptionId` / `clientId` fence isolation, `liveTextShown` visibility reporting, turn-end/switch-away flush discipline, and 150 ms refresh boot timeout.
- `tests/storage.test.ts` (3/3): verifies IndexedDB (`fake-indexeddb`) + time-sliced `fflate` gzip persistence keeping the newest 500 items with `working: false`, `<= 2 MiB` incompressible refitting preserving the latest cursor, `QuotaExceededError` recovery without losing drafts, and `16 MiB` draft cap enforcement.
- `tests/shell.test.tsx` (2/2): verifies Neutral default + Orch Sage theme CSS, 3-pane desktop layout (`2` asides + `1` main), paired worker-critic rendering, 5 mobile bottom nav buttons (`<= 768px` breakpoint), accessible `aria-label` attributes, and single-word button guard.
- `../orch/runtime/page/dist/`: compiled static assets using relative `./assets/...` URLs; zero Node process is required at runtime.
- `../THIRD_PARTY_NOTICES.md`: includes upstream `stablyai/orca` MIT notice plus full license texts for all `298` installed npm packages from `package-lock.json`.

## Reproduction

```sh
cd /root/nas_work/orch-v2/web
source /root/.nvm/nvm.sh && nvm use 24
npm test
node tests/offline.ts
npm run build
npm run notices
```
