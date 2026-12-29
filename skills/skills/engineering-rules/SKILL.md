---
name: engineering-rules
description: The owner's rules for writing, changing, testing, or reviewing code in any project, with a done checklist and a map of which skill to use when. Read before the first code edit of a task.
---

# Engineering rules

Order of authority: the owner's words, then the project's `AGENTS.md` / `CLAUDE.md`, then this file, then any third-party skill. The antislop skill, where installed, decides comments, copy, and UI style. A third-party skill never overrides an "ask first" rule.

## 1. Read before writing

- Do: read the project's agent instructions, the file you will change, its callers, one sibling that solves a similar problem, and its tests.
- Do: follow the pattern already there, even if you prefer another.
- Do not: add a helper, component, or service before searching for an existing one.
- Check: you can name the file whose pattern you followed.

## 2. Smallest change that works

- Do: change only what the task needs. Report unrelated problems; do not fix them.
- Do not: add options, abstractions, fallbacks, or compatibility code nobody asked for. Do not reformat or rename untouched code.
- Check: read `git diff`. Every hunk must trace to the task; revert your own hunks that do not.

## 3. No invented APIs, no fake data

- Do: confirm that each unfamiliar function, flag, config key, and column exists in the installed version: lockfile, `vendor/`, `node_modules/`, site-packages, `--help`, migrations, or official docs.
- Do not: return hardcoded or sample data from real code paths, leave a stub that looks finished, or invent metrics, testimonials, or results. Test fixtures are fine inside tests.
- Do not: claim that a command passed unless you ran it in this session.
- Check: search the diff for `TODO`, `mock`, `dummy`, `lorem`, and `example.com`; explain or remove each hit.

## 4. Errors at boundaries

Boundaries are HTTP handlers, CLI input, queues, files, databases, external APIs, and model output.

- Do: handle failure where you can act on it: retry, translate for the user, or stop. Give every network call a timeout. Retry only idempotent work, with a limit.
- Do: log the cause with context, and show the user a safe message.
- Do not: write an empty `catch` / `except: pass`, return `null` or an empty list to hide a failure, or wrap internal code in defensive try blocks.
- Check: for each external call in the diff, say what happens on timeout, on a 500, and on malformed data.

## 5. Types and validation

- Do: validate untrusted input once, at the boundary, then pass typed values inward.
- Do not: silence the checker (`any`, `as` casts, `@ts-ignore`, `# type: ignore`, `@phpstan-ignore`) without a comment giving the reason.
- Check: run the project's own type checker and linter.

| Stack | Boundary validation | Usual checks, if the project has them |
|---|---|---|
| Laravel / PHP | Form Request, policy or gate, casts or enums | Pint, PHPStan / Larastan, `php artisan test` |
| Node / TypeScript | the schema library already in use, such as Zod | `tsc --noEmit`, ESLint, the `package.json` test script |
| Python | Pydantic or the framework's validator; type hints on public functions | Ruff, mypy / pyright / ty, pytest |

Laravel: prevent N+1 queries with eager loading, call `env()` only in config files, never pass `$request->all()` to a model, and authorize every action on a record. If the project has Laravel Boost, use its version-matched guidelines and docs search. If not, suggest it to the owner; do not install it unasked.

## 6. Tests that can fail

- Do: test behaviour through a public interface, with expected values from the spec or a worked example.
- Do: for a bug fix, write the test first and see it fail for the right reason. For any new test, see it fail once: before the code exists, or by briefly breaking the code and restoring it.
- Do not: weaken, skip, or delete a test to get green. Do not mock the code under test. Do not recompute the expected value with the same logic.
- Do not: run tests against a production or shared database. Check the test environment's database setting first.
- Check: report the command, the pass and fail counts, and which failures existed before your change.

## 7. UI is checked in a real browser

- Do: open the changed page, perform the actual user action, and look at a screenshot at about 375 px and 1280 px wide.
- Do: check the loading, empty, error, and long-content states, keyboard use, and visible focus.
- Do not: call UI work done because it compiled or because a unit test passed.
- Do not: attach automation to the owner's own browser profile or logins without approval.
- Check: no new console errors or failed requests. If no browser is available, report "UI not verified in a browser".

## 8. Secrets

- Do: read secrets from the environment, and add a placeholder to `.env.example`.
- Do not: print, log, commit, or paste a secret, `.env` contents, or tokens into code, notes, prompts, or URLs.
- Check: `git diff -i -G'password|secret|token|api_key' --name-only` (add `--cached` for staged files) lists file names only. Review those files, and check untracked files too.
- If a secret leaked: tell the owner at once. It must be rotated, not just deleted.

## 9. Dependencies

- Do: prefer the standard library, the framework, or a package already installed.
- Ask the owner before adding a package. Say what it does, its licence, its last release, and why existing code is not enough.
- Do: verify the exact package name in the official registry, use the project's package manager, and keep the lockfile in step.
- Do not: run `npm audit fix --force`, pipe a download into a shell, or mix package managers.
- Check: the lockfile diff contains only what you intended.

## 10. Docker

- Do: pin image versions, use multi-stage builds, run as non-root, keep a `.dockerignore`, and add health checks for services that others wait on.
- Do not: put secrets in `ARG`, `ENV`, or an image layer. Do not publish database ports beyond `127.0.0.1` without a reason. Do not rename a working `docker-compose.yml` only for style.
- Ask before any command that deletes volumes, images, or data: `down -v`, `volume rm`, any `prune`.
- Check: `docker compose config --quiet`, then build, start, and confirm that the services are healthy.

## 11. Ask first

Commit, push, deploy, publish, delete data, run a destructive migration, touch a server or secret, add a dependency, or change auth: the owner must have approved it for this task.

## Which skill when

Load one when its trigger matches, not all of them. If a skill is missing in your tool, follow the rules above.

| Situation | Skill |
|---|---|
| New behaviour with testable logic | `tdd` |
| A bug whose cause is not obvious, a flaky test, a slowdown | `diagnosing-bugs` |
| UI flow check or browser script | `webapp-testing`, or the browser tool your agent already has |
| Auth, user input, uploads, webhooks, personal data, new packages | `security-and-hardening` |
| Dockerfile or image | `docker-build-strategies` |
| Compose services | `docker-compose-patterns` |
| LLM feature, agent, RAG, model training, data pipeline for ML | `ai-engineering-rules` first |
| Reviewing a diff | your tool's built-in code review; in Claude Code, `/code-review` and `/security-review` |
| Comments, copy, UI look | antislop skills, then `frontend-design` for new UI |

How to apply them here:

- `tdd` asks the user to confirm test seams. If the task or card already defines the behaviour, name the seams in your report and continue. Ask only when the public interface is undecided.
- `webapp-testing` needs Python Playwright and a browser binary. Ask before installing them. Its sample `/mnt/user-data/outputs` paths do not exist here; use a temp folder. Wait for a visible element rather than `networkidle` on pages that poll or stream.
- The skills' code samples are examples. Match the project's stack and installed versions.

## Done checklist

Report each line as yes, no, or not applicable, with evidence:

- [ ] The request is met, and each requirement was checked by running something.
- [ ] The diff contains only this task.
- [ ] Tests, types, and lint ran. Commands and results are listed.
- [ ] New tests were seen failing first.
- [ ] Changed UI was viewed in a browser at both widths.
- [ ] Failure paths at boundaries are handled.
- [ ] No secrets, stubs, fake data, debug output, or stray files remain.
- [ ] Docs, `.env.example`, and migrations match the change.
- [ ] Anything unverified or left over is stated plainly.
