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
PORTER_ACCOUNTS_FILE="$tmp/none.json" PORTER_CREDENTIALS_DIR="$tmp/none" node --input-type=module -e "
import { spawn } from 'node:child_process';
const p = spawn('./node_modules/.bin/porter-google-mcp', [], { stdio: ['pipe', 'pipe', 'inherit'] });
p.on('exit', (code) => { console.error('smoke: bin exited early with ' + code); process.exit(1); });
// Exactly these, so a dropped tool or a write tool added by mistake fails here.
const expected = 'freebusy get_email get_event get_thread list_accounts list_calendars list_emails list_events list_labels read_attachment read_drive_file search_drive';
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
      p.removeAllListeners('exit');
      p.kill();
      if (m.error) { console.error('smoke: tools/list failed: ' + JSON.stringify(m.error)); process.exit(1); }
      const names = m.result.tools.map((t) => t.name).sort().join(' ');
      if (names !== expected) { console.error('smoke: unexpected tools: ' + names); process.exit(1); }
      console.error('smoke: bin answered tools/list with the ' + m.result.tools.length + ' read-only tools');
      process.exit(0);
    }
  }
  buf = buf.slice(buf.lastIndexOf('\\n') + 1);
});
send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
"
# The keychain library is loaded lazily, so nothing above touched it. Load
# it the way the installed package will, without using the store.
node --input-type=module -e "const m = await import('@napi-rs/keyring'); if (typeof m.AsyncEntry !== 'function') process.exit(1)" || { echo "smoke: keyring module did not load"; exit 1; }
# The commands, under Node: dist/bin.js imports cli.js dynamically, and only
# running it proves the build rewrote that import.
node ./node_modules/.bin/porter-google-mcp help 2>&1 | grep -q "porter-google-mcp add" || { echo "smoke: help did not run"; exit 1; }
# Attachments are parsed in a worker that loads its own file, so only
# running it under Node proves the built path and resourceLimits work.
node --input-type=module -e "
const { readAttachment } = await import('./node_modules/porter-google-mcp/dist/google/attachments.js');
const s = 'BT /F1 12 Tf 72 720 Td (smoke text) Tj ET';
const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', '<< /Length ' + s.length + ' >>\\nstream\\n' + s + '\\nendstream', '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
let out = '%PDF-1.4\\n'; const off = [];
objs.forEach((o, i) => { off.push(out.length); out += (i + 1) + ' 0 obj\\n' + o + '\\nendobj\\n'; });
const x = out.length;
out += 'xref\\n0 6\\n0000000000 65535 f \\n' + off.map((n) => String(n).padStart(10, '0') + ' 00000 n \\n').join('') + 'trailer\\n<< /Size 6 /Root 1 0 R >>\\nstartxref\\n' + x + '\\n%%EOF\\n';
const r = await readAttachment(new TextEncoder().encode(out), 'application/pdf', 'a.pdf');
if (r.text !== 'smoke text') { console.error(r); process.exit(1); }
const stopped = await readAttachment(new TextEncoder().encode(out), 'application/pdf', 'a.pdf', { timeoutMs: 1 }).then(() => false, () => true);
if (!stopped) process.exit(1);
" || { echo "smoke: attachment worker did not run under Node"; exit 1; }
echo "smoke: installed tarball loads and serves in Node $(node --version) (from $root)"
