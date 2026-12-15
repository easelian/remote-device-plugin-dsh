// Keep stateful reads (browser, jobs, search and history) exclusive.
const READS = [
    'device_info',
    'file_info',
    'list_directory',
    'read_file',
    'read_file_chunk',
    'read_multiple_files',
];
function independent(tool, args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return false;
    }
    const input = args;
    const text = (value) => typeof value === 'string' && value.length > 0;
    if (!text(input.device_id)) {
        return false;
    }
    if (tool === 'device_info') {
        return true;
    }
    if (!text(input.root)) {
        return false;
    }
    if (tool === 'read_multiple_files') {
        return Array.isArray(input.paths) && input.paths.length > 0 && input.paths.every(text);
    }
    return (tool === 'list_directory' && input.path === undefined) || text(input.path);
}
/** Queue by device, handing out global and device capacity together. */
class ReadPool {
    limit;
    perDevice;
    pending = new Map();
    running = new Map();
    stop = new AbortController();
    active = 0;
    constructor(limit, perDevice) {
        this.limit = limit;
        this.perDevice = perDevice;
    }
    close() {
        this.stop.abort();
    }
    nextDevice() {
        for (const entry of this.pending) {
            if ((this.running.get(entry[0]) ?? 0) < this.perDevice) {
                return entry;
            }
        }
        return undefined;
    }
    drain() {
        while (this.active < this.limit && !this.stop.signal.aborted) {
            // A saturated device keeps its place but cannot block other devices.
            const next = this.nextDevice();
            if (!next) {
                return;
            }
            const [id, queue] = next;
            const start = queue.values().next().value;
            this.pending.delete(id);
            if (start) {
                queue.delete(start);
                if (queue.size) {
                    this.pending.set(id, queue);
                }
                this.active++;
                this.running.set(id, (this.running.get(id) ?? 0) + 1);
                start();
            }
        }
    }
    acquire(id, signal) {
        signal.throwIfAborted();
        return new Promise((resolve, reject) => {
            const queue = this.pending.get(id) ?? new Set();
            const cancel = () => {
                queue.delete(start);
                if (!queue.size) {
                    this.pending.delete(id);
                }
                reject(signal.reason);
            };
            const start = () => {
                signal.removeEventListener('abort', cancel);
                resolve();
            };
            queue.add(start);
            this.pending.set(id, queue);
            signal.addEventListener('abort', cancel, { once: true });
            this.drain();
        });
    }
    async run(id, signal, call) {
        const waiting = AbortSignal.any([signal, this.stop.signal]);
        await this.acquire(id, waiting);
        try {
            waiting.throwIfAborted();
            return await call();
        }
        finally {
            this.active--;
            const remaining = (this.running.get(id) ?? 1) - 1;
            if (remaining) {
                this.running.set(id, remaining);
            }
            else {
                this.running.delete(id);
            }
            this.drain();
        }
    }
}
/** Track MCP discovery and replacement without replacing the registry or the host scheduler. */
export function attachReads(scope, server, limit, perDevice, enabled) {
    const tools = scope.tools;
    const lookup = tools.registered ?? tools.get;
    if (!lookup) {
        return;
    }
    const pool = new ReadPool(limit, perDevice);
    const active = new Map();
    const refresh = () => {
        for (const raw of READS) {
            const name = `mcp__${server}__${raw}`;
            let tool;
            try {
                tool = lookup.call(tools, name);
            }
            catch {
                // DSH may be between root registries during a profile reload.
                tool = undefined;
            }
            const prior = active.get(name);
            if (prior?.tool === tool) {
                continue;
            }
            prior?.restore();
            active.delete(name);
            if (!tool ||
                tool.name !== name ||
                tool.isConcurrencySafe !== undefined ||
                !Object.isExtensible(tool) ||
                Object.getOwnPropertyDescriptor(tool, 'execute')?.writable !== true) {
                continue;
            }
            const original = tool.execute;
            const classify = (args) => enabled() && independent(raw, args);
            const execute = (args, exec) => {
                const device = args?.device_id;
                return pool.run(typeof device === 'string' ? device : '', exec.signal, () => original.call(tool, args, exec));
            };
            tool.execute = execute;
            if (limit > 1) {
                tool.isConcurrencySafe = classify;
            }
            active.set(name, {
                tool,
                restore() {
                    if (tool.execute === execute) {
                        tool.execute = original;
                    }
                    if (tool.isConcurrencySafe === classify) {
                        delete tool.isConcurrencySafe;
                    }
                },
            });
        }
    };
    scope.on('tools/change', refresh);
    scope.effect(() => {
        refresh();
        return () => {
            pool.close();
            for (const entry of active.values()) {
                entry.restore();
            }
            active.clear();
        };
    });
}
