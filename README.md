# MxLint Extension for Mendix Studio Pro

While [mxlint-cli](https://github.com/mxlint/mxlint-cli) is designed for pipeline automation, this extension is designed to be used in Mendix Studio Pro. It gives you quicker feedback to avoid surprises when you are ready to deploy your app.

> This is still early stage of development. Follow this project for future updates.

Refer to the frontend [README](frontend/README.md) for installation guidance and architectural details.

## Enable MxLint per project

MxLint only runs in projects where it is enabled, so opening any app in Studio Pro no longer adds MxLint files to it:

- A project without `mxlint.yaml` is **disabled**: no lint runs and no files are created. The MxLint pane shows an **Enable MxLint** button.
- **Enable MxLint** creates `mxlint.yaml` (or sets `enabled: true`) and starts a lint. Commit `mxlint.yaml` to enable MxLint for your whole team.
- An existing `mxlint.yaml` without an `enabled` key counts as enabled, so projects that already use MxLint keep working.
- **Disable** (toolbar) either sets `enabled: false` and keeps the configuration, or removes `mxlint.yaml`, the `modelsource` folder (only when it is inside the project) and MxLint's files in `.mendix-cache`.

## Diff mode (lint only current changes)

With **Diff On** (the default), the extension lints only the model documents that differ from the project's last git commit (`HEAD`), i.e. your uncommitted changes in Studio Pro:

- The model at `HEAD` is exported once per commit into `modelsource` and committed there as baseline (`modelsource` is a separate git repository managed by the extension; the baseline is rebuilt automatically after a commit, pull or branch switch).
- Each lint run resets `modelsource` to that baseline, exports the current model over it and runs `mxlint-cli lint --diff`, so stale files of renamed or deleted documents never show up.
- When nothing changed, the results are empty instead of showing results from an earlier run.
- If the project's `.mpr` is not tracked in its own git repository, the first lint takes a snapshot and later runs show the changes since that snapshot.
- Toggling **Diff On/Off** immediately shows the last results of that mode (kept in `.mendix-cache/lint-results-diff.json` and `lint-results-full.json`). Switching to **Diff On** always starts a lint of the uncommitted changes right away. Switching to **Diff Off** never lints automatically; when the full results are missing or outdated (model saved, `mxlint.yaml` changed since), a notice asks you to click **Run**.

`modelsource` must be a dedicated folder inside the project. On Windows with Controlled Folder Access enabled, allow `.mendix-cache\mxlint-<version>-windows-amd64[-signed].exe` when the project is in a protected folder such as Documents.

See the [official docs](https://mxlint.cinaq.com)