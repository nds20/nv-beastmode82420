// Decode the vendored Argon2 WASM binaries from their base64 text form.
// The fleet's GitHub push path is text-only, so the two .wasm files live
// in-repo as .b64 text (functions/api/_lib/vendor/*.wasm.b64) and this
// script — run as the FIRST step of the Workers Builds build command —
// restores the real binaries before `npx wrangler deploy` bundles them.
// Idempotent: re-running just rewrites the same bytes.
// Expected SHA-256 (from the 2026-12-07 spike, hash-wasm 4.13.0):
//   argon2.wasm  7a25eff94eb7bc559acb7305d8352ed24470670a9ae653d79d86f92f8a395c3d
//   blake2b.wasm 2aa7f33c4ece502997304672bc8defa348a7a30ef9a191e8648d317830e50afd
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';

const VENDOR = new URL('../functions/api/_lib/vendor/', import.meta.url);
const EXPECTED = {
  'argon2.wasm': '7a25eff94eb7bc559acb7305d8352ed24470670a9ae653d79d86f92f8a395c3d',
  'blake2b.wasm': '2aa7f33c4ece502997304672bc8defa348a7a30ef9a191e8648d317830e50afd',
};

mkdirSync(VENDOR, { recursive: true });
for (const [name, sha] of Object.entries(EXPECTED)) {
  const b64 = readFileSync(new URL(`./${name}.b64`, VENDOR), 'utf8').trim();
  const bytes = Buffer.from(b64, 'base64');
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha) throw new Error(`${name}: SHA-256 mismatch — ${actual} (expected ${sha})`);
  writeFileSync(new URL(`./${name}`, VENDOR), bytes);
  console.log(`decoded ${name}: ${bytes.length} bytes, sha256 OK`);
}
console.log('vendor WASM ready');
