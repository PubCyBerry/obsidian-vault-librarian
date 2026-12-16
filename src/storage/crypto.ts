// Passphrase sealing for what this plugin carries between devices through the vault's own sync.
// The same format as Google Calendar Tasks Sync, so one passphrase serves both. WebCrypto only,
// so it runs unchanged on desktop and on phones.

function base64url(bytes: Uint8Array): string {
	let s = '';
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(s: string): Uint8Array<ArrayBuffer> {
	const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
	return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const PREFIX = 'enc1.';
/** OWASP's recommended work factor for PBKDF2-HMAC-SHA256. Paid once per salt per run. */
const ITERATIONS = 600_000;

/**
 * The keys derived from the passphrase in use, by salt, oldest first (issue #100): a derivation
 * takes a quarter of a second on a computer and seconds on a phone. In memory only.
 */
let derived: KeyCache | null = null;

interface KeyCache {
	passphrase: string;
	keys: Map<string, Promise<CryptoKey>>;
	/**
	 * The salt new values are sealed with: of the first value the passphrase opened, or the first
	 * one sealed. Never of a value that did not open, which anyone may have written.
	 */
	salt?: string;
}

/** Drops the derived keys: the passphrase changed, or no longer opens what this device holds. */
export function forgetKeys(): void {
	derived = null;
}

function cacheOf(passphrase: string): KeyCache {
	if (derived?.passphrase !== passphrase) derived = { passphrase, keys: new Map() };
	return derived;
}

function keyFor(cache: KeyCache, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
	const { keys, passphrase } = cache;
	const id = base64url(salt);
	let key = keys.get(id);
	if (!key) {
		key = deriveKey(passphrase, salt);
		keys.set(id, key);
		// A derivation that failed is made again the next time.
		key.catch(() => keys.delete(id));
	}
	return key;
}

async function deriveKey(passphrase: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
	const raw = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(passphrase),
		'PBKDF2',
		false,
		['deriveKey'],
	);
	return crypto.subtle.deriveKey(
		{ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: ITERATIONS },
		raw,
		{ name: 'AES-GCM', length: 256 },
		false,
		['encrypt', 'decrypt'],
	);
}

/**
 * `enc1.<salt>.<iv>.<ciphertext>` (base64url). PBKDF2-SHA256 to AES-256-GCM, a fresh IV every
 * time. The salt is that of the first value the passphrase opened in this run, which is the
 * sealed settings' once they are open: what the devices seal then opens with one derivation.
 */
export async function encrypt(plain: string, passphrase: string): Promise<string> {
	const cache = cacheOf(passphrase);
	const salt = cache.salt
		? fromBase64url(cache.salt)
		: crypto.getRandomValues(new Uint8Array(16));
	cache.salt ??= base64url(salt);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const key = await keyFor(cache, salt);
	const ct = new Uint8Array(
		await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)),
	);
	return `${PREFIX}${base64url(salt)}.${base64url(iv)}.${base64url(ct)}`;
}

/** Rejects on a wrong passphrase or a damaged value (GCM authenticates the ciphertext). */
export async function decrypt(value: string, passphrase: string): Promise<string> {
	if (!value.startsWith(PREFIX)) throw new Error('Not a sealed value.');
	const [salt, iv, ct] = value.slice(PREFIX.length).split('.').map(fromBase64url);
	if (!salt || !iv || !ct) throw new Error('Malformed sealed value.');
	const cache = cacheOf(passphrase);
	const key = await keyFor(cache, salt);
	const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
	cache.salt ??= base64url(salt);
	return new TextDecoder().decode(plain);
}
