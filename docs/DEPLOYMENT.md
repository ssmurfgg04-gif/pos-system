# Deployment & Release — LedgerPOS

How a release goes from source to customers' tills, and how the fleet
cloud is operated. Anchored to the repo as of commit `b4d4426` or later.

## Channels (what lives where)

| Artifact | Home | Notes |
|---|---|---|
| Installer binaries (exe/zip/tar.xz) | Supabase Storage, public folder `downloads/v<version>/` | what tills and the website download, no sign-in; the 3 newest versions, plus the one tills are offered. Every version also stays on the private repo's GitHub releases. The repo itself holds no binaries |
| Landing page + demo + portal | Netlify (`creativeconceptspos.netlify.app`) | links to the download folder; ships checksums.txt + manifest.json |
| Update manifest | cloud `app_config` (`update_manifest_*`) | **ed25519-signed** (`update_manifest_sig`) |
| Buni/Paystack secrets | Supabase Edge Function secrets | never in the binary or repo |
| Fleet sync + vault | Supabase `ledgerpos-backups` (eu-west-1) | `sync_*` RPCs, device registry, app_config |

## Cutting a release

**The release train is automated: pushing a tag `v*` builds, signs, and
publishes.** `.github/workflows/release.yml` cross-compiles every
installer from the tagged commit (the artifact can never be older than
the source), signs the OTA manifest with the `OTA_SIGNING_KEY` repo
secret, verifies the signature + hashes independently, puts the
installers in the public download folder and downloads each one again
without a sign-in to compare it, publishes the
GitHub Release (installers + `checksums.txt` + `ota-assets.json` +
`ota-manifest.sig`), commits the regenerated `downloads/manifest.json`
and `downloads/checksums.txt` back to `main`, and prints the fleet SQL
in the job summary. `workflow_dispatch` runs the same pipeline in dry
run (build + sign + verify, publishes nothing) — rehearse with it.

What the operator still does by hand:

1. **Bump the version + tag**: merge to `main` (CI gates: vet, sqlite
   suite, postgres migration chain, vitest, site build), then
   `git tag v1.4.0 && git push origin v1.4.0`.
2. **Publish the manifest to the fleet**: copy `ota-assets.json` and
   `ota-manifest.sig` from the release VERBATIM into the `app_config`
   rows (the job summary shows the SQL template):

   ```sql
   begin;
   select public.upsert_app_config('update_manifest_tag', 'v1.4.0', false);
   select public.upsert_app_config('update_manifest_notes', '<release notes>', false);
   select public.upsert_app_config('update_manifest_assets',
          '<contents of ota-assets.json>', false);
   select public.upsert_app_config('update_manifest_sig',
          '<contents of ota-manifest.sig>', false);
   commit;
   ```

   The signature covers the exact stored bytes — never re-serialize the
   assets JSON. Tills refuse unsigned/tampered manifests for auto-OTA
   (up to v1.19 they then ask GitHub, which answers "not found" now that
   the repo is private) — a release without a signature simply doesn't
   auto-propagate; it can't break anyone.
   Tills re-check at boot and every 6h; installs wait for a quiet till
   (`HasUnfinishedWork` — money in flight or a live sale blocks it).

### The download folder

The repo is private, so its GitHub releases need a sign-in. Installers are
served from the public Supabase Storage bucket `downloads`
(`db/deploy-v1190-downloads.sql`). Nobody can list it or write to it with
the public key. The `release-files` server function hands out upload
addresses, and only to this repository's `release.yml` and
`rehost-release.yml` runs on `main` or a version tag: it checks GitHub's own
identity token for the run, so there is no key to store or rotate. A file
that is there can't be replaced.

- **Offer an older version again** (or re-sign one for a new address): run
  the "Re-host a release" workflow with its number, then publish
  `ota-assets-hosted.json` and `ota-manifest-hosted.sig` from that GitHub
  release as the manifest rows above.
- **Limits:** Supabase's free plan allows 5 GB of downloads a month, about
  350 installers, and 1 GB of files. Past the first, Supabase can slow or
  pause the whole project, tills' sharing included, so watch Usage in the
  Supabase dashboard if the website gets busy.
- **If the repository is ever re-created or moved to another owner,** update
  the two numbers in `supabase/functions/_shared/github_oidc.ts` and deploy
  the function again.

### Build minutes

A private repo on GitHub's free plan gets 2,000 build minutes a month
(Windows minutes count double) and 500 MB of stored build files. When the
minutes run out, checks and releases stop until the 1st. December 2026 used
about 1,980. So Windows printing is tested only when printing code changes, the
Android build runs on tags or by hand, documentation-only pull requests run no
tests, and browser-test files are kept only when a test fails.

### OTA signing key

- The ed25519 **private** key lives in the repo secret
  `OTA_SIGNING_KEY` (base64, 64 bytes `seed||pub`) so CI signs every
  release; the **public** half is compiled into the fleet binary
  (`internal/update/signing.go` `embeddedSigningPubKey`) and is what
  tills actually trust. Keep an offline copy of the private key in the
  owner's password manager — GitHub Secrets are recoverable only by
  admins, and a lost key means re-rotating the whole fleet.
- The repo secret `RELEASES_TOKEN` (a PAT with `contents:write`) backs
  the manifest-sync commit, so that CI also runs on it. Without it, or if it
  can't reach the private repo, the workflow pushes with its own token:
  Netlify still builds the site, only that CI run is missing.
- **Consistency guard**: the release workflow refuses to sign if the
  secret's public half does not match `embeddedSigningPubKey` (a
  half-done rotation fails in CI, not on 500 tills).
- **Rotation runbook** (compromise, or planned):
  1. `go run scripts/sign_manifest.go keygen`
  2. Update the `OTA_SIGNING_KEY` repo secret with the new private key.
  3. Replace `embeddedSigningPubKey` in `internal/update/signing.go`
     with the new public key and ship it as a release. That release is
     the cutover: tills only trust keys compiled into them, so the new
     key is trusted only after tills install that release.
  4. Until rollout completes, publish manifests signed with the OLD key
     (tills that have not updated yet still enforce the old key). After
     rollout, the old key is dead — treat it as burned.

### Manual fallback (no CI)

`scripts/package_desktop.py` + `scripts/create_release.py` +
`LEDGERPOS_UPDATE_PRIV_KEY=… go run scripts/sign_manifest.go signfile`
still work from a dev box (see git history of this file for the old
step-by-step). CI is the supported path; the fallback is for outages.

## Cloud operations (ledgerpos-backups)

`release-files` is deployed with "verify JWT" off, because it checks GitHub's
token itself.

**Edge functions** (deploy via Management API `POST/PATCH
/v1/projects/<live project id>/functions`, body = the `index.ts`
source): `buni-stkpush`, `buni-callback` (public + token),
`paystack-init`, `paystack-charge`, `paystack-verify`,
`paystack-webhook` (public + HMAC). Sources are tracked in
`supabase/functions/`.

**Secrets** (Management API `POST /v1/projects/{ref}/secrets`):
`BUNI_CONSUMER_KEY`, `BUNI_CONSUMER_SECRET`, `BUNI_TILL` (7853959),
`BUNI_CALLBACK_TOKEN`, `BUNI_CALLBACK_URL` (the buni-callback URL with
`?token=`), `PAYSTACK_SECRET_KEY`. Rotation is a secrets call — tills
notice on their next payment, no redeploy.

**Rolling out Buni to a shop**: insert `app_config` row
`buni_via_cloud = true`. Tills adopt at boot or within 6h; the local
`buni_enabled` setting is the kill-switch. See docs/PAYMENTS.md.

**Device lifecycle**: approve/revoke via `sync_approve_device` or the
owner portal. Revocation cuts sync + vault + payment proxying for that
device immediately (every RPC re-validates).

## History & repo hygiene

The repo was history-purged (git-filter-repo, forced 2026-10-22): build
artifacts and committed installers are gone from every commit; HEAD is
content-identical to the pre-rewrite HEAD. **Collaborators must
re-clone** (old clones reference dead objects and will push stale
history back if not careful). The gitignore covers `posapp`,
`rsrc_windows_*.syso`, `frontend/dist` — keep it that way.

## GitHub's free allowance

In a private repository every check costs from the account's allowance,
which all its private repositories share: on GitHub Free $12 of machine time a
month, about 2,000 minutes on Linux ($0.006 each; Windows $0.010), and 500 MB
of stored run files. Each job is rounded up to a whole minute. With no payment
method GitHub refuses new jobs once it is used up, until the next billing month.
In a public repository all of this is free.

What keeps the use down:

- A merge that holds exactly what its pull request passed with isn't tested
  again on main (`.github/already-tested.sh`).
- A pull request opens every screen once. The look-over in every size, with
  pictures, runs by hand (E2E audit workflow) or on an `e2e/` branch.
- Go tests share one ready-made database (`internal/dbtest`).
- Windows printing, the cloud checks and the Android build run only when
  something they cover changes, or by hand.
- Pushing a branch many times costs a full round each time: finish first.

## Netlify

The free plan has 300 credits a month and a production deploy uses about 15,
so put `[skip netlify]` in a merge that doesn't change the website.
`netlify.toml` also skips commits that touch nothing the site is made from.

The repository is private. On the free plan Netlify then builds only commits
by a member of the Netlify team, so merge pull requests as the owner.
`/downloads/build.txt` on the live site names the commit it was built from.

Build: base `frontend`, command `python3 ../scripts/netlify_build.py`,
publish `dist`, `NODE_VERSION=24` (aligned with CI). The deploy job in
CI also VERIFIES the live site serves this commit's checksums.txt — a
stale site fails the build instead of silently shipping old links.
Zero-secrets fallback: `python3 scripts/build_site.py` then drag
`build/netlify-site/` onto app.netlify.com.

## Rollbacks

- **App, tills that have not updated yet**: put the previous release's
  `update_manifest_*` rows back (`ota-assets-hosted.json` and
  `ota-manifest-hosted.sig` for 1.18.0 and 1.19.0, `ota-assets.json` and
  `ota-manifest.sig` for later ones, verbatim, so the signature still holds). They stop
  being offered the bad release.
- **App, tills that already updated**: the manifest can't take them back,
  because a till only installs a version newer than its own. Use Settings →
  System → Undo last update on that till, or ship a fixed release with a
  higher number. An update whose database step fails puts the previous
  version back by itself (Windows).
- **Cloud config**: `app_config` rows are versioned by `updated_at`;
  re-set the previous values (and re-sign if manifest rows moved).
- **Edge functions**: redeploy the previous `index.ts` from git history
  (functions sources are tracked in-repo).
