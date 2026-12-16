# Contributing

Issues and pull requests in Japanese or English are welcome. For a bug, include a small reproduction, expected and actual behavior, Node version, adapter and whether the issue occurs with local D1. Use fictional IDs and test content. Follow [SECURITY.md](SECURITY.md) for sensitive reports.

## Local checks

Use Node.js 24 and Bash. No live accounts are needed. Run the commands from the repository root.

```sh
npm ci
npm run example
npm test
npm run test:runtime
npx playwright install chromium
npm run test:browser
npm run build
```

If Chromium is installed, set `CHROMIUM_EXECUTABLE_PATH` to its executable and skip the download. The runtime suite starts local workerd and isolated D1 databases. Chromium tests intercept requests. The last command checks the sample config and runs a Wrangler dry run.

## Where to start

| Area | Code | Example check |
| --- | --- | --- |
| Routing and bot isolation | `src/shared.js`, `src/agent-profiles.js` | `node --test test/shared.test.js` |
| MCP tools, claims and delivery | `src/worker.js`, `src/requests.js`, `src/tool-catalog.js` | `node --test test/compact.test.js` |
| Configuration form | `public/setup/` | `node --test test/setup-config.test.js` |
| Database upgrades | `migrations/`, `scripts/migrate-deploy.mjs` | `node --test test/deploy-d1.test.js` |

For a change, add a regression test and describe the behavior users will see. Keep migration files append-only. Preserve OAuth and signature checks, separate bot identities, claim ownership, cancellation handling and stable delivery IDs. Clearly distinguish mocked results from checks on a real server. Do not post to a live guild as part of a test.

## Before publication

- Start in a clean clone. Confirm your GitHub noreply address in **Settings → Emails**. Set `git config --local user.name` and `git config --local user.email` to the intended public identity. Check both `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`. Avoid merge methods that replace them with an account profile name.
- Stage only reviewed files. Inspect `git diff --cached` and run `npm run check:public`. It examines indexed paths and contents including docs, examples, PNG chunks and SVG markup. For a flagged entry number, consult `git ls-files | nl -ba` locally. Keep real identifiers and sensitive findings out of reports.
- For additional names, hostnames and IDs use one literal per line in the ignored local `.public-deny` file. Keep it outside contributions and restrict it to the owner. CI runs the generic rules without local values. Use synthetic fixtures and keep test credentials ephemeral.
- Open images and look for private data in the pixels. Regenerate screenshots in an isolated browser with sample data. Review dependencies, generated files, URLs, commit messages, co-author trailers and the diff for project-specific information automated checks may miss.
- Before a release run `npm run check:public -- --release` in the clean release checkout. This also checks the tip against the repository-local identity. Verify all release refs and credits separately. Enable GitHub secret scanning and push protection where available. Require the CI test job for changes to the default branch.
