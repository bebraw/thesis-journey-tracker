# Template Maintenance

The maintenance source is [bebraw/vibe-template](https://github.com/bebraw/vibe-template), recorded in `package.json` under `vibeTemplate`. The current source baseline is `fba6dbbfd5898a3c476d35dbe013079a95991c68`, verified against remote `main` on 2026-12-23.

## Applied Updates

| Update ID                                 | Adaptation                                                                                                                                                                                    |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `2026-07-08-typescript-7-typecheck`       | TypeScript 7 checks the project; TypeScript 6 remains available under the canonical package name for compiler API consumers.                                                                  |
| `2026-07-13-agent-ci-progress-events`     | Local CI run commands emit NDJSON progress and pause failed runners for retry.                                                                                                                |
| `2026-08-17-dependency-toolchain-refresh` | Agent CI becomes `run-local-ci`, with canonical environment names and refreshed existing tooling. This app has no mutation or Fallow setup to migrate.                                        |
| `2026-10-02-scope-agent-guidance`         | Task-relevant context reading, persistent user authorization, and focused verification guidance merge into the existing project rules. No specification or Project Start workflow is adopted. |

The selected patches failed `git apply --check` against this app's paths and custom workflow. Their relevant behavior was ported manually, preserving the full dependency audit, strict lifecycle-script allowlist, immutable local runner seed, D1 checks, browser tests, and authenticated mobile/desktop Lighthouse budgets.

Before this sync, Node 24/npm 11, install-step prewarming, and isolated Agent CI job caches were already present. This is inferred from the package pins, CI workflow, and local runner wrapper; there was no previous update record. Earlier version matrices are superseded by the current pins.

## December 2026 Sync

- `2026-11-06-safer-starter-guardrails`: ignore `.env*` and `.dev.vars*` except the two tracked examples and browser test fixture. This project has no hook installer.
- `2026-11-25-dependency-refresh` and `2026-12-14-dependency-refresh`: align npm 11.21.3, Vitest 5, Prettier, Tailwind, Playwright and Lighthouse. Use upstream checkout and setup-node pins with digest-pinned images. This project uses Node 26.15.1 LTS and Wrangler 4.177.0, both newer than the template pins.
- `2026-12-21-typescript-stryker`: use TypeScript 7.1.2 for typechecking and retain TypeScript 6 for compiler API consumers. This project does not use Stryker.

## Browser Verification

Playwright 1.66.0 supersedes the deferred October browser update. Both Chromium 160 executables captured trace screenshots in the matching Linux ARM64 image. Keep the screenshot category enabled: Chromium 153 previously crashed during tracing even when ordinary browser tests passed. The mobile and desktop Lighthouse checks require filmstrip frames and a final screenshot.

To isolate a browser crash from application behavior, run this in the matching Playwright image:

```js
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const session = await page.context().newCDPSession(page);
  await session.send("Tracing.start", {
    categories: "devtools.timeline,v8.execute,disabled-by-default-devtools.screenshot",
    transferMode: "ReturnAsStream",
  });
  await page.goto("https://example.com");
  await page.waitForTimeout(5_000);
  await session.send("Tracing.end");
} finally {
  await browser.close();
}
```

## Skipped Updates

- Keep Local CI as the required full gate. The existing scoped dependency overrides pass the full audit, so the app does not vendor a DTU fork. Upstream's optional replay workflow, path classification, ADR tooling, and skill-specific changes do not apply here.

- Optional capability kits, mutation testing, Fallow diagnostics, lint/coverage gates, affected-file hooks, architecture scaffolding, and additional agent skills are not adopted by this app.
- Room State, Workers AI, browser static-assets composition, capability verification, and their follow-up fixes apply to capabilities absent here.
- Deployment Safety is optional; the app retains its documented automatic production promotion and direct deploy fallback.
- Project Start, To Spec, Wayfinder, Modern Web Guidance, and the skill validator apply to agent workflows not installed here. The app's own frontend skill remains authoritative.
- Prettier cache/ownership updates and path-aware expensive CI would add workflow behavior beyond the existing setup; they are deferred. The current full containerized gate remains the readiness baseline.
- Starter response/style changes and Worker operational packs depend on template-specific runtime or capability code. This sync preserves the app's existing routes, security policy, and observability.

## Future Syncs

Start with the source repository's `.template/updates/AGENT_SYNC.md`, compare new packs with the recorded baseline and applied IDs, and port only relevant maintenance. Regenerate this project's lockfile, review lifecycle scripts before permitting them, keep runtime and browser images aligned, and run the fast gate, Docker build, and full local CI workflow for toolchain changes.
