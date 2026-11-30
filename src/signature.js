// X-Twilio-Signature, per https://www.twilio.com/docs/usage/webhooks/webhooks-security :
// the full URL Twilio requested, then each POST parameter name and value, sorted by name, appended;
// HMAC-SHA1 of that string keyed with the auth token, base64-encoded.
// CI checks this against twilio.validateRequest from Twilio's own Node SDK (test/integrations.test.js).
const enc = new TextEncoder();

export function signingString(url, params) {
  return url + Object.keys(params).sort().map((k) => k + params[k]).join('');
}

export async function computeSignature(token, url, params) {
  const key = await crypto.subtle.importKey('raw', enc.encode(token), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(signingString(url, params))));
  let s = '';
  for (const b of mac) s += String.fromCharCode(b);
  return btoa(s);
}

// `publicUrl` is the address Twilio was configured to call (https://theaipipe.com/demos/jco-call-desk/...),
// never request.url as the Worker sees it: behind a proxy or a route prefix those differ and every check fails.
export async function isValidSignature(token, publicUrl, params, header) {
  if (!header) return false;
  const expected = await computeSignature(token, publicUrl, params);
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}
