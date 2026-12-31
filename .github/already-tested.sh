#!/usr/bin/env bash
# Says whether the commit on main holds exactly the files its pull request
# passed the named check with. Writes passed=true to the step's output, or
# nothing at all, which means: run the tests.
set -u
check=$1
# Pull requests can only use a build cache that main saved, so main runs the
# tests, and saves one, whenever there is none (new Go modules, or a week idle).
[ "${GO_CACHE_HIT:-true}" = true ] || { echo "No build cache on main yet: testing, to make one."; exit 0; }
repo=$GITHUB_REPOSITORY
head=$(gh api "repos/$repo/commits/$GITHUB_SHA/pulls" --jq 'map(select(.merged_at != null and .base.ref == "main"))[0].head.sha // empty') || exit 0
[ -n "$head" ] || { echo "No pull request for this commit: testing it."; exit 0; }
mine=$(git rev-parse "HEAD^{tree}")
theirs=$(gh api "repos/$repo/git/commits/$head" --jq .tree.sha) || exit 0
# When main had moved on, the merged files differ from the branch's own.
[ "$mine" = "$theirs" ] || { echo "The merge isn't what the pull request tested: testing it."; exit 0; }
result=$(gh api "repos/$repo/commits/$head/check-runs?filter=latest&per_page=100" \
  --jq "[.check_runs[] | select(.app.slug == \"github-actions\" and .name == \"$check\")] | if length > 0 and all(.conclusion == \"success\") then \"yes\" else \"no\" end") || exit 0
[ "$result" = yes ] || { echo "The pull request's check wasn't green: testing it."; exit 0; }
echo "Same files as the pull request's last commit, which passed: nothing to repeat."
echo "passed=true" >> "$GITHUB_OUTPUT"
