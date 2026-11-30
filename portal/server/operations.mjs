import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export function validateOperations(input) {
  if (!Array.isArray(input) || input.length > 50) throw new Error('Operations must be an array of at most 50 jobs.');
  const ids = new Set();
  return input.map((operation) => {
    if (!operation || typeof operation.id !== 'string' || !/^[a-z][a-z0-9-]{0,79}$/.test(operation.id) || ids.has(operation.id)) {
      throw new Error('Operations must have unique, stable ids.');
    }
    ids.add(operation.id);
    if (!Number.isInteger(operation.hour) || operation.hour < 0 || operation.hour > 23
      || !Number.isInteger(operation.minute) || operation.minute < 0 || operation.minute > 59) {
      throw new Error(`Invalid daily schedule for operation ${operation.id}.`);
    }
    if (typeof operation.url !== 'string') throw new Error(`Missing URL for operation ${operation.id}.`);
    const url = new URL(operation.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`Invalid URL for operation ${operation.id}.`);
    }
    return { id: operation.id, url: url.href, hour: operation.hour, minute: operation.minute };
  });
}

export async function loadOperations(file) {
  return validateOperations(JSON.parse(await readFile(file, 'utf8')));
}

async function loadKey(path) {
  let key;
  try { key = await readFile(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try { await writeFile(path, randomBytes(32), { flag: 'wx', mode: 0o600 }); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; }
    key = await readFile(path);
  }
  if (key.length !== 32) throw new Error('The ssPortal operations key must contain exactly 32 bytes.');
  return key.toString('hex');
}

export function createOperations({ operations = [], keyPath, logger, fetchImpl = globalThis.fetch, timeoutMs = 5000 }) {
  const jobs = validateOperations(operations);
  const timers = new Map();
  const pending = new Set();
  const controller = new AbortController();
  let running = false;
  let key;

  function schedule(job) {
    const now = new Date();
    const next = new Date(now);
    next.setHours(job.hour, job.minute, 0, 0);
    if (next <= now) {
      next.setDate(next.getDate() + 1);
      next.setHours(job.hour, job.minute, 0, 0);
    }
    const timer = setTimeout(() => {
      const request = execute(job);
      pending.add(request);
      void request.finally(() => pending.delete(request));
    }, next.getTime() - now.getTime());
    timer.unref();
    timers.set(job.id, timer);
  }

  async function execute(job) {
    try {
      const response = await fetchImpl(job.url, {
        method: 'POST', redirect: 'error',
        headers: { 'x-ssportal-operation-key': key },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error(`Operation ${job.id} returned HTTP ${response.status}.`);
      logger.info({ operation: job.id }, 'ssPortal scheduled operation completed');
    } catch (error) {
      if (!controller.signal.aborted) logger.error({ err: error, operation: job.id }, 'ssPortal scheduled operation failed');
    } finally {
      if (running) schedule(job);
    }
  }

  return {
    async start() {
      if (running) return;
      if (controller.signal.aborted) throw new Error('The operations scheduler has been closed.');
      if (jobs.length) key = await loadKey(keyPath);
      running = true;
      for (const job of jobs) schedule(job);
    },
    async close() {
      running = false;
      for (const timer of timers.values()) clearTimeout(timer);
      controller.abort();
      await Promise.allSettled(pending);
    },
  };
}
