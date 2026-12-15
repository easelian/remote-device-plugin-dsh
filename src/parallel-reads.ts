/** DSH classifies each registered definition before the approval and execution hooks. */
type Execute = (args: unknown, execution: { signal: AbortSignal }) => Promise<unknown>;
interface Tool {
  name: string;
  execute: Execute;
  isConcurrencySafe?: (args: unknown) => boolean;
}

export interface ToolScope {
  tools: {
    registered?(name: string): Tool | undefined;
    get?(name: string): Tool | undefined;
  };
  on(event: 'tools/change', refresh: () => void): unknown;
  effect(setup: () => () => void): unknown;
}

// Keep stateful reads (browser, jobs, search and history) exclusive.
const READS = [
  'device_info',
  'file_info',
  'list_directory',
  'read_file',
  'read_file_chunk',
  'read_multiple_files',
];

function independent(tool: string, args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return false;
  }
  const input = args as Record<string, unknown>;
  const text = (value: unknown) => typeof value === 'string' && value.length > 0;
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
  private readonly pending = new Map<string, Set<() => void>>();
  private readonly running = new Map<string, number>();
  private readonly stop = new AbortController();
  private active = 0;

  constructor(
    private readonly limit: number,
    private readonly perDevice: number,
  ) {}

  close(): void {
    this.stop.abort();
  }

  private nextDevice(): [string, Set<() => void>] | undefined {
    for (const entry of this.pending) {
      if ((this.running.get(entry[0]) ?? 0) < this.perDevice) {
        return entry;
      }
    }
    return undefined;
  }

  private drain(): void {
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

  private acquire(id: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      const queue = this.pending.get(id) ?? new Set<() => void>();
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

  async run(id: string, signal: AbortSignal, call: () => Promise<unknown>): Promise<unknown> {
    const waiting = AbortSignal.any([signal, this.stop.signal]);
    await this.acquire(id, waiting);
    try {
      waiting.throwIfAborted();
      return await call();
    } finally {
      this.active--;
      const remaining = (this.running.get(id) ?? 1) - 1;
      if (remaining) {
        this.running.set(id, remaining);
      } else {
        this.running.delete(id);
      }
      this.drain();
    }
  }
}

/** Track MCP discovery and replacement without replacing the registry or the host scheduler. */
export function attachReads(
  scope: ToolScope,
  server: string,
  limit: number,
  perDevice: number,
  enabled: () => boolean,
): void {
  const tools = scope.tools;
  const lookup = tools.registered ?? tools.get;
  if (!lookup) {
    return;
  }
  const pool = new ReadPool(limit, perDevice);
  const active = new Map<string, { tool: Tool; restore: () => void }>();
  const refresh = () => {
    for (const raw of READS) {
      const name = `mcp__${server}__${raw}`;
      let tool: Tool | undefined;
      try {
        tool = lookup.call(tools, name);
      } catch {
        // DSH may be between root registries during a profile reload.
        tool = undefined;
      }
      const prior = active.get(name);
      if (prior?.tool === tool) {
        continue;
      }
      prior?.restore();
      active.delete(name);
      if (
        !tool ||
        tool.name !== name ||
        tool.isConcurrencySafe !== undefined ||
        !Object.isExtensible(tool) ||
        Object.getOwnPropertyDescriptor(tool, 'execute')?.writable !== true
      ) {
        continue;
      }
      const original = tool.execute;
      const classify = (args: unknown) => enabled() && independent(raw, args);
      const execute: Execute = (args, exec) => {
        const device = (args as { device_id?: unknown } | null)?.device_id;
        return pool.run(typeof device === 'string' ? device : '', exec.signal, () =>
          original.call(tool, args, exec),
        );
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
