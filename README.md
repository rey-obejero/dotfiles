# Dotfiles

![Terminal Screenshot](./docs/assets/screenshot.png)

## Table of Contents

- [Specifications](#specifications)
- [Prerequisites](#prerequisites)
- [Getting Started](#getting-started)
- [Configuration](#configuration)
  - [Configuration Keys](#configuration-keys)
  - [Model Selectors](#model-selectors)
  - [Blank Values and the `unset` Sentinel](#blank-values-and-the-unset-sentinel)
  - [Resetting Your Configuration](#resetting-your-configuration)
- [Oh My Pi (OMP)](#oh-my-pi-omp)
  - [OMP Role Pool and Model Cycling](#omp-role-pool-and-model-cycling)
  - [Live Configuration and Recapture](#live-configuration-and-recapture)
  - [Ignored Runtime and Secret Paths](#ignored-runtime-and-secret-paths)
  - [Extensions and Provider Overrides](#extensions-and-provider-overrides)
- [OpenCode](#opencode)
  - [Custom Providers](#custom-providers)
- [Tmux Plugins](#tmux-plugins)
- [Tmux Keybindings](#tmux-keybindings)
- [Daily Editing](#daily-editing)
- [Typical Daily Workflow](#typical-daily-workflow)
- [Reverting an Applied Modification](#reverting-an-applied-modification)
- [Source vs. Target Files](#source-vs-target-files)
- [Troubleshooting](#troubleshooting)
- [Updating](#updating)
- [Documentation Index](#documentation-index)
- [Planned](#planned)
- [Note](#note)

## Specifications

- **Terminal**: [WezTerm](https://wezterm.org/)
- **Operating System**: Fedora (via [WSL2](https://learn.microsoft.com/en-us/windows/wsl/))
- **Shell**: [Zsh](https://www.zsh.org/) with the [Oh My Zsh framework](https://ohmyz.sh/) and the [Starship prompt](https://starship.rs/)
- **Multiplexer**: [Tmux](https://tmux.app/)
- **Code Editor**: [Neovim](https://neovim.io/) with the [LazyVim distribution](https://www.lazyvim.org/)
- **AI Agent Harnesses**: [OpenCode CLI](https://opencode.ai/) and Oh My Pi (OMP)
- **Dotfiles Manager**: [chezmoi](https://www.chezmoi.io/)

## Prerequisites

Install these components in a fresh environment before applying this repository:

1. [chezmoi](https://www.chezmoi.io/) — manages and renders the dotfiles.
2. Zsh, Oh My Zsh, and Starship — shell environment and prompt.
3. Tmux and [TPM](https://github.com/tmux-plugins/tpm) — terminal multiplexer and its plugin manager. Clone TPM once to `~/.tmux/plugins/tpm`; see [Tmux Plugins](#tmux-plugins).
4. Neovim with LazyVim — editor configuration.
5. WezTerm and the GeistMono Nerd Font — terminal emulator and font.
6. [Bun](https://bun.sh/) — required to install and run OMP. `dot_zshrc` adds `$HOME/.bun/bin` to `PATH` and exports `BUN_INSTALL=$HOME/.bun`.
7. OpenCode — separates configuration for the `opencode` CLI.
8. Eclipse JDT Language Server — either downloaded automatically by the init workflow (`jdtls_auto=true`, default) or pointed to by a local clone (`jdtls_auto=false`, requires `jdtls_path`). See [Configuration](#configuration).

## Getting Started

```sh
chezmoi init --apply <your-repo-url>
```

This performs the initial setup:

1. Clones this repository to `~/.local/share/chezmoi`.
2. Renders `.chezmoi.toml.tmpl` to `~/.config/chezmoi/chezmoi.toml`, prompting for the values documented under [Configuration](#configuration).
3. Applies all managed files, including templated targets such as `~/.config/opencode/opencode.jsonc`, `~/.config/opencode/cli.json`, `~/.omp/agent/config.yml`, `~/.omp/agent/models.yml`, and `~/.config/nvim/ftplugin/java.lua`.
4. When `jdtls_auto=true`, `run_once_install-jdtls.sh.tmpl` renders a script that downloads the JDT language server release into `~/.local/share/jdtls/current`.

After applying, open a new shell (or run `exec zsh`) so that `$HOME/.bun/bin` is on `PATH` and `omp` resolves.

To change answers after initialization:

```sh
chezmoi edit-config   # opens ~/.config/chezmoi/chezmoi.toml in nvim
chezmoi apply         # re-render and apply all templates
```

The generated configuration also enables auto-apply for `chezmoi edit` via `[edit]` settings (`command = "nvim"`, `apply = true`, `watch = true`), so saving in that editor applies the change immediately.

## Configuration

Machine-specific answers live in `~/.config/chezmoi/chezmoi.toml` (`[data]` section) and are prompted by `.chezmoi.toml.tmpl` during `chezmoi init`. `.chezmoi.toml.example` is a non-read reference showing the same keys and blank semantics; chezmoi does not load it.

### Configuration Keys

All model fields default to blank unless noted. `jdtls_auto` defaults to `true`.

| Key | Prompt / default | Consumed by |
| --- | --- | --- |
| `opencode_model` | Default OpenCode model (blank by default) | Global `model` in `opencode.jsonc` and inherited default for the `plan` and `build` agents |
| `opencode_model_plan` | Optional `plan` agent override (blank) | `agents.plan.model`; blank inherits `opencode_model` |
| `opencode_model_build` | Optional `build` agent override (blank) | `agents.build.model`; blank inherits `opencode_model` |
| `omp_model_default` | Default OMP model (blank) | OMP roles `default` and `Standard` |
| `omp_model_slow` | Slow/plan OMP model (blank) | OMP roles `slow` and `Heavy` |
| `omp_model_smol` | Fast/lightweight OMP model (blank) | OMP roles `smol` and `Light` (titles, commits, memory, tiny tasks, etc.) |
| `omp_model_design` | Design OMP model (blank) | OMP role `Design` |
| `omp_model_review` | Review OMP model (blank) | OMP role `Review` |
| `omp_default_model_fallback` | Default role retry fallback (blank) | `retry.fallbackChains.default`; blank renders an empty chain `[]` |
| `omp_slow_model_fallback` | Slow role retry fallback (blank) | `retry.fallbackChains.slow`; blank renders `[]` |
| `omp_smol_model_fallback` | Fast role retry fallback (blank) | `retry.fallbackChains.smol`; blank renders `[]` |
| `jdtls_auto` | Boolean prompt `[Y/n]`, default `true` | Selects automatic or manual JDTLS handling |
| `jdtls_path` | Absolute path to an `eclipse.jdt.ls` clone | Only prompted when `jdtls_auto=false`; required, and an empty value aborts `chezmoi init` |

When `jdtls_auto=true`, the template writes `jdtls_mode = "auto"` and `jdtls_path = "~/.local/share/jdtls/current"`, and `run_once_install-jdtls.sh.tmpl` installs the release on apply. When `jdtls_auto=false`, it writes `jdtls_mode = "manual"` and prompts for `jdtls_path`; the Java ftplugin uses that path.

### Model Selectors

Model values use the form `provider/model-id`, optionally followed by `:thinking` to pin a reasoning level. Supported thinking levels depend on the model; the accepted set is `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, and `auto`.

Current examples from this machine:

- `commandcode/deepseek/deepseek-v4.1-flash:low`
- `commandcode/deepseek/deepseek-v4.1-flash:high`
- `commandcode/moonshotai/Kimi-K3.1-Pro`
- `commandcode/minimax/minimax-m4`
- `commandcode/subquadratic/subq-savant-1.5`

OpenCode uses the same `provider/model-id` form, for example `commandcode/deepseek/deepseek-v4.1-flash`.

### Blank Values and the `unset` Sentinel

Blank model values are deliberate, not silently replaced with a fallback:

- Blank `opencode_model` renders the literal string `unset` in `opencode.jsonc` and as the inherited default for the `plan` and `build` agents. Blank per-agent overrides inherit that value.
- Blank `omp_model_*` values render `unset` in `modelRoles` for the corresponding OMP roles.
- Blank OMP fallback values render empty retry chains (`[]`) for those roles.

An `unset` role is skipped when cycling models with `Ctrl+P`. Directly selecting such a role (for example with `@Role` or the model picker) surfaces a "Model ... not found" error rather than silently picking another model. An `unset` `default` at OMP startup falls back to an automatically chosen available model.

### Resetting Your Configuration

The prompts use `promptStringOnce` and `promptBoolOnce`. `chezmoi init` re-asks only keys that are missing from `~/.config/chezmoi/chezmoi.toml`; existing answers are left untouched.

- **Re-prompt everything (full reset):**

  ```sh
  rm "${XDG_CONFIG_HOME:-$HOME/.config}/chezmoi/chezmoi.toml"
  chezmoi init
  ```

- **Re-prompt one value:** open `chezmoi edit-config`, delete that key's line from the `[data]` section, save, then run:

  ```sh
  chezmoi init
  ```

  Only the missing key is prompted again.

- **`jdtls_path` is required in manual mode.** If it is empty, `chezmoi init` aborts with `jdtls_path cannot be empty`; rerun `chezmoi init` and provide a path.

## Oh My Pi (OMP)

Oh My Pi is installed as a Bun global binary at `$HOME/.bun/bin/omp`. The shell must be restarted or re-sourced after applying this repository before `omp` is found.

Managed OMP paths:

| Target | Source |
| --- | --- |
| `~/.omp/agent/config.yml` | `dot_omp/private_agent/private_config.yml.tmpl` |
| `~/.omp/agent/models.yml` | `dot_omp/private_agent/private_models.yml` |
| `~/.omp/agent/extensions/` | `dot_omp/private_agent/private_extensions/` |
| `~/.omp/agent/themes/` | `dot_omp/private_agent/private_themes/` |

### OMP Role Pool and Model Cycling

OMP `modelRoles` contains lowercase role aliases plus a title-case user-facing pool. Current mappings generated from the configuration:

| Pool role | Alias | Configured model |
| --- | --- | --- |
| `Standard` | `default` | `commandcode/deepseek/deepseek-v4.1-flash:high` (`omp_model_default`) |
| `Heavy` | `slow` | `commandcode/moonshotai/Kimi-K3.1-Pro` (`omp_model_slow`) |
| `Light` | `smol` | `commandcode/deepseek/deepseek-v4.1-flash:low` (`omp_model_smol`) |
| `Design` | — | `commandcode/minimax/minimax-m4` (`omp_model_design`) |
| `Review` | — | `commandcode/subquadratic/subq-savant-1.5` (`omp_model_review`) |

`cycleOrder` is `[Light, Standard, Heavy, Design, Review]`. `Ctrl+P` cycles the configured role models in that order and changes only the current session model.

Keep the lowercase aliases populated even though cycling uses the title-case pool: OMP and agent definitions still resolve them internally. `@smol` is used by the custom smol agent and built-in roles such as titles, commits, memory, and tiny tasks; `@slow` is used by reviewer/advisor roles.

Role resolution behavior:

- Roles that resolve to no model, including `unset`, are silently skipped by `Ctrl+P` cycling.
- Direct use of an unset or invalid role (`@Role` or the model picker) reports `Model ... not found`.
- If `default` is unset at startup, OMP falls back to an automatically selected available model.

Quick verification commands:

```sh
omp config get modelRoles
omp config get cycleOrder
omp models list
```

### Live Configuration and Recapture

`~/.omp/agent/config.yml` is a live file: OMP rewrites it whenever a setting changes from `/settings`, `omp config set`, or a keybind toggle. The tracked template is only a snapshot.

After changing OMP settings in-app, capture the current file and commit it:

```sh
chezmoi add ~/.omp/agent/config.yml
git -C ~/.local/share/chezmoi commit -am "feat(omp): <what changed>"
```

Do **not** run `chezmoi add ~/.omp` recursively. That directory contains session transcripts, databases, caches, logs, and credentials that must not enter git.

### Ignored Runtime and Secret Paths

`.chezmoiignore` excludes runtime state and credentials from management, using target paths:

- `~/.omp/agent/sessions/`, `terminal-sessions/`, `cache/`, `predict/`, `logs/`, `managed-skills/`
- `*.db`, `*.db-wal`, `*.db-shm`, `last-changelog-version` under `~/.omp/agent/`
- `~/.omp/agent/secrets.yml`, `secret-placeholder.key`, `auth.json`, `credentials.json`
- `~/.omp/cache/`, `logs/`, `run/`, `blobs/`, `stats.db*`

### Extensions and Provider Overrides

OMP extensions live in `dot_omp/private_agent/private_extensions/` and render to `~/.omp/agent/extensions/`. They load once per process at startup. See [`docs/omp/extensions/README.md`](./docs/omp/extensions/README.md) for the documented extensions (`commandcode.ts` / `/cmd`, `yolo.ts` / `/yolo`) and persistence behavior.

`dot_omp/private_agent/private_models.yml` renders `~/.omp/agent/models.yml`. It overrides the Command Code provider routing for `zai-org/GLM-5.3` and `moonshotai/Kimi-K3.1-Pro` to use `openai-completions` (chat/completions), because OMP's bundled `/responses` route rejects them. Keep these overrides until the OMP catalog routes those model IDs correctly.

## OpenCode

OpenCode configuration is rendered from `dot_config/opencode/opencode.jsonc.tmpl` to `~/.config/opencode/opencode.jsonc`. The `plan` agent is the default new-session agent. Blank `opencode_model` renders the `unset` sentinel; `opencode_model_plan` and `opencode_model_build` inherit it when blank. Built-in sub-agents are left untouched, and the configuration includes explicit permission guardrails and allowlists.

### Custom Providers

OpenCode V2 is configured with custom **Command Code** providers (`command-code`, `command-code-non-zdr`, `command-code-free`) that aggregate the model catalog. Provider and model definitions are supplied by the `opencode-cmd-provider` plugin, alongside the `cc-safety-net` plugin; model metadata (cost, limits, capabilities, and reasoning-effort variants) comes from [models.dev](https://models.dev). The provider details — request headers, ZDR behavior, and setup — are documented in [`docs/opencode/providers/commandcode.md`](./docs/opencode/providers/commandcode.md).

## Tmux Plugins

Tmux plugin checkouts are ignored at the target via `.chezmoiignore` (`.tmux/plugins/**`). `dot_tmux.conf` loads TPM from `~/.tmux/plugins/tpm/tpm`, and `tmux-resurrect` and `tmux-sensible` provide the plugins used by the keybindings below.

On a fresh machine, clone TPM once and install plugins manually:

```sh
git clone https://github.com/tmux-plugins/tpm ~/.tmux/plugins/tpm
```

Then start tmux and press `prefix + I` to install the plugins declared in `dot_tmux.conf`. If you later add a plugin, run `prefix + I` again.

## Tmux Keybindings

`<prefix>` is `C-b` (Ctrl-b) by default. The custom binds below are defined in `dot_tmux.conf`; the rest are provided by `tmux-sensible` and `tmux-resurrect`.

| Key | Action | Defined by |
| --- | --- | --- |
| `prefix + c` | New window **after** the current one (`new-window -a`) | custom |
| `prefix + C` | New window **before** the current one (`new-window -b`) | custom |
| `prefix + b` | Jump to the **last** (previously active) window (`last-window`) | custom |
| `prefix + <` / `prefix + >` | Move current window left / right, **keeping focus** on it | custom |
| `prefix + &` | Kill the current window (with confirmation) | custom |
| `prefix + K` | Kill the entire tmux server (with confirmation) | custom |
| `prefix + X` | Kill the current session (with confirmation) | custom |
| `prefix + R` | Reload the tmux config | tmux-sensible |
| `prefix + C-p` / `prefix + C-n` | Previous / next window | tmux-sensible |
| `prefix + Ctrl-s` / `prefix + Ctrl-r` | Save / restore the session | tmux-resurrect |

## Daily Editing

There are two auto-applying editing paths; both apply on save with no manual `chezmoi apply`:

- `chezmoi edit <file>` — opens the source file in Neovim and auto-applies on every save (configured via `[edit] apply=true watch=true`). Recommended.
- `nvim ~/.local/share/chezmoi/...` — a Neovim `BufWritePost` autocmd runs `chezmoi apply` in the background whenever a file under the source directory is saved.

Use `chezmoi diff` to inspect differences between source and target.

## Typical Daily Workflow

A day-to-day flow using this setup:

1. **Start a session.** Launch Tmux, e.g. `tmux new -s work` (or just `tmux`).
2. **Open Neovim.** Inside the first window run `nvim` to begin editing.
3. **Open new windows.** Split work across windows with `prefix + c` (after) or `prefix + C` (before).
4. **Organize windows.** Reorder them with `prefix + <` / `prefix + >`.
5. **Run Tmux commands.** From inside Tmux open the command prompt with `prefix + :`, or run tmux commands directly from the shell.
6. **Save the session.** Persist the layout with `prefix + Ctrl-s` (tmux-resurrect).
7. **Detach or kill.** Leave with `prefix + d` (detach) or tear everything down with `prefix + K` (kill server).
8. **Restore later.** After a restart, `prefix + Ctrl-r` brings the saved session back. Config edits reload instantly via `prefix + R` or `chezmoi apply`.

## Reverting an Applied Modification

Auto-apply means saving a source file immediately updates its target (for example `~/.zshrc`). If you revert the source with git (for example `git restore dot_zshrc` inside `~/.local/share/chezmoi`), the target still holds the unwanted version until you apply again:

```sh
chezmoi diff     # shows target differs from the reverted blueprint
chezmoi apply    # overwrites the target with the reverted blueprint
```

`chezmoi apply` always makes the target match the source.

If a target was edited directly and no longer matches what chezmoi expects, `chezmoi apply` refuses to overwrite it unless forced. Use `chezmoi apply --force` after confirming the target edit is disposable.

## Source vs. Target Files

The files in `~/.local/share/chezmoi` are the source of truth; files under `~` are rendered targets.

- Never edit target files directly. Edits are overwritten on the next `chezmoi apply` and are lost from the source repository.
- Edit source files instead: `dot_` prefixes map to a leading dot in the target (for example `dot_zshrc` → `~/.zshrc`), and `.tmpl` suffixes mark chezmoi templates (for example `dot_config/opencode/opencode.jsonc.tmpl` → `~/.config/opencode/opencode.jsonc`).
- Run `chezmoi apply` to render changes.
- For OMP in-app changes, recapture only the affected file (`chezmoi add ~/.omp/agent/config.yml`), never the whole tree.

## Troubleshooting

- **OMP settings do not stick in the repository:** `~/.omp/agent/config.yml` is rewritten live. Re-capture it with `chezmoi add ~/.omp/agent/config.yml` and commit after changing settings in-app.
- **Secrets or session files appear untracked by design:** never run `chezmoi add ~/.omp` recursively; `.chezmoiignore` excludes runtime state and credential files.
- **OMP reports "Model ... not found" or `Ctrl+P` skips a role:** the selector may be blank (`unset`) or invalid, or the role may resolve to no model. Check `omp config get modelRoles` and `omp config get cycleOrder`; populate the configured roles in `chezmoi edit-config`, then `chezmoi apply`.
- **Lowercase OMP roles are emptied:** keep `default`, `slow`, and `smol` populated even if you use the title-case pool; internal agent definitions still resolve `@smol` and `@slow`.
- **`jdtls` is missing or Java tooling warns:** JDTLS support is Linux-only; `dot_config/nvim/ftplugin/java.lua.tmpl` uses `config_linux` and warns when `jdtls_path` is unset or missing. Set `jdtls_auto=true` to download into `~/.local/share/jdtls/current`, or set `jdtls_auto=false` and provide a valid `jdtls_path`.
- **`chezmoi init` aborts with `jdtls_path cannot be empty`:** in manual mode the path is required; rerun `chezmoi init` and enter a path.
- **`chezmoi apply` refuses to update a target:** the target was modified outside chezmoi; verify the change is disposable and run `chezmoi apply --force`.
- **`omp` command not found after apply:** open a new shell or run `exec zsh`; `dot_zshrc` adds `$HOME/.bun/bin` to `PATH` and exports `BUN_INSTALL`.
- **A Command Code model fails with an endpoint error in OMP:** provider routing lives in `dot_omp/private_agent/private_models.yml`; the `openai-completions` overrides for GLM-5.3 and Kimi-K3.1-Pro work around `/responses` rejections.
- **Provider documentation location:** OpenCode provider docs live under `docs/opencode/providers/commandcode.md`.

## Updating

```sh
chezmoi update --apply     # pull latest repo + apply
```

## Documentation Index

- [OMP extensions](./docs/omp/extensions/README.md)
  - [Command Code extension (`/cmd`)](./docs/omp/extensions/commandcode.md)
  - [Yolo extension (`/yolo`)](./docs/omp/extensions/yolo.md)
- [OMP Moondust theme](./docs/omp/themes/moondust.md)
- [General Moondust theme notes](./docs/themes/moondust.md)
- [OpenCode Command Code provider](./docs/opencode/providers/commandcode.md)
- [OpenCode status line plugin](./docs/opencode/plugins/opencode-status-line.md)
- [Tmux Moondust theme](./docs/tmux/themes/moondust.md)
- [Zsh Moondust theme](./docs/zsh/themes/moondust.md)
- [WezTerm Moondust theme](./docs/wezterm/themes/moondust.md)
- [Neovim Moondust theme](./docs/neovim/themes/moondust.md)
- [Bat Moondust theme](./docs/bat/themes/moondust.md)
- [Neovim configuration](./dot_config/nvim/README.md)
- [Repository agent guidelines](./AGENTS.md)

## Planned

- Add a minimal script to automate resetting the chezmoi configuration values (currently done manually via `rm` + `chezmoi init`, or by deleting a single key in `chezmoi edit-config`).

## Note

JDTLS support is Linux-only; `dot_config/nvim/ftplugin/java.lua.tmpl` hardcodes `config_linux` for [eclipse.jdt.ls](https://projects.eclipse.org/projects/eclipse.jdt.ls).
