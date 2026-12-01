// Minimal Agent Client Protocol (ACP) client: JSON-RPC 2.0 over the agent's
// stdin/stdout, one JSON object per line. Covers only what agy-bridge needs.
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import readline from 'node:readline';

/**
 * Events:
 *   'notification' (method, params)   agent → client notification (e.g. session/update)
 *   'request'      (id, method, params)  agent → client request that needs respond()/respondError()
 *   'close'        (Error)             the agent process is gone; pending requests were rejected
 */
export class AcpConnection extends EventEmitter {
  constructor({ command, args = [], cwd, env, stderrFile }) {
    super();
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env ?? process.env;
    this.stderrFile = stderrFile;
    this.nextId = 1;
    this.pending = new Map();
    this.proc = null;
    this.closed = false;
  }

  get alive() {
    return !!this.proc && !this.closed;
  }

  start() {
    const stderr = this.stderrFile ? fs.openSync(this.stderrFile, 'a') : 'ignore';
    this.proc = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', stderr],
      windowsHide: true,
    });
    if (typeof stderr === 'number') fs.closeSync(stderr); // the child holds its own handle now
    this.proc.on('error', (err) => this.#close(err));
    this.proc.on('exit', (code, signal) => this.#close(new Error(`agy acp exited (code ${code}, signal ${signal})`)));
    this.proc.stdin.on('error', () => {}); // a write after exit surfaces through 'exit' instead
    readline
      .createInterface({ input: this.proc.stdout, crlfDelay: Infinity })
      .on('line', (line) => this.#onLine(line));
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try {
        this.#send({ id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    this.#send({ method, params });
  }

  respond(id, result) {
    this.#send({ id, result });
  }

  respondError(id, code, message) {
    this.#send({ id, error: { code, message } });
  }

  /** Close stdin (agy exits on EOF), then force-kill the process tree if it lingers. */
  stop(graceMs = 1500) {
    if (!this.alive) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#killTree();
        resolve();
      }, graceMs);
      this.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.proc.stdin.end();
      } catch {
        /* already gone */
      }
    });
  }

  /** On Windows a plain kill leaves agy's children (shells, MCP servers) running. */
  #killTree() {
    try {
      if (process.platform === 'win32' && this.proc.pid) {
        spawnSync('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else this.proc.kill();
    } catch {
      /* already gone */
    }
  }

  #send(message) {
    if (this.closed) throw new Error('ACP connection is closed');
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  }

  #onLine(line) {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      this.emit('noise', text);
      return;
    }
    const hasId = msg.id !== undefined && msg.id !== null;
    if (msg.method && hasId) this.emit('request', msg.id, msg.method, msg.params ?? {});
    else if (msg.method) this.emit('notification', msg.method, msg.params ?? {});
    else if (hasId) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `ACP error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        waiter.reject(err);
      } else waiter.resolve(msg.result ?? null);
    }
  }

  #close(err) {
    if (this.closed) return;
    this.closed = true;
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
    this.emit('close', err);
  }
}
