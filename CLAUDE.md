## What this repo is

A personal automation repo with no application code and no local build/test system. It builds tools from source inside containerized environments via GitHub Actions, publishes the results as images to `docker.io/nqminhuit/*`, and the owner later pulls an image with **podman** (not docker) and copies the binary out to the local machine. All work happens in `.github/workflows/` and `containers/`.

The exceptions are three browser extensions, plain JavaScript with no build, each with node tests and a workflow that tests every change and, on master, releases `<name>-v<manifest version>` with `<name>.zip` once per version (the shared `release-extension.yml`, which zips the whole folder except tests and the top-level `README.md`):

- `vtelex/`: Vietnamese telex typing. Tests: `node --test vtelex/telex.test.js vtelex/macros.test.js`, plus `vtelex/e2e.test.mjs`, which loads it into headless Chrome. See `vtelex/README.md`.
- `bcoin/`: inline FIM suggestions in textareas and rich editors from a local llama.cpp server, the browser sibling of ecoin. Tests: `node --test bcoin/infill.test.js bcoin/settings.test.js`, plus `bcoin/e2e.test.mjs` (bcoin and vtelex against a fake `/infill`). See `bcoin/README.md`.
- `cim/`: GitHub Actions monitoring and dispatch across account profiles. Tests: `node --test cim/*.test.cjs`, plus `cim/e2e.test.mjs`, which mocks GitHub in headless Chrome. See `cim/README.md`.

The browser e2e suites share `test/chrome.mjs` (Chrome launch and CDP helpers); it sits outside the extension folders, so release zips never ship it.

## Commands

The containerized tools have no local lint or tests; they are built by manually dispatched workflows (the extensions' node tests above do run locally):

```sh
# Trigger a build (all tool workflows are workflow_dispatch with version inputs)
gh workflow run tmux.yml -f version=3.7c -f debian_version=13

# Test a Containerfile locally before pushing
podman build --build-arg DEBIAN_VERSION=13 --build-arg VERSION=<git-tag> \
  -f containers/Containerfile-<name> -t <name>:<version>

# The base image takes the OS, its version and the gcc version (12 on Debian 12, otherwise 14)
podman build --build-arg OS=debian --build-arg VERSION=13 --build-arg GCC_VERSION=14 \
  -f containers/Containerfile-base -t debian-base:13

# Extract a binary from a published image (the end-use pattern)
cid=$(podman create docker.io/nqminhuit/<name>:<version> /bin/true)
podman cp "$cid:/" <dest>
```

## Architecture

**Container build pipeline** (the core pattern):
1. `containers/Containerfile-base` defines the fat build environment for both Debian and Ubuntu (build-essential, gcc, autotools, cmake, rustup, and the dev libraries every tool needs). Built by `debian-base-image.yml` / `ubuntu-base-image.yml`, both of which also rebuild weekly on cron with `--no-cache`, and pushed as `nqminhuit/debian-base:<version>` / `nqminhuit/ubuntu-base:<version>`.
2. Each tool has a multi-stage `containers/Containerfile-<name>`: stage 0 starts `FROM docker.io/nqminhuit/debian-base:$DEBIAN_VERSION`, does `git clone --depth 1 -b $VERSION <upstream>` and compiles; the final stage is `FROM scratch` containing only the built binary. So published tool images are just binary carriers, not runnable environments.
3. `build-and-push-container.yml` is a reusable `workflow_call` workflow (inputs: `name`, `version`, and optional `debian_version`, `containerfile`, `extra_build_args`; secrets: `DOCKER_IO_USERNAME`/`DOCKER_IO_TOKEN`). It builds `containers/Containerfile-<name>` unless `containerfile` names another file in `containers/`. Tool workflows (`tmux.yml`, `ripgrep-container.yml`, `fd-container.yml`, `alacritty.yml`, `ffmpeg.yml`) and the two base image workflows are thin wrappers around it; when adding a new containerized tool, follow this wrapper pattern rather than writing podman steps inline.
4. Emacs is the exception: `emacs.yml` runs a matrix over OS bases (ubuntu 24.04/26.04, debian 13) × window systems (x11, wayland), building `Containerfile-emacs.base` first (clones emacs + tree-sitter) and then `Containerfile-emacs` (`WINDOW_SYSTEM` build arg) on top of the local `emacs-base` image, tagging as `<version>-<osbase>-<window_system>`. It installs to a `--prefix` and copies the whole install tree, not a single binary.

**Runner-native binary builds:** `ripgrep.yml` and `fd.yml` skip containers entirely — they check out the upstream repo directly on an `ubuntu-<version>` runner, `cargo build --release`, and upload the binary as a workflow artifact (`archive: false`).

**Book-video content and TTS workflows** have moved to [nqminhuit/effective-disco](https://github.com/nqminhuit/effective-disco). Reflections, chapters, OmniVoice/TTS workflows, and Pi authoring live there.

**`sd-cpu-probe.yml`:** reusable (`workflow_call`) CPU-only stable-diffusion.cpp RAM/speed probe on a 16 GB ubuntu-26.04 runner: the pinned sd.cpp commit is built from source and cached, pinned GGUF models are downloaded and sha-checked, and RAM, swap and timing are measured; the image goes to the bucket from a separate secrets-only job (URL never printed), and prompts come from a `prompt` input that is shown in public run logs, so keep them and their defaults SFW. Its two thin wrappers are `qwen-image-cpu.yml` (Qwen-Image 2.1 UC; default Q8_0 diffusion + Q4_K_M text encoder, mmap + VAE tiling) and `z-image-cpu.yml` (Z-Image-Turbo; default Q8_0 + Qwen3-4B Q8_0, 8 steps, 576x1024); both are dispatch-only and queued one run at a time, and they hold the model URLs and checksums.

**One-off utility workflows:** `oci-retry-create.yml` (cron every 4h; loops inside the job retrying OCI free-tier ARM instance creation every 5 min, alternating shapes, and disables itself via `GH_PAT` once the instance exists — comments are in Vietnamese), `seed.yml` (download a URL to an artifact), `conversations.yml` (Conversations Android APK).

## Conventions

- Version inputs are upstream git tags, passed verbatim to `git clone -b $VERSION`; keep each tool workflow's `default:` current when bumping versions.
- Images push to `docker.io/nqminhuit/` with `podman push --creds`; secrets used across workflows: `DOCKER_IO_USERNAME`, `DOCKER_IO_TOKEN`, `GH_PAT`, `SSH_PUBLIC_KEY`, and the `OCI_*` and `BUCKET_*` sets.
- Workflow artifacts consistently use `upload-artifact` with `archive: false` and `if-no-files-found: error`.
