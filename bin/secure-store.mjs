/** Encrypted OAuth records. The OS keyring owns the key; there is no file fallback. */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
export const STORAGE_ERROR = 'Secure credential storage is unavailable or damaged. Unlock the system keyring and restart RDH. No plaintext fallback is allowed.';
export class SecureStorageError extends Error {
    constructor() {
        super(STORAGE_ERROR);
        this.name = 'SecureStorageError';
    }
}
export const LOCK_ERROR = 'Timed out waiting for RDH credential initialization. Close other RDH DSH bridges and retry.';
export class KeyLockTimeoutError extends Error {
    constructor() {
        super(LOCK_ERROR);
        this.name = 'KeyLockTimeoutError';
    }
}
// The original bridge leaves an empty directory on abrupt exit. Allow twice
// its 30s startup watchdog before treating an unstamped directory as abandoned.
async function reclaim(lock) {
    try {
        const info = await lstat(lock);
        if (!info.isDirectory()) {
            throw new SecureStorageError();
        }
        const names = await readdir(lock);
        if (names.length === 0) {
            if (Date.now() - info.mtimeMs < 60_000) {
                return;
            }
            const current = await lstat(lock);
            if (current.ino !== info.ino ||
                current.dev !== info.dev ||
                current.mtimeMs !== info.mtimeMs) {
                return;
            }
        }
        else {
            const owner = names[0] ?? '';
            const match = /^owner-([1-9]\d*)-[0-9a-f]{32}$/.exec(owner);
            if (names.length !== 1 || !match) {
                return;
            }
            try {
                process.kill(Number(match[1]), 0);
                return;
            }
            catch (error) {
                if (!isMissingOrExists(error, 'ESRCH')) {
                    return;
                }
            }
            // Only remove the exact observed marker. A successor has a new nonce.
            await rmdir(join(lock, owner));
        }
        await rmdir(lock);
    }
    catch (error) {
        if (!isMissingOrExists(error, 'ENOENT') &&
            !isMissingOrExists(error, 'ENOTEMPTY') &&
            !isMissingOrExists(error, 'EEXIST')) {
            throw error;
        }
    }
}
async function releaseKeyLock(lock, marker) {
    await rmdir(marker);
    try {
        await rmdir(lock);
    }
    catch (error) {
        // Another contender can be stamping the directory or finishing cleanup.
        if (!isMissingOrExists(error, 'ENOENT') &&
            !isMissingOrExists(error, 'ENOTEMPTY') &&
            !isMissingOrExists(error, 'EEXIST')) {
            throw error;
        }
    }
}
async function acquireKeyLock(lock) {
    const deadline = Date.now() + 10_000;
    const marker = join(lock, 'owner-' + process.pid + '-' + randomBytes(16).toString('hex'));
    while (Date.now() < deadline) {
        try {
            await mkdir(lock, { mode: 0o700 });
        }
        catch (error) {
            if (!isMissingOrExists(error, 'EEXIST')) {
                throw error;
            }
            await reclaim(lock);
            await delay(50);
            continue;
        }
        // Another reclaimer may have removed the empty directory between mkdir
        // and stamping. Never enter a replacement directory owned by a contender.
        const info = await lstat(lock).catch((error) => {
            if (!isMissingOrExists(error, 'ENOENT')) {
                throw error;
            }
            return undefined;
        });
        if (!info) {
            continue;
        }
        if (!info.isDirectory()) {
            throw new SecureStorageError();
        }
        try {
            await mkdir(marker, { mode: 0o700 });
        }
        catch (error) {
            if (isMissingOrExists(error, 'ENOENT')) {
                continue;
            }
            throw error;
        }
        const current = await lstat(lock);
        if (current.ino === info.ino &&
            current.dev === info.dev &&
            (await readdir(lock)).length === 1) {
            return marker;
        }
        await releaseKeyLock(lock, marker);
        await delay(50);
    }
    throw new KeyLockTimeoutError();
}
export function credentialDirectory(env = process.env) {
    // A separate namespace deliberately never reads the old plaintext bridge cache.
    return resolve(env.MCP_REMOTE_CONFIG_DIR || join(homedir(), '.mcp-auth'), 'rdh-secure-v1');
}
async function systemEntry(account) {
    const { AsyncEntry } = await import('@napi-rs/keyring');
    // Require persistent Secret Service on Linux rather than switching to keyutils.
    return new AsyncEntry('Easelian RDH DSH', account, { linux: { store: 'secret-service' } });
}
export class SecureStore {
    directory;
    entryFactory;
    initialization;
    constructor(directory = credentialDirectory(), entryFactory = systemEntry) {
        this.directory = directory;
        this.entryFactory = entryFactory;
    }
    async ready() {
        await this.key();
    }
    key() {
        // Pin both the backend and its key for this process. Failures do not switch stores.
        this.initialization ??= this.initialize().catch((error) => {
            if (error instanceof KeyLockTimeoutError) {
                throw error;
            }
            throw new SecureStorageError();
        });
        return this.initialization;
    }
    async initialize() {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const info = await lstat(this.directory);
        if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new SecureStorageError();
        }
        await chmod(this.directory, 0o700);
        const canonical = await realpath(this.directory);
        const account = createHash('sha256').update(canonical).digest('hex');
        const entry = await this.entryFactory(account);
        const lock = join(this.directory, '.key-init-lock');
        const marker = await acquireKeyLock(lock);
        try {
            let value = await entry.getPassword(AbortSignal.timeout(10_000));
            if (value === null) {
                // Never replace a lost encryption key over existing credential records.
                if ((await readdir(this.directory)).some((name) => !name.startsWith('.'))) {
                    throw new SecureStorageError();
                }
                value = randomBytes(32).toString('base64');
                await entry.setPassword(value, AbortSignal.timeout(10_000));
                if ((await entry.getPassword(AbortSignal.timeout(10_000))) !== value) {
                    throw new SecureStorageError();
                }
            }
            if (!/^[A-Za-z0-9+/]{43}=$/u.test(value)) {
                throw new SecureStorageError();
            }
            return Buffer.from(value, 'base64');
        }
        finally {
            await releaseKeyLock(lock, marker);
        }
    }
    path(server, name) {
        if (!/^[a-zA-Z0-9_-]+$/u.test(server) || !/^[a-zA-Z0-9_.-]+$/u.test(name)) {
            throw new SecureStorageError();
        }
        return join(this.directory, `${server}_${name}`);
    }
    async read(server, name) {
        const key = await this.key();
        try {
            const file = await open(this.path(server, name), constants.O_RDONLY | constants.O_NOFOLLOW);
            let content;
            try {
                if (!(await file.stat()).isFile()) {
                    throw new SecureStorageError();
                }
                content = await file.readFile();
            }
            finally {
                await file.close();
            }
            if (content.length < 32 || content.subarray(0, 4).toString() !== 'RDH1') {
                throw new SecureStorageError();
            }
            const cipher = createDecipheriv('aes-256-gcm', key, content.subarray(4, 16));
            cipher.setAAD(Buffer.from(`${server}/${name}`));
            cipher.setAuthTag(content.subarray(16, 32));
            return Buffer.concat([cipher.update(content.subarray(32)), cipher.final()]).toString('utf8');
        }
        catch (error) {
            if (isMissingOrExists(error, 'ENOENT')) {
                return undefined;
            }
            throw new SecureStorageError();
        }
    }
    async write(server, name, value) {
        const key = await this.key();
        const target = this.path(server, name);
        const temp = `${target}.${randomBytes(12).toString('hex')}.tmp`;
        try {
            const nonce = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', key, nonce);
            cipher.setAAD(Buffer.from(`${server}/${name}`));
            const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
            const content = Buffer.concat([Buffer.from('RDH1'), nonce, cipher.getAuthTag(), encrypted]);
            const file = await open(temp, 'wx', 0o600);
            try {
                await file.writeFile(content);
                await file.sync();
            }
            finally {
                await file.close();
            }
            await rename(temp, target);
        }
        catch {
            throw new SecureStorageError();
        }
        finally {
            await rm(temp, { force: true }).catch(() => { });
        }
    }
    async remove(server, name) {
        await this.key();
        try {
            await rm(this.path(server, name), { force: true });
        }
        catch {
            throw new SecureStorageError();
        }
    }
}
function isMissingOrExists(error, code) {
    return error !== null && typeof error === 'object' && 'code' in error && error.code === code;
}
export const secureStore = new SecureStore();
