#!/usr/bin/env bash
# The last job of a workflow: every check as passed, skipped on purpose with the reason, failed or cancelled.
# Fails unless every check that was wanted passed, so a skipped or cancelled one never looks like a passed one.
#   NEEDS   the workflow's toJSON(needs)
#   WANTED  a line "job=true" or "job=false" for every job there but `decide`
#   WHY     why `decide` chose nothing, when it did so on purpose
set -euo pipefail

result() { jq -r --arg job "$1" '.[$job].result // "missing"' <<<"$NEEDS"; }
status=0
lines=()
say() { lines+=("$1: $2"); }
bad() { say "$1" "$2"; status=1; }

decided=$(jq -r 'if has("decide") then .decide.result else "success" end' <<<"$NEEDS")
[ "$decided" = success ] || bad decide "$([ "$decided" = cancelled ] && echo cancelled || echo failed)"

for job in $(jq -r 'keys[] | select(. != "decide")' <<<"$NEEDS"); do
  wanted=$(sed -n "s/^$job=//p" <<<"$WANTED")
  got=$(result "$job")
  case $got in
    success) say "$job" passed ;;
    failure) bad "$job" failed ;;
    cancelled) bad "$job" cancelled ;;
    skipped)
      if [ "$decided" != success ]; then bad "$job" "did not run, because nothing was decided"
      elif [ "$wanted" = false ]; then say "$job" "skipped on purpose (${WHY:-the change does not touch what it checks})"
      else bad "$job" "did not run, though it was needed"; fi ;;
    *) bad "$job" "unknown result '$got'" ;;
  esac
  case $wanted in true | false) ;; *) bad "$job" "nothing says whether it was needed" ;; esac
done

passed=$(printf '%s\n' "${lines[@]}" | grep -c ': passed$' || true)
if [ "$status" = 0 ]; then verdict="every needed check passed ($passed ran)"; else verdict="NOT all needed checks passed"; fi
[ "$status" != 0 ] || [ "$passed" != 0 ] || verdict="nothing was checked in this run"
printf '%s\n' "${lines[@]}" "$verdict" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}" | cat
exit $status
