// Shared helpers for the agy-bridge CLI and broker.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.1';

/** CLI exit codes, keyed by job status, so a relay agent can branch without parsing prose. */
export const EXIT = { done: 0, failed: 1, bridge_error: 2, needs_approval: 10, running: 11, cancelled: 12, needs_input: 13 };

export function getPaths() {
  const home = process.env.AGY_BRIDGE_HOME || path.join(os.homedir(), '.agy-bridge');
  const p = {
    home,
    brokerFile: path.join(home, 'broker.json'),
    lockFile: path.join(home, 'broker.lock'),
    brokerLog: path.join(home, 'broker.log'),
    agyStderr: path.join(home, 'agy-acp.stderr.log'),
    sessionsFile: path.join(home, 'sessions.json'),
    jobsDir: path.join(home, 'jobs'),
  };
  fs.mkdirSync(p.jobsDir, { recursive: true });
  return p;
}

/**
 * Respell a path the way native Windows tools expect, without resolving it.
 * agy reports locations as /C:/x (or file:///C:/x) and Git Bash hands out /c/x;
 * both mean C:\x.
 */
export function nativeSpelling(p) {
  if (!p) return p;
  let s = String(p);
  if (process.platform !== 'win32') return s.replace(/^file:\/\//i, '');
  s = s.replace(/^file:\/\/\/?/i, '/');
  let m = /^\/([a-zA-Z]):([\\/].*)?$/.exec(s);
  if (m) return `${m[1].toUpperCase()}:${(m[2] || '\\').replace(/\//g, '\\')}`;
  m = /^\/([a-zA-Z])(\/.*)?$/.exec(s);
  if (m) return `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\//g, '\\')}`;
  return s;
}

/** Absolute native path (relative paths resolve against this process's cwd). */
export function toNativePath(p) {
  return p ? path.resolve(nativeSpelling(p)) : p;
}

/** True when `child` is `parent` or lies inside it (case-insensitive on Windows). */
export function isInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(toNativePath(parent), toNativePath(child));
  // "..." or "..foo" are ordinary names inside parent; only ".." itself or "../x" escape it.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJson(file, value) {
  const text = JSON.stringify(value, null, 2);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text); // Windows can refuse the rename while another process has the file open
    fs.rmSync(tmp, { force: true });
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * JSON over HTTP to the local broker. node:http (not fetch) because fetch gives up
 * on responses that take longer than 300s to start, and /wait is a long poll.
 */
export function httpJson({ port, token, method, pathname, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        agent: false, // no keep-alive socket holding the CLI process open
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          ...(data ? { 'content-length': data.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = text ? JSON.parse(text) : {};
          } catch {
            json = { error: text };
          }
          if (res.statusCode >= 400) {
            const err = new Error(json.error || `broker answered HTTP ${res.statusCode}`);
            err.httpStatus = res.statusCode;
            reject(err);
          } else resolve(json);
        });
      },
    );
    req.on('error', reject);
    if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error('broker request timed out')));
    if (data) req.write(data);
    req.end();
  });
}
