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

# Importing is not proof that `npx porter-google-mcp` works: start the
# installed bin and ask it for its tools over stdio, as a client would.
PORTER_ACCOUNTS_FILE="$tmp/none.json" node --input-type=module -e "
import { spawn } from 'node:child_process';
const p = spawn('./node_modules/.bin/porter-google-mcp', [], { stdio: ['pipe', 'pipe', 'inherit'] });
const send = (m) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let buf = '';
const timer = setTimeout(() => { console.error('smoke: no tools/list answer'); process.exit(1); }, 10000);
p.stdout.on('data', (d) => {
  buf += d;
  for (const line of buf.split('\\n').slice(0, -1)) {
    const m = JSON.parse(line);
    if (m.id === 1) {
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/list' });
    }
    if (m.id === 2) {
      clearTimeout(timer);
      console.error('smoke: bin answered tools/list with ' + m.result.tools.length + ' tools');
      p.kill();
      process.exit(m.result.tools.length > 0 ? 0 : 1);
    }
  }
  buf = buf.slice(buf.lastIndexOf('\\n') + 1);
});
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
"
echo "smoke: installed tarball loads and serves in Node $(node --version) (from $root)"
