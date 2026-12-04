#!/bin/bash
# uso: gha.sh workflow.yml '{"inputs":{...}}'
R=lucasjimenezmartinez1-KO/ligako
before=$(gh api "repos/$R/actions/workflows/$1/runs?per_page=1" --jq '.workflow_runs[0].id // 0')
echo "{\"ref\":\"main\",\"inputs\":${2:-{\}}}" | gh api -X POST repos/$R/actions/workflows/$1/dispatches --input - || exit 1
for i in $(seq 1 30); do sleep 5; id=$(gh api "repos/$R/actions/workflows/$1/runs?per_page=1" --jq '.workflow_runs[0].id'); [ "$id" != "$before" ] && break; done
for i in $(seq 1 110); do s=$(gh api repos/$R/actions/runs/$id --jq '.status+" "+(.conclusion//"")'); [[ $s == completed* ]] && break; sleep 8; done
echo "$s"
J=$(gh api repos/$R/actions/runs/$id/jobs --jq '.jobs[0].id')
gh api repos/$R/check-runs/$J/annotations --jq '.[]|.message' | grep -v "Node.js 20\|ubuntu-latest\|Ubuntu 26"
