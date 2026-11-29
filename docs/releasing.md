# Releasing axn-term

Releases are built and published by `.github/workflows/release.yml` on
GitHub-hosted runners. A push to the **`release`** branch publishes GitHub
Release `v<version>` with:

- the changelog, generated from Conventional Commits since the previous
  `v*` tag (`cliff.toml`, git-cliff);
- installers for every desktop platform;
- `SHA256SUMS.txt` and a build-provenance attestation for every file.

## Cutting a release

1. On a branch off `main`, bump the version. It must be new and valid SemVer:

   ```bash
   pnpm release:bump 0.2.0      # tauri.conf.json, both package.json, Cargo.toml, Cargo.lock
   ```

   `tauri.conf.json` is the source of truth. `pnpm release:check` verifies
   that all manifests agree.
2. Merge that to `main` with the usual PR.
3. Open a PR from `main` to `release` and merge it. The push to `release` starts
   the workflow.

The workflow runs these jobs in order:

| Job       | What it does                                                                                  |
| --------- | --------------------------------------------------------------------------------------------- |
| `prepare` | Validates the version and refuses if tag `v<version>` or a release of that name already exists |
| `tests`   | The full `test.yml` suite (frontend, .NET, Rust) — nothing builds unless it passes           |
| `build`   | One job per platform (below); installers uploaded as workflow artifacts                      |
| `publish` | Checksums + attestations → **draft** release → upload all assets → publish (creates the tag) |

The release only becomes public after every platform has built and every
asset has uploaded. A failure anywhere leaves no tag and no release; a
failed upload deletes its draft. Fix the cause and push to `release` again
with the same version.

Versions with a prerelease identifier (`0.2.0-beta.1`) are published as
GitHub *pre-releases* and are never marked "latest". WiX only accepts
numeric prerelease identifiers, so for those versions Windows ships the NSIS
installer only.

## Platforms

| Platform              | Runner             | Assets                                    |
| --------------------- | ------------------ | ----------------------------------------- |
| macOS Apple Silicon   | `macos-14`         | `.dmg`, `.app.tar.gz`                     |
| macOS Intel           | `macos-15-intel`   | `.dmg`, `.app.tar.gz`                     |
| Linux x64             | `ubuntu-22.04`     | `.deb`, `.rpm`, `.AppImage`               |
| Linux arm64           | `ubuntu-22.04-arm` | `.deb`, `.rpm`, `.AppImage`               |
| Windows x64           | `windows-latest`   | `.setup.exe` (NSIS), `.msi`               |

Assets are named `axn-term_<version>_<os>_<arch>.<ext>`
(`build/scripts/collect-release-assets.mjs`). Linux builds on 22.04 so the
binaries need only an older glibc.

## Dry runs

*Actions → release → Run workflow*, with **Publish** unticked, on any
branch. It runs the tests and every platform build and keeps the installers
on the run for 14 days. It creates no tag and no release. Ticking
**Publish** is only allowed on `release`.

Preview the notes locally: `git cliff --unreleased --tag v0.2.0`.

## Signing

### macOS

Without secrets the app is signed **ad hoc**. It runs, but Gatekeeper warns
on first open and Local Network grants don't survive updates (see
[macos-packaging.md](macos-packaging.md)). The job summary shows a warning.
For Developer ID signing and notarization, add these repository (or
`release` environment) secrets:

| Secret                       | Value                                                        |
| ---------------------------- | ------------------------------------------------------------ |
| `APPLE_CERTIFICATE`          | base64 of the *Developer ID Application* `.p12`              |
| `APPLE_CERTIFICATE_PASSWORD` | its export password                                          |
| `APPLE_SIGNING_IDENTITY`     | `Developer ID Application: <Name> (TEAMID)`                  |
| `APPLE_API_KEY`              | App Store Connect API key ID                                 |
| `APPLE_API_ISSUER`           | its issuer ID                                                |
| `APPLE_API_KEY_CONTENT`      | contents of `AuthKey_<id>.p8`                                |

With the certificate secrets set, the Tauri bundler imports the
certificate into a temporary keychain and signs the app. With the API key
secrets also set, it notarizes and staples the `.app`, and the workflow
signs, notarizes and staples the `.dmg`. Signing without the API key
secrets gives a signed but un-notarized build, flagged with a warning.

### Windows

Not signed yet, so SmartScreen warns on first run. Authenticode signing is
a follow-up once a certificate exists.

## Protecting the flow

Recommended repository settings:

- **Branch protection on `release`**: require a PR and the `tests` checks, and
  block force pushes. Only merges from `main` should reach it.
- **Tag protection (ruleset) on `v*`**: only the workflow (GitHub Actions)
  creates release tags.
- **Environment `release`**: the publish job runs in it. Add required
  reviewers to make publishing a manual approval, and scope the signing
  secrets to it.

## Verifying a download

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
gh attestation verify axn-term_0.2.0_linux_x86_64.AppImage -R astropiano/axn-term
```
