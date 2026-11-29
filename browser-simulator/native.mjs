import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { z } from 'zod';
import { inputSchema, touchInputSchema, udidSchema } from '../src/shared/protocol.ts';
import { baguetteEnvironment } from '../src/server/baguette-runtime.ts';

const execute = promisify(execFile);
const xcrun = '/usr/bin/xcrun';
export const viewerActionSchema = inputSchema;
export const actionSchema = z.discriminatedUnion('type', inputSchema.options.filter(option => option !== touchInputSchema));

async function mappedSimulator(checkout) {
  if (!isAbsolute(checkout)) throw new Error('Use the absolute path to the Dapital iOS checkout.');
  const candidates = [join(checkout, 'dappios'), checkout];
  let ios;
  for (const candidate of candidates) {
    try { await access(join(candidate, 'hbay/simulator-checkout-mapping.json')); ios = candidate; break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!ios) throw new Error('Use the Dapital client checkout or its dappios directory.');
  const { stdout } = await execute('/usr/bin/python3', [join(ios, 'scripts/agent-ios.py'), 'resolve'], {
    cwd: ios, timeout: 15000,
  });
  return JSON.parse(stdout).simulator;
}

async function namedSimulator(name) {
  const { stdout } = await execute(xcrun, ['simctl', 'list', 'devices', 'available', '-j'], { timeout: 15000 });
  const devices = Object.entries(JSON.parse(stdout).devices)
    .filter(([runtime]) => runtime.startsWith('com.apple.CoreSimulator.SimRuntime.iOS-'))
    .flatMap(([, devices]) => devices);
  const matches = devices.filter(device => device.name === name && device.isAvailable !== false);
  if (matches.length !== 1) {
    throw new Error(matches.length ? `More than one iOS simulator is named ${name}.` : `No available iOS simulator is named ${name}.`);
  }
  return matches[0];
}

export async function resolveSimulator(checkout, simulatorName) {
  const simulator = simulatorName === undefined ? await mappedSimulator(checkout) : await namedSimulator(simulatorName);
  udidSchema.parse(simulator.udid);
  if (simulator.state === 'Shutdown') await execute(xcrun, ['simctl', 'boot', simulator.udid], { timeout: 30000 });
  if (simulator.state !== 'Booted') await execute(xcrun, ['simctl', 'bootstatus', simulator.udid, '-b'], { timeout: 120000 });
  return simulator;
}

// These children handle one line at a time. A failed exchange discards the
// child so a late reply can never be mistaken for the next command's result.
function lineProcess(spawnChild, label, timeout) {
  let current;
  function close() {
    const previous = current;
    current = undefined;
    previous?.lines.close();
    previous?.child.kill();
  }
  function start() {
    if (current) return current;
    const child = spawnChild();
    const lines = createInterface({ input: child.stdout });
    const done = () => { if (current?.child === child) close(); };
    child.on('error', done);
    child.on('close', done);
    child.stdin.on('error', done);
    lines.on('error', done);
    current = { child, lines };
    return current;
  }
  async function query(line) {
    const process = start();
    const cancel = new AbortController();
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([deadline, cancel.signal]);
    try {
      const reply = Promise.race([
        once(process.lines, 'line', { signal }).then(([value]) => value),
        once(process.lines, 'close', { signal }).then(() => { throw new Error(`${label} closed.`); }),
      ]);
      process.child.stdin.write(line + '\n');
      return await reply;
    } catch (error) {
      if (current === process) close();
      if (deadline.aborted) throw new Error(`${label} timed out.`);
      throw error;
    } finally { cancel.abort(); }
  }
  return { start, query, close };
}

export async function simulatorNative(executable, udid) {
  await access(executable);
  const env = await baguetteEnvironment(executable, AbortSignal.timeout(8000));
  env.MOBILE_DEV_TELEMETRY = 'off';
  for (const name of ['USER_ID', 'SESSION_ID', 'RELEASE', 'ENVIRONMENT', 'CACHE']) delete env[`MOBILE_DEV_NATIVE_${name}`];
  const argsFor = (command, args) => [command, '--udid', udid, ...args];
  const run = (command, args = [], options = {}) => execute(executable, argsFor(command, args), {
    env, timeout: 15000, maxBuffer: 8 * 1024 * 1024, ...options,
  });
  const start = (command, args, environment) => {
    const child = spawn(command, args, { env: environment, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr.resume();
    return child;
  };
  const owner = lineProcess(
    () => start(xcrun, ['simctl', 'spawn', udid, join(dirname(executable), 'InputOwner')]),
    'Device Hub input check', 5000,
  );
  const input = lineProcess(() => start(executable, argsFor('input', []), env), 'Simulator input', 6000);
  async function readOwner() {
    const value = await owner.query('');
    if (value !== '0' && value !== '1') {
      owner.close();
      throw new Error('Could not check Device Hub input.');
    }
    return value;
  }
  async function checkOwner() {
    if (await readOwner() === '1') {
      throw new Error('Device Hub owns input. Close its window for this simulator, then reclaim input.');
    }
  }
  input.start();
  let queue = readOwner().catch(() => {});
  let queued = 0;
  let closed = false;
  let recovery;
  function send(message) {
    if (closed || recovery || queued >= 32) return Promise.reject(new Error('Simulator input is unavailable or busy.'));
    queued++;
    const result = queue.then(async () => {
      if (closed) throw new Error('Simulator session is closed.');
      await checkOwner();
      if (closed) throw new Error('Simulator session is closed.');
      const reply = await input.query(JSON.stringify(message));
      let ack;
      try { ack = JSON.parse(reply); }
      catch {
        input.close();
        throw new Error('Simulator input returned an invalid response.');
      }
      if (typeof ack?.ok !== 'boolean') {
        input.close();
        throw new Error('Simulator input returned an invalid response.');
      }
      if (!ack.ok) throw new Error(ack.error || 'Simulator rejected the input.');
    });
    queue = result.catch(() => {}).finally(() => { queued--; });
    return result;
  }
  return {
    stream: () => start(executable, argsFor('stream', ['--format', 'mjpeg', '--fps', '20', '--scale', '2']), env),
    send,
    reclaim() {
      recovery ??= (async () => {
        await queue;
        if (closed) throw new Error('Simulator session is closed.');
        if (await readOwner() !== '1') return;
        input.close();
        await run('heal', [], { timeout: 45000 });
        await checkOwner();
      })().finally(() => { recovery = undefined; });
      return recovery;
    },
    async screenshot() {
      return (await run('screenshot', ['--format', 'jpg', '--scale', '2'], { encoding: 'buffer' })).stdout;
    },
    async inspect() { return JSON.parse((await run('describe-ui')).stdout); },
    dispose() { closed = true; input.close(); owner.close(); },
  };
}
