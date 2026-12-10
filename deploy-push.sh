#!/bin/sh
# Go Route push serverini Firebase-e yukleyir (Google Cloud Shell-de isledin)
set -e
cd "$(dirname "$0")"
npm --prefix functions install
npx -y firebase-tools@latest login --no-localhost
npx -y firebase-tools@latest deploy --only functions --project bkaugo
