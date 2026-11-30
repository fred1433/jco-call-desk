// Phone numbers and street addresses, reduced to one comparable form.

// US numbers only (the desk is in Michigan). Returns +1XXXXXXXXXX or null when unreadable.
export function toE164(raw) {
  if (raw == null) return null;
  const d = String(raw).replace(/\D/g, '');
  if (d.length === 10 && /^[2-9]/.test(d)) return '+1' + d;
  if (d.length === 11 && d[0] === '1' && /^[2-9]/.test(d[1])) return '+' + d;
  return null;
}

export function fmtPhone(e164) {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 || '');
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 || '');
}

const SUFFIX = { court: 'ct', ct: 'ct', avenue: 'ave', ave: 'ave', av: 'ave', street: 'st', st: 'st', drive: 'dr', dr: 'dr',
  road: 'rd', rd: 'rd', lane: 'ln', ln: 'ln', boulevard: 'blvd', blvd: 'blvd', place: 'pl', pl: 'pl', circle: 'cir',
  cir: 'cir', terrace: 'ter', ter: 'ter', way: 'way', highway: 'hwy', hwy: 'hwy' };
const DIR = { north: 'n', south: 's', east: 'e', west: 'w', n: 'n', s: 's', e: 'e', w: 'w' };

// "1418 QUILLMOOR COURT", "1418 Quillmoor Ct." and "1418  quillmoor ct" give the same key.
export function addressKey(street, city) {
  if (!street || !city) return null;
  const words = String(street).toLowerCase().replace(/[.,#]/g, ' ').split(/\s+/).filter(Boolean);
  if (!/^\d+[a-z]?$/.test(words[0] || '') || words.length < 2) return null;
  const last = words.length - 1;
  const out = words.map((w, i) => {
    if (i === last && SUFFIX[w]) return SUFFIX[w];
    if ((i === 1 || i === last) && DIR[w] && words.length > 2) return DIR[w];
    return w;
  });
  return out.join(' ') + '|' + String(city).toLowerCase().trim().replace(/\s+/g, ' ');
}

export function sameName(a, b) {
  const n = (s) => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
  return n(a) !== '' && n(a) === n(b);
}
