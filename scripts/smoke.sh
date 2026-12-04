#!/bin/sh
# Install the package the way a user would and import it under plain Node.
#
# Importing 'porter-google-mcp' from inside the repo would self-reference the
# working tree, so it passes even when `files` in package.json leaves out
# dist/ and the published tarball is empty. Packing and installing into a
# throwaway directory tests what npm would actually ship.
set -eu
root=$(pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
npm pack --silent --pack-destination "$tmp" >/dev/null
cd "$tmp"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund ./porter-google-mcp-*.tgz
node --input-type=module -e "await import('porter-google-mcp')"
echo "smoke: installed tarball loads in Node $(node --version) (from $root)"
