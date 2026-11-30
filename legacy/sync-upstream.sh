#!/usr/bin/env bash
# Syncs an upstream ref (e.g. upstream/main) into the current fork branch safely and non-destructively.
#
# Usage:
#   legacy/sync-upstream.sh [--mode auto|rebase|merge] [--push] <upstream-ref>
#
# Design:
#   - Performs all git operations on a temporary staging branch (`sync-staging`) so the current
#     branch is never left half-rebased or broken if a conflict or error occurs.
#   - Locally, records a backup branch `backup/pre-sync-<shortsha>` before advancing the branch.
#   - Rebase mode (default locally and in CI when permitted) replays fork commits above <upstream-ref>
#     without accumulating merge commits. Mechanical conflicts on fork-owned layout files (`series`,
#     `.github/workflows/*`, `README.md`, `changelogs/*`) are resolved deterministically.
#   - Merge fallback is used automatically in CI only when pushing with GITHUB_TOKEN and fork commits
#     modify `.github/workflows/*` (GitHub blocks GITHUB_TOKEN from creating/updating workflow commits).
set -euo pipefail

mode='auto'
do_push=false
remote='origin'
ref=''

while [ $# -gt 0 ]; do
  case "$1" in
    --mode)
      mode=${2:?missing value for --mode}
      shift 2
      ;;
    --mode=*)
      mode=${1#--mode=}
      shift
      ;;
    --push)
      do_push=true
      shift
      ;;
    -h | --help)
      sed -n '2,15p' "$0"
      exit 0
      ;;
    -*)
      echo "::error::unknown option: $1" >&2
      exit 2
      ;;
    *)
      [ -z "$ref" ] || { echo "::error::unexpected extra argument: $1" >&2; exit 2; }
      ref=$1
      shift
      ;;
  esac
done

[ -n "$ref" ] || { echo "usage: sync-upstream.sh [--mode auto|rebase|merge] [--push] <upstream-ref>" >&2; exit 2; }
case "$mode" in
  auto | rebase | merge) ;;
  *) echo "::error::invalid mode '$mode' (expected auto, rebase, or merge)" >&2; exit 2 ;;
esac

branch=$(git symbolic-ref --short HEAD 2>/dev/null || true)
[ -n "$branch" ] || { echo "::error::HEAD must be on a named branch" >&2; exit 2; }
if ! git diff --quiet HEAD || ! git diff --cached --quiet; then
  echo '::error::working tree has uncommitted changes' >&2
  exit 2
fi

upstream_sha=$(git rev-parse --verify "$ref^{commit}" 2>/dev/null || true)
[ -n "$upstream_sha" ] || { echo "::error::cannot resolve upstream ref '$ref'" >&2; exit 2; }

orig_head=$(git rev-parse HEAD)
base=$(git merge-base "$orig_head" "$upstream_sha" 2>/dev/null || true)
[ -n "$base" ] || { echo "::error::no common ancestor between $branch and $ref" >&2; exit 2; }

new_commits=$(git rev-list --count "$orig_head..$upstream_sha")
staging_branch="sync-staging-$$"

cleanup() {
  local rc=$?
  git cherry-pick --abort >/dev/null 2>&1 || true
  git merge --abort >/dev/null 2>&1 || true
  if [ "$(git symbolic-ref --short HEAD 2>/dev/null || true)" != "$branch" ]; then
    git checkout -q "$branch" >/dev/null 2>&1 || true
  fi
  git branch -D "$staging_branch" >/dev/null 2>&1 || true
  exit "$rc"
}
trap cleanup EXIT

# Computes the rebuilt series file: upstream's series minus upstream entries the fork dropped,
# followed by fork-only entries (present in $fork_series, absent in $upstream_sha and $base).
rebuild_series() {
  local fork_ref=$1
  local upstream_series fork_series fork_removed fork_only entry
  upstream_series=$(git show "$upstream_sha:series")
  fork_series=$(git show "$fork_ref:series")

  fork_removed=$(comm -23 \
    <(git show "$base:series" | sed '/^$/d' | sort -u) \
    <(printf '%s\n' "$fork_series" | sed '/^$/d' | sort -u))

  fork_only=$(while IFS= read -r entry; do
    [ -n "$entry" ] || continue
    if git cat-file -e "$upstream_sha:patches/$entry" 2>/dev/null; then
      continue
    fi
    if git cat-file -e "$base:patches/$entry" 2>/dev/null; then
      continue
    fi
    printf '%s\n' "$entry"
  done <<<"$fork_series")

  {
    if [ -n "$fork_removed" ]; then
      printf '%s\n' "$upstream_series" | grep -vxF -f <(printf '%s\n' "$fork_removed") || true
    else
      printf '%s\n' "$upstream_series"
    fi
    [ -z "$fork_only" ] || printf '%s\n' "$fork_only"
  } | sed '/^$/d' > series
  git add series
}

# Syncs any missing release notes for UPSTREAM_TAG into changelogs/ without creating a second push.
sync_missing_release_changelog() {
  local tag=${UPSTREAM_TAG:-} build_num out
  [ -n "$tag" ] || return 0
  command -v gh >/dev/null 2>&1 || return 0
  build_num=$(sed -nE 's/.*-([0-9]+)$/\1/p' <<<"$tag")
  [ -n "$build_num" ] || return 0
  out="changelogs/${build_num}.md"
  if [ -s "$out" ]; then
    return 0
  fi
  mkdir -p changelogs
  if gh release view "$tag" -R teidesu/inugram --json body --jq '.body // ""' > "$out" 2>/dev/null && [ -s "$out" ]; then
    git add "$out"
    git commit --no-verify -q -m "sync: add changelog for ${tag}"
  else
    rm -f "$out"
  fi
}

# Removes orphaned .patch files not listed in series when they were dropped upstream.
prune_dropped_upstream_patches() {
  local p rel
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    rel=${p#patches/}
    if ! grep -qxF "$rel" series && git cat-file -e "$base:$p" 2>/dev/null && ! git cat-file -e "$upstream_sha:$p" 2>/dev/null; then
      git rm -qf -- "$p"
    fi
  done < <(git ls-files -- 'patches/*.patch')
}

resolve_replay_conflicts() {
  local commit_ref=$1
  local unresolved f handled_all=true
  unresolved=$(git diff --name-only --diff-filter=U)
  [ -n "$unresolved" ] || return 0

  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      series)
        rebuild_series "$commit_ref"
        ;;
      .github/workflows/* | README.md)
        if git cat-file -e "$commit_ref:$f" 2>/dev/null; then
          git checkout --theirs -- "$f"
          git add "$f"
        else
          git rm -qf -- "$f"
        fi
        ;;
      changelogs/*)
        if git cat-file -e "$upstream_sha:$f" 2>/dev/null; then
          git checkout --ours -- "$f"
          git add "$f"
        else
          git checkout --theirs -- "$f"
          git add "$f"
        fi
        ;;
      *)
        handled_all=false
        ;;
    esac
  done <<<"$unresolved"

  [ "$handled_all" = true ] || return 1
}

if [ "$mode" = auto ]; then
  if [ "${GITHUB_ACTIONS:-false}" = true ] && [ "${HAS_SYNC_TOKEN:-false}" != true ]; then
    if git diff --name-only "$base..$orig_head" -- .github/workflows/ | grep -q .; then
      mode='merge'
      echo '::notice::SYNC_TOKEN is not set and fork commits touch .github/workflows/; using safe merge fallback instead of force-pushing rebased workflow commits (GITHUB_TOKEN lacks workflows permission).'
    else
      mode='rebase'
    fi
  else
    mode='rebase'
  fi
fi

if [ "$new_commits" -eq 0 ]; then
  echo "already up to date with $ref"
  exit 0
fi

git checkout -q -B "$staging_branch" "$orig_head"

push_args=()
if [ "$mode" = rebase ]; then
  echo "==> Rebasing $branch onto $ref ($new_commits new upstream commit(s))"
  mapfile -t fork_commits < <(git rev-list --reverse --first-parent --no-merges "$base..$orig_head")

  git reset --hard -q "$upstream_sha"
  if [ ${#fork_commits[@]} -gt 0 ]; then
    for c in "${fork_commits[@]}"; do
      subj=$(git log -1 --format=%s "$c")
      if ! git cherry-pick --allow-empty "$c" >/dev/null 2>&1; then
        if ! resolve_replay_conflicts "$c"; then
          remaining=$(git diff --name-only --diff-filter=U | paste -sd' ')
          echo "::error::rebase conflict while replaying ${c:0:8} ($subj): $remaining" >&2
          exit 1
        fi
        if git diff --cached --quiet; then
          git cherry-pick --skip >/dev/null 2>&1 || true
        else
          git cherry-pick --continue --no-edit >/dev/null
        fi
      fi
      # Drop empty commits whose changes already landed upstream
      if [ "$(git rev-parse 'HEAD^{tree}')" = "$(git rev-parse 'HEAD~1^{tree}')" ]; then
        git reset --hard -q HEAD~1
      fi
    done
  fi

  sync_missing_release_changelog
  push_args=(--force-with-lease="${branch}:${orig_head}")
else
  echo "==> Merging $ref into $branch ($new_commits new upstream commit(s))"
  git merge --no-commit --no-ff "$upstream_sha" >/dev/null 2>&1 || true
  [ -f "$(git rev-parse --git-dir)/MERGE_HEAD" ] || { echo "::error::git merge did not enter merge state" >&2; exit 1; }

  # Keep fork workflows intact so GITHUB_TOKEN can push
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    if git cat-file -e "$orig_head:$f" 2>/dev/null; then
      git checkout "$orig_head" -- "$f"
    else
      git rm -qf -- "$f"
    fi
  done < <({ git diff --name-only "$orig_head" -- .github/workflows; git ls-files -u -- .github/workflows | cut -f2; } | sort -u)

  # Keep fork README on conflict
  if git ls-files -u -- README.md | grep -q .; then
    git checkout --ours -- README.md
    git add README.md
  fi

  # Reconcile series and drop patches removed upstream
  if git ls-files -u -- series | grep -q . || ! git diff --quiet "$base..$upstream_sha" -- series; then
    rebuild_series "$orig_head"
  fi
  prune_dropped_upstream_patches

  unresolved=$(git diff --name-only --diff-filter=U)
  if [ -n "$unresolved" ]; then
    echo "::error::merge conflicts that need a human: $(paste -sd' ' <<<"$unresolved")" >&2
    exit 1
  fi

  git commit --no-verify -q -m "Merge $ref ($new_commits commits)"
  sync_missing_release_changelog
fi

if [ "$do_push" = true ]; then
  git push "${push_args[@]}" "$remote" "${staging_branch}:${branch}"
fi

if [ "${GITHUB_ACTIONS:-false}" != true ]; then
  backup_ref="backup/pre-sync-$(git rev-parse --short "$orig_head")"
  git branch -f "$backup_ref" "$orig_head"
  echo "saved backup branch $backup_ref ($orig_head)"
fi

git branch -f "$branch" "$staging_branch"
git checkout -q "$branch"
git branch -D "$staging_branch" >/dev/null 2>&1 || true

echo "synced $new_commits commit(s) from $ref using $mode mode"
