# Contributing

Thanks for contributing to **android Wi-Fi Pairing**. For an overview of what the plugin does, see [README.md](README.md). For architecture, layout, and invariants, see [AGENTS.md](AGENTS.md).

---

## Branch Rules

### Allowed Branch Types

Create only the following types of branches (see [Tool-generated Branches](#tool-generated-branches) for the exceptions):

* **`main`**
  * The default branch. It must always stay working and stable.
* **`epic/*`**
  * Used for large-scale work or major features that contain multiple sub-tasks.
  * Recommended format: `epic/issue<issue-number>`. This is a convention, not enforced; any name under `epic/` is allowed.
    * Example: `epic/issue12`
* **`feature/*`**
  * Used for any single task or work branch.
  * **Important**: Regardless of the task nature (fix, refactor, chore, docs, etc.), use the `feature/` prefix.
  * Recommended format when linked to an issue: `feature/issue<issue-number>`.
    * Example: `feature/issue13`
  * Merge work branches (for example, resolving conflicts between two branches): `feature/<source>-into-<target>-<timestamp>`. Do not use a `merge/` prefix.
    * Example: `feature/main-into-epic-issue12-20270101T120000Z`
  * Any other name under `feature/` is also allowed.

#### Tool-generated Branches

The following branches are created by tools and are also allowed:

* **`revert-<pr-number>-<original-branch>`**: created by the GitHub Revert button.
* **`dependabot/...`**: created by Dependabot.

### Merging Workflow

#### Scenario A: Large-scale Work (Epic-based)

1. Create an `epic/issue<issue-number>` branch from `main`.
2. Create a `feature/issue<issue-number>` branch from the `epic/issue<issue-number>` branch.
3. Once the feature is complete, open a Pull Request targeting the `epic/issue<issue-number>` branch (not `main`) and merge it.
4. Once all sub-tasks are merged and the epic is complete, open a Pull Request targeting `main` and merge the epic branch.

```mermaid
gitGraph
    commit id: "Initial"
    branch epic/issue10
    checkout epic/issue10
    commit id: "Epic Start"
    branch feature/issue11
    checkout feature/issue11
    commit id: "Task 1"
    checkout epic/issue10
    merge feature/issue11
    branch feature/issue12
    checkout feature/issue12
    commit id: "Task 2"
    checkout epic/issue10
    merge feature/issue12
    checkout main
    merge epic/issue10 id: "Merge Epic to main"
```

#### Scenario B: Small-scale Work (Standalone Task)

1. Create a `feature/...` branch from `main`.
2. Once complete, open a Pull Request targeting `main` and merge it.

```mermaid
gitGraph
    commit id: "Initial"
    branch feature/issue20
    checkout feature/issue20
    commit id: "Fix / Implement"
    checkout main
    merge feature/issue20 id: "Merge Task to main"
```

### Enforcement (GitHub Rulesets)

This repository enforces branch rules through active GitHub Rulesets (bypass list empty on all):

| Ruleset | Target | Rules |
|---------|--------|-------|
| `Protect main` | Default branch (`main`) | Block deletions, block force pushes, require pull request |
| `Block force push on epic branches` | `epic/**/*` | Block force pushes |
| `Branch naming (see CONTRIBUTING.md)` | All branches except excluded patterns | Block creation |

Excluded (allowed) branch patterns for `Branch naming (see CONTRIBUTING.md)`:

```text
main
epic/**/*
feature/**/*
revert-*
revert-*/**/*
dependabot/**/*
```

The ruleset checks only the prefix, so recommended formats such as `issue<number>` are not enforced. It applies to remote branch creation only (not local branches).

To verify a branch name before pushing:

```sh
gh ruleset check <branch-name>
```

**Important**: GitHub Rulesets are repository settings and are not synced automatically with this file. Whenever the branch rules change, update the rulesets as well.

---

## Development & Checks

There is no build step and no `package.json`. Run checks with the Orca CLI:

```sh
orca plugin test .       # run the tests (unsandboxed)
orca plugin validate .   # check the manifest and files the way Orca loads them
orca plugin dev watch .  # load into Orca, reload on change, stream logs
orca plugin types .      # write .orca/types for TypeScript checking (ignored by Git)
```

Conventions:

* Code, comments, UI strings, and commit messages are in English.
* Comments explain why, not what.
* Keep `README.md` accurate when user-facing behavior changes.
* The version lives in `orca-plugin.json`; a released version is tagged `vX.Y.Z`.

---

## Pull Requests

1. Direct pushes to `main` are blocked by the `Protect main` ruleset. Always submit changes via a Pull Request.
2. Run `orca plugin test .` and `orca plugin validate .` before opening a PR (and keep the real adb server untouched — tests point `ANDROID_ADB_SERVER_PORT` at a closed port).
3. Keep each PR focused on a single change. Merge, squash, and rebase merges are enabled, and head branches are deleted automatically on merge.
