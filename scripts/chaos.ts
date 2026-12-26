import { execFileSync } from 'node:child_process';
import { runLoad } from './load.ts';

const FAULTS = { FAULT_ERROR_RATE: '0.05', FAULT_LOST_RESPONSE_RATE: '0.05', FAULT_DELAY_MS: '1200' };
const NO_FAULTS = { FAULT_ERROR_RATE: '0', FAULT_LOST_RESPONSE_RATE: '0', FAULT_DELAY_MS: '0' };
const DOWNTIME_MS = 3000;
const FREEZE_MS = 5000; // longer than the services' database time limits

function compose(args: string[], env = {}): void {
  execFileSync('docker', ['compose', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
}

// `up` recreates the container when its environment changed, and starts it if it is down.
const startWallet = (faults: object) => compose(['up', '-d', '--no-deps', 'wallet'], faults);
// Keeps the same container, and so its data and logs. Does nothing if it is running. --no-deps: right
// after a freeze Docker still calls Postgres unhealthy, and would refuse to start what depends on it.
const start = (service: string) => compose(['up', '-d', '--no-deps', '--no-recreate', service]);

// /ready also checks the service's database.
const walletReady = () => ready('http://localhost:3001/ready');
const gameReady = () => ready('http://localhost:3002/ready');

async function ready(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(url).then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not become ready within 30 s`);
}

// SIGKILL: no clean shutdown. Open transactions are cut off and memory is lost.
async function killAndRestart(service: string, waitUntilReady = async () => {}): Promise<void> {
  compose(['kill', service]);
  console.log(`Killed: ${service}`);
  await new Promise((r) => setTimeout(r, DOWNTIME_MS));
  start(service);
  await waitUntilReady();
  console.log(`Back:   ${service}`);
}

// It stops answering, but its connections stay open: nothing tells the others it is gone.
async function freeze(service: string): Promise<void> {
  compose(['pause', service]);
  console.log(`Frozen: ${service}`);
  await new Promise((r) => setTimeout(r, FREEZE_MS));
  compose(['unpause', service]);
  await Promise.all([walletReady(), gameReady()]);
  console.log(`Back:   ${service}`);
}

function restoreAll(): void {
  for (const service of ['postgres', 'queue']) {
    try {
      compose(['unpause', service]);
    } catch {
      // it was not frozen
    }
  }
  for (const service of ['postgres', 'queue', 'game', 'reporting']) start(service);
  startWallet(NO_FAULTS);
}

// Ctrl+C must not leave anything dead, or the wallet faulty.
process.once('SIGINT', () => {
  restoreAll();
  process.exit(130);
});

try {
  console.log('Starting the wallet with faults:', FAULTS);
  startWallet(FAULTS);
  await walletReady();
  await runLoad('chaos', async () => {
    await killAndRestart('wallet', walletReady);
    await killAndRestart('postgres', walletReady); // both services must reconnect by themselves
    await freeze('postgres');
    // The rounds the game was playing are finished by recovery. Load waits for reporting to catch up.
    // The queue is frozen, not killed: ElasticMQ would lose its messages, which real SQS doesn't. The
    // wallet can't tell whether its events arrived, sends them again, and so creates duplicates.
    await Promise.all([killAndRestart('game', gameReady), killAndRestart('reporting'), freeze('queue')]);
  });
} finally {
  restoreAll();
  await walletReady(); // so the next command doesn't hit a restarting wallet
  console.log('Wallet faults switched off');
}
