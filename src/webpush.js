// Web Push sin dependencias: VAPID (RFC 8292, JWT ES256) y cifrado aes128gcm (RFC 8291) con WebCrypto.
// Módulo aparte de worker.js para poder probarlo en Node (que también trae WebCrypto) sin el resto del Worker.

const enc = new TextEncoder();

export function b64urlDecode(s) {
  const b = atob(String(s).replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "") + "===".slice((String(s).length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}

export function b64urlEncode(bytes) {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// Clave privada P-256 desde d (32 bytes) + pública sin comprimir (65 bytes: 0x04 || x || y).
function importPrivate(d, pub, alg, usages) {
  return crypto.subtle.importKey("jwk", {
    kty: "EC", crv: "P-256", d: b64urlEncode(d), x: b64urlEncode(pub.slice(1, 33)), y: b64urlEncode(pub.slice(33, 65)), ext: true,
  }, alg, false, usages);
}

async function hkdf(salt, ikm, info, bytes) {
  const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

// Valida las claves de una PushSubscription (p256dh: punto P-256 sin comprimir, auth: 16 bytes).
export function validSubscriptionKeys(p256dh, auth) {
  try { const p = b64urlDecode(p256dh), a = b64urlDecode(auth); return p.length === 65 && p[0] === 4 && a.length === 16; }
  catch { return false; }
}

// RFC 8291: devuelve el cuerpo cifrado (cabecera aes128gcm + un solo registro).
// `test` permite fijar la clave efímera y el salt para comprobar los vectores del RFC.
export async function encryptPayload(p256dh, authSecret, plaintext, test = {}) {
  const uaPublic = b64urlDecode(p256dh);
  const auth = b64urlDecode(authSecret);
  let asPrivate, asPublic;
  if (test.asPrivate) {
    asPublic = b64urlDecode(test.asPublic);
    asPrivate = await importPrivate(b64urlDecode(test.asPrivate), asPublic, { name: "ECDH", namedCurve: "P-256" }, ["deriveBits"]);
  } else {
    const kp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    asPrivate = kp.privateKey;
    asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  }
  const salt = test.salt ? b64urlDecode(test.salt) : crypto.getRandomValues(new Uint8Array(16));

  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPrivate, 256));
  const ikm = await hkdf(auth, ecdh, concat(enc.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);

  const data = typeof plaintext === "string" ? enc.encode(plaintext) : plaintext;
  const rs = 4096;
  if (data.length + 17 > rs) throw new Error("Payload demasiado grande para Web Push");
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, concat(data, Uint8Array.of(2))));

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, rs);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, cipher);
}

// RFC 8292: cabecera Authorization "vapid t=<JWT>, k=<clave pública>".
export async function vapidHeader(endpoint, { publicKey, privateKey, subject }) {
  const pub = b64urlDecode(publicKey);
  const key = await importPrivate(b64urlDecode(privateKey), pub, { name: "ECDSA", namedCurve: "P-256" }, ["sign"]);
  const part = (o) => b64urlEncode(enc.encode(JSON.stringify(o)));
  const unsigned = `${part({ typ: "JWT", alg: "ES256" })}.${part({
    aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject,
  })}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64urlEncode(sig)}, k=${publicKey}`;
}

// Envía un push. sub = { endpoint, p256dh, auth }. Devuelve la Response del servicio push.
export async function sendWebPush(sub, payload, vapid, { ttl = 86400, urgency = "high" } = {}) {
  const body = await encryptPayload(sub.p256dh, sub.auth, payload);
  return fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: await vapidHeader(sub.endpoint, vapid),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(ttl),
      urgency,
    },
    body,
  });
}
