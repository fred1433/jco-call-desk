// The fake Twilio's delivery side: sign a webhook exactly as Twilio would, then hand it to the desk,
// which checks the signature against the PUBLIC url before reading a single parameter.
import { computeSignature, isValidSignature } from './signature.js';

// A demo token, public on purpose: it proves the validation path, it connects to nothing.
export const DEMO_TOKEN = 'demo-token-public-on-purpose-not-a-twilio-secret';
export const PUBLIC_ORIGIN = 'https://theaipipe.com/demos/jco-call-desk';
export const publicBase = (sid) => `${PUBLIC_ORIGIN}/api/s/${sid}`;
export const ACCOUNT = 'AC' + 'de30'.repeat(8);

export function newSid(prefix) {
  const b = new Uint8Array(16); crypto.getRandomValues(b);
  return prefix + [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export class Runner {
  constructor(desk, sid, token = DEMO_TOKEN) { this.desk = desk; this.base = publicBase(sid); this.token = token; }
  url(hook) { return `${this.base}/twilio/${hook}`; }
  sign(hook, params, url = this.url(hook)) { return computeSignature(this.token, url, params); }
  // What the HTTP endpoint does with a request: validate on the configured public url, then decide.
  async receive(hook, params, header, online) {
    const ok = await isValidSignature(this.token, this.url(hook), params, header);
    return this.desk.db.tx(() => this.desk.webhook(hook, params, { sigOk: ok, online }));
  }
  // What the fake Twilio does: sign, then deliver. Options let a test break the signature on purpose.
  async send(hook, params, online, { unsigned = false, signUrl, signParams } = {}) {
    const header = unsigned ? null : await this.sign(hook, signParams || params, signUrl);
    return this.receive(hook, params, header, online);
  }
}
