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

# Syncs any missing release notes for UPSTREAM_TAG into changelogs/ and updates InuUpstreamBaseBuild.
sync_missing_release_changelog() {
  local tag=${UPSTREAM_TAG:-} build_num out changed=false
  [ -n "$tag" ] || return 0
  command -v gh >/dev/null 2>&1 || return 0
  build_num=$(sed -nE 's/.*-([0-9]+)$/\1/p' <<<"$tag")
  [ -n "$build_num" ] || return 0
  out="changelogs/${build_num}.md"
  if [ ! -s "$out" ]; then
    mkdir -p changelogs
    if gh release view "$tag" -R teidesu/inugram --json body --jq '.body // ""' > "$out" 2>/dev/null && [ -s "$out" ]; then
      git add "$out"
      changed=true
    else
      rm -f "$out"
    fi
  fi
  if [ -f src/res/values/strings_inu.xml ] && grep -q 'name="InuUpstreamBaseBuild"' src/res/values/strings_inu.xml; then
    sed -i -E "s/(name=\"InuUpstreamBaseBuild\"[^>]*>)[0-9]*(<\/string>)/\1${build_num}\2/" src/res/values/strings_inu.xml
    if ! git diff --quiet -- src/res/values/strings_inu.xml; then
      git add src/res/values/strings_inu.xml
      changed=true
    fi
  fi
  if [ "$changed" = true ]; then
    git commit --no-verify -q -m "sync: update changelog and base version for ${tag}"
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

checkout_from_side() {
  local ref=$1 path=$2
  if git cat-file -e "${ref}:${path}" 2>/dev/null; then
    git checkout "$ref" -- "$path"
    git add "$path"
  else
    git rm -qf -- "$path"
  fi
}

# Applies just commit $commit_ref's series additions/removals onto the current index series (for rebase),
# or rebuilds upstream_sha's series preserving fork additions and removals (for merge).
rebuild_series_for_rebase() {
  local commit_ref=$1 cur_series prev_series new_series added removed line
  cur_series=$(git show HEAD:series)
  prev_series=$(git show "${commit_ref}^:series" 2>/dev/null || true)
  new_series=$(git show "${commit_ref}:series")

  removed=$(comm -23 \
    <(printf '%s\n' "$prev_series" | sed '/^$/d' | sort -u) \
    <(printf '%s\n' "$new_series" | sed '/^$/d' | sort -u))
  added=$(grep -vxFf <(printf '%s\n' "$prev_series" "$cur_series" | sed '/^$/d') <<<"$new_series" | sed '/^$/d' || true)

  {
    if [ -n "$removed" ]; then
      printf '%s\n' "$cur_series" | grep -vxF -f <(printf '%s\n' "$removed") || true
    else
      printf '%s\n' "$cur_series"
    fi
    [ -z "$added" ] || printf '%s\n' "$added"
  } | sed '/^$/d' > series
  git add series
}

merge_stages_union() {
  local path=$1 validate=${2:-false} s tmpdir base_f ours_f theirs_f rc=0
  for s in 1 2 3; do
    git cat-file -e ":${s}:${path}" 2>/dev/null || return 1
  done
  tmpdir=$(mktemp -d)
  base_f="$tmpdir/base"
  ours_f="$tmpdir/ours"
  theirs_f="$tmpdir/theirs"
  git show ":1:${path}" > "$base_f"
  git show ":2:${path}" > "$ours_f"
  git show ":3:${path}" > "$theirs_f"
  if ! git merge-file --union "$ours_f" "$base_f" "$theirs_f" >/dev/null 2>&1; then
    rc=1
  elif [ "$validate" = xml ]; then
    command -v python3 >/dev/null 2>&1 || rc=1
    if [ "$rc" -eq 0 ] && ! python3 - "$ours_f" <<'PY'
import sys, xml.etree.ElementTree as ET
path = sys.argv[1]
with open(path, 'r', encoding='utf-8') as f:
    data = f.read()
try:
    root = ET.fromstring(data)
except ET.ParseError:
    sys.exit(1)
orig_count = len(root)
seen = {}
for child in list(root):
    name = child.attrib.get('name')
    if not name:
        continue
    key = (child.tag, name)
    raw = ET.tostring(child, encoding='unicode').strip()
    if key in seen:
        if seen[key] != raw:
            sys.exit(1)
        root.remove(child)
    else:
        seen[key] = raw
if len(root) < orig_count:
    ET.indent(root, space='    ')
    with open(path, 'w', encoding='utf-8') as f:
        f.write('<?xml version="1.0" encoding="utf-8"?>\n')
        f.write(ET.tostring(root, encoding='unicode'))
        f.write('\n')
PY
    then
      rc=1
    fi
  fi
  if [ "$rc" -eq 0 ]; then
    cp "$ours_f" "$path"
    git add "$path"
  fi
  rm -rf "$tmpdir"
  return "$rc"
}

resolve_conflicts() {
  local mode_kind=$1 fork_ref=$2
  local unresolved f handled_all=true

  unresolved=$(git diff --name-only --diff-filter=U)
  [ -n "$unresolved" ] || return 0

  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      series)
        if [ "$mode_kind" = rebase ]; then
          rebuild_series_for_rebase "$fork_ref"
        else
          rebuild_series "$fork_ref"
        fi
        ;;
      .github/workflows/* | README.md | legacy/*)
        checkout_from_side "$fork_ref" "$f"
        ;;
      changelogs/*)
        if git cat-file -e "$upstream_sha:$f" 2>/dev/null; then
          checkout_from_side "$upstream_sha" "$f"
        else
          checkout_from_side "$fork_ref" "$f"
        fi
        ;;
      upstream-commit)
        checkout_from_side "$upstream_sha" "$f"
        ;;
      .gitignore | .gitattributes)
        merge_stages_union "$f" || handled_all=false
        ;;
      src/res/values*/strings*.xml)
        merge_stages_union "$f" xml || handled_all=false
        ;;
      *)
        handled_all=false
        ;;
    esac
  done <<<"$unresolved"

  [ "$handled_all" = true ] || return 1
}

requested_mode=$mode
if [ "$mode" = auto ]; then
  if [ "${GITHUB_ACTIONS:-false}" = true ] && [ "${HAS_SYNC_TOKEN:-false}" != true ] &&
    git diff --name-only "$base..$orig_head" -- .github/workflows/ | grep -q .; then
    mode='merge'
    echo '::notice::SYNC_TOKEN is not set and fork commits touch .github/workflows/; using safe merge fallback instead of force-pushing rebased workflow commits (GITHUB_TOKEN lacks workflows permission).'
  elif [ "$(git rev-list --count --first-parent --merges "$base..$orig_head")" -gt 0 ]; then
    mode='merge'
    echo '::notice::Prior merge commits detected in fork history; using merge mode to preserve merge resolutions.'
  else
    mode='rebase'
  fi
fi

if [ "$new_commits" -eq 0 ]; then
  echo "already up to date with $ref"
  exit 0
fi

run_rebase() {
  local c subj remaining
  git checkout -q -B "$staging_branch" "$upstream_sha"
  echo "==> Rebasing $branch onto $ref ($new_commits new upstream commit(s))"
  mapfile -t fork_commits < <(git rev-list --reverse --first-parent --no-merges "$base..$orig_head")

  for c in "${fork_commits[@]}"; do
    subj=$(git log -1 --format=%s "$c")
    if ! git -c core.hooksPath=/dev/null cherry-pick --allow-empty "$c" >/dev/null 2>&1; then
      if ! resolve_conflicts rebase "$c"; then
        remaining=$(git diff --name-only --diff-filter=U | paste -sd' ')
        echo "::warning::rebase conflict while replaying ${c:0:8} ($subj): $remaining" >&2
        git cherry-pick --abort >/dev/null 2>&1 || true
        return 1
      fi
      if git diff --cached --quiet; then
        git cherry-pick --skip >/dev/null 2>&1 || true
      else
        git -c core.hooksPath=/dev/null cherry-pick --continue --no-edit >/dev/null
      fi
    fi
    # Drop empty commits whose changes already landed upstream
    if [ "$(git rev-parse 'HEAD^{tree}')" = "$(git rev-parse 'HEAD~1^{tree}')" ]; then
      git reset --soft -q HEAD~1
    fi
  done

  prune_dropped_upstream_patches
  if ! git diff --cached --quiet; then
    git -c core.hooksPath=/dev/null commit --no-verify -q -m "sync: prune dropped upstream patches"
  fi
  sync_missing_release_changelog
  push_args=(--force-with-lease="${branch}:${orig_head}")
  return 0
}

run_merge() {
  local f unresolved
  git checkout -q -B "$staging_branch" "$orig_head"
  echo "==> Merging $ref into $branch ($new_commits new upstream commit(s))"
  git merge --no-commit --no-ff "$upstream_sha" >/dev/null 2>&1 || true
  [ -f "$(git rev-parse --git-dir)/MERGE_HEAD" ] || { echo "::error::git merge did not enter merge state" >&2; return 1; }

  # Keep fork workflows intact so GITHUB_TOKEN can push
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    checkout_from_side "$orig_head" "$f"
  done < <({ git diff --name-only "$orig_head" -- .github/workflows; git ls-files -u -- .github/workflows | cut -f2; } | sort -u)

  # Reconcile series if upstream touched it
  if git ls-files -u -- series | grep -q . || ! git diff --quiet "$base..$upstream_sha" -- series; then
    rebuild_series "$orig_head"
  fi
  prune_dropped_upstream_patches
  resolve_conflicts merge "$orig_head" || true

  unresolved=$(git diff --name-only --diff-filter=U)
  if [ -n "$unresolved" ]; then
    echo "::error::merge conflicts that need a human: $(paste -sd' ' <<<"$unresolved")" >&2
    return 1
  fi

  git -c core.hooksPath=/dev/null commit --no-verify -q -m "Merge $ref ($new_commits commits)"
  sync_missing_release_changelog
  push_args=()
  return 0
}

push_args=()
if [ "$mode" = rebase ]; then
  if ! run_rebase; then
    if [ "$requested_mode" = auto ]; then
      echo '::warning::rebase encountered a non-mechanical conflict; trying safe merge fallback' >&2
      mode='merge'
      run_merge || exit 1
    else
      echo '::error::rebase aborted due to conflict (resolve locally with: bash legacy/sync-upstream.sh upstream/main)' >&2
      exit 1
    fi
  fi
else
  run_merge || exit 1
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
