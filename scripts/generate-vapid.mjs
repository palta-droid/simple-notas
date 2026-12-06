// Genera un par de claves VAPID (P-256) para Web Push, en base64url.
// Uso: node scripts/generate-vapid.mjs [mailto:tu@correo]
// No necesita dependencias (Node 18+ trae WebCrypto).
const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const b64url = (buf) => Buffer.from(buf).toString("base64url");
const publicKey = b64url(await crypto.subtle.exportKey("raw", kp.publicKey)); // 65 bytes: 0x04 || x || y
const privateKey = (await crypto.subtle.exportKey("jwk", kp.privateKey)).d;     // 32 bytes (d)
const subject = process.argv[2] || "mailto:tu-correo@ejemplo.com";

console.log(`# Para desarrollo local, agrega a .dev.vars:
VAPID_PUBLIC_KEY=${publicKey}
VAPID_PRIVATE_KEY=${privateKey}
VAPID_SUBJECT=${subject}

# Para producción (pega cada valor cuando lo pida):
#   npx wrangler secret put VAPID_PUBLIC_KEY
#   npx wrangler secret put VAPID_PRIVATE_KEY
#   npx wrangler secret put VAPID_SUBJECT
# Si cambias las claves, cada dispositivo debe volver a activar las notificaciones.`);
