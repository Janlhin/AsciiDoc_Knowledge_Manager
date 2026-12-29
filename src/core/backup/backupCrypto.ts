/**
 * Optional archive encryption for off-disk backups.
 *
 * AES-GCM (256-bit) through the WebCrypto subtle platform — no npm dependency.
 * The password and the one-time recovery code never touch disk: they live only
 * for the duration of the encrypt/decrypt call. The recovery code is shown once
 * and must be copied away; losing both the password and the code means the
 * archive cannot be recovered.
 *
 * Envelope (one file):
 *   magic(8) | u32 BE header length | header JSON (UTF-8) | ciphertext
 * The header holds two wrapped copies of a random data key (one under a
 * password-derived KEK, one under a recovery-code-derived KEK), the data-key
 * nonce and the ciphertext, each base64-encoded.
 */

export const MAGIC = new TextEncoder().encode("ADKMENC1");
const KDF_ITERATIONS = 200_000;
const KEY_BITS = 256;
const NONCE_BYTES = 12;
const SALT_BYTES = 16;

function b64encode(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(bin);
}

function b64decode(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

/** Normalize a typed recovery code: trim, uppercase, drop separators and space. */
function normalizeCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

const BASE32_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"; // Crockford (no I/L/O/U)

/** Generate a one-time recovery code, grouped as `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`. */
export function generateRecoveryCode(): string {
  const bytes = randomBytes(15); // 120 bits → 24 base32 characters
  let bits = "";
  for (const b of bytes) bits += b.toString(2).padStart(8, "0");
  let chars = "";
  for (let i = 0; i + 5 <= bits.length; i += 5) {
    chars += BASE32_ALPHABET[Number.parseInt(bits.slice(i, i + 5), 2)];
  }
  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += 4) groups.push(chars.slice(i, i + 4));
  return groups.join("-");
}

async function deriveKek(secret: string, salt: Uint8Array): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret) as BufferSource,
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt as BufferSource, iterations: KDF_ITERATIONS, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: KEY_BITS },
    false,
    ["encrypt", "decrypt"],
  );
}

async function rawAesKey(keyBytes: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

interface WrappedSecret {
  salt: string;
  nonce: string;
  wrap: string;
}

async function wrapDataKey(secret: string, dataKey: Uint8Array): Promise<WrappedSecret> {
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const kek = await deriveKek(secret, salt);
  const wrapped = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, kek, dataKey as BufferSource),
  );
  return { salt: b64encode(salt), nonce: b64encode(nonce), wrap: b64encode(wrapped) };
}

async function unwrapDataKey(entry: WrappedSecret, secret: string): Promise<Uint8Array> {
  const kek = await deriveKek(secret, b64decode(entry.salt));
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(entry.nonce) as BufferSource },
    kek,
    b64decode(entry.wrap) as BufferSource,
  );
  return new Uint8Array(plain);
}

/** True when the bytes carry an encrypted archive envelope. */
export function isEncryptedArchive(bytes: Uint8Array): boolean {
  if (bytes.length < MAGIC.length) return false;
  for (let i = 0; i < MAGIC.length; i += 1) {
    if (bytes[i] !== MAGIC[i]) return false;
  }
  return true;
}

/**
 * Encrypt a plain archive. The password and recovery code are used only here
 * and are never persisted. Throws on an empty password or a short code.
 */
export async function encryptArchive(
  plaintext: Uint8Array,
  password: string,
  recoveryCode: string,
): Promise<Uint8Array> {
  if (password === "") throw new Error("encryption password is empty");
  const code = normalizeCode(recoveryCode);
  if (code.length < 8) throw new Error("recovery code is too short");

  const dataKey = randomBytes(32);
  const nonce = randomBytes(NONCE_BYTES);
  const dataKeyHandle = await rawAesKey(dataKey);
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, dataKeyHandle, plaintext as BufferSource),
  );

  const pw = await wrapDataKey(password, dataKey);
  const codeEntry = await wrapDataKey(code, dataKey);

  const header = {
    v: 1,
    alg: "A256GCM",
    kdf: "PBKDF2-SHA256",
    pw,
    code: codeEntry,
    nonce: b64encode(nonce),
    ct: b64encode(ct),
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));

  const out = new Uint8Array(MAGIC.length + 4 + headerBytes.length);
  let o = 0;
  out.set(MAGIC, o);
  o += MAGIC.length;
  new DataView(out.buffer, out.byteOffset).setUint32(o, headerBytes.length, false);
  o += 4;
  out.set(headerBytes, o);
  return out;
}

/**
 * Decrypt an envelope with either the password or the recovery code. Throws
 * when neither unwraps the data key (wrong credential or tampered archive).
 */
export async function decryptArchive(
  envelope: Uint8Array,
  credential: { password?: string; recoveryCode?: string },
): Promise<Uint8Array> {
  if (!isEncryptedArchive(envelope)) throw new Error("not an encrypted archive");

  const view = new DataView(envelope.buffer, envelope.byteOffset, envelope.byteLength);
  const headerLen = view.getUint32(MAGIC.length, false);
  const headerStart = MAGIC.length + 4;
  // Explicit bounds check before slicing: a truncated, tampered or malicious
  // length must surface as a clear "corrupted archive" error instead of an
  // opaque JSON.parse failure. `subarray` clamps to the end, so this guards
  // the contract, not a memory-safety violation.
  if (headerLen === 0 || headerStart + headerLen > envelope.length) {
    throw new Error("encrypted archive is corrupted: header length out of bounds");
  }
  const header = JSON.parse(
    new TextDecoder().decode(envelope.subarray(headerStart, headerStart + headerLen)),
  ) as {
    pw: WrappedSecret;
    code: WrappedSecret;
    nonce: string;
    ct: string;
  };

  let dataKey: Uint8Array | null = null;
  if (credential.password !== undefined && credential.password !== "") {
    try {
      dataKey = await unwrapDataKey(header.pw, credential.password);
    } catch {
      dataKey = null;
    }
  }
  if (dataKey === null && credential.recoveryCode !== undefined && credential.recoveryCode !== "") {
    try {
      dataKey = await unwrapDataKey(header.code, normalizeCode(credential.recoveryCode));
    } catch {
      dataKey = null;
    }
  }
  if (dataKey === null) throw new Error("invalid password or recovery code");

  const key = await rawAesKey(dataKey);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64decode(header.nonce) as BufferSource },
    key,
    b64decode(header.ct) as BufferSource,
  );
  return new Uint8Array(plain);
}
