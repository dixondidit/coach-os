// Prints a new VAPID key pair for Web Push. Run once, then store both values
// as Worker secrets (see CLAUDE.md, Environment Variables):
//   node scripts/generate-vapid-keys.mjs
// Rotating the pair invalidates every stored subscription; clients re-subscribe.
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const raw = new Uint8Array(await crypto.subtle.exportKey('raw', publicKey));
const { d } = await crypto.subtle.exportKey('jwk', privateKey);
console.log(`VAPID_PUBLIC_KEY=${Buffer.from(raw).toString('base64url')}`);
console.log(`VAPID_PRIVATE_KEY=${d}`);
