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

For Docker or MCP demo changes, run `npm run test:docker` with a running Docker daemon. The build may need to download the Node base image. The test runs the container with networking disabled and compares its catalog with the Hook handler.

## Where to start

| Area | Code | Example check |
| --- | --- | --- |
| Routing and bot isolation | `src/shared.js`, `src/agent-profiles.js` | `node --test test/shared.test.js` |
| MCP tools, claims and delivery | `src/worker.js`, `src/requests.js`, `src/tool-catalog.js` | `node --test test/compact.test.js` |
| Configuration form | `public/setup/` | `node --test test/setup-config.test.js` |
| Database upgrades | `migrations/`, `scripts/migrate-deploy.mjs` | `node --test test/deploy-d1.test.js` |

For a change, add a regression test and describe the behavior users will see. Keep migration files append-only. Preserve OAuth and signature checks, separate bot identities, claim ownership, cancellation handling and stable delivery IDs. Clearly distinguish mocked results from checks on a real server. Do not post to a live guild as part of a test.

## Before publication

- Start in a clean clone. For fork contributions, use your own GitHub login as the Git name and its matching GitHub noreply address from **Settings → Emails**. Keep the original contributor's credit. Use the same format in credit trailers such as `Co-authored-by`.
- Stage only reviewed files. Inspect `git diff --cached` and run `npm run check:public`. It examines indexed paths and contents including docs, examples, PNG chunks and SVG markup. For a flagged entry number, consult `git ls-files | nl -ba` locally. Keep real identifiers and sensitive findings out of reports.
- For additional names, hostnames and IDs use one literal per line in the ignored local `.public-deny` file. Keep it outside contributions and restrict it to the owner. CI runs the generic rules without local values. Use synthetic fixtures and keep test credentials ephemeral.
- Open images and look for private data in the pixels. Regenerate screenshots in an isolated browser with sample data. Review dependencies, generated files, URLs, commit messages, co-author trailers and the diff for project-specific information automated checks may miss.
- Before a release run `npm run check:public -- --release` in a clean, full release checkout. This checks the history and requires the maintainer identity on the tip, in the local configuration and in the effective Git environment. Verify release refs and credits separately. Enable GitHub secret scanning and push protection where available. Require the CI test job for changes to the default branch.

### Maintainer publishing clone

For the project owner's commits, both author and committer must be `noguun` with the verified address `170904266+noguun@users.noreply.github.com`. In the owner's dedicated clone, review the scripts in `.githooks/` and enable them with `git config --local core.hooksPath .githooks`. Check for existing hooks first. The commit hook checks the staged files, effective identities and message. The push hook checks outgoing commit identities and messages again, including rewritten commits. Keep this setting local to a trusted checkout.

CI checks the actual pull request commits from base to head and the commits introduced by a push to `main`. Owner and in-repository PRs require the maintainer pair. Fork contributors keep their own GitHub handles and matching noreply addresses. CI runs after publication, so review the outgoing history locally first. For owner PRs, preserve the tested commit when merging. GitHub-generated commits can substitute a profile name or service identity.
