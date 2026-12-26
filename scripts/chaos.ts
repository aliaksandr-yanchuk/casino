import { execFileSync } from 'node:child_process';
import { runLoad } from './load.ts';

const FAULTS = { FAULT_ERROR_RATE: '0.05', FAULT_LOST_RESPONSE_RATE: '0.05', FAULT_DELAY_MS: '1200' };
const NO_FAULTS = { FAULT_ERROR_RATE: '0', FAULT_LOST_RESPONSE_RATE: '0', FAULT_DELAY_MS: '0' };
const DOWNTIME_MS = 3000;

function compose(args: string[], env = {}): void {
  execFileSync('docker', ['compose', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
}

// `up` recreates the container when its environment changed, and starts it if it is down.
const startWallet = (faults: object) => compose(['up', '-d', '--no-deps', 'wallet'], faults);
// `start` keeps the same container, and so its data and logs. It does nothing if it is running.
const start = (service: string) => compose(['start', service]);

const walletHealthy = () => healthy('http://localhost:3001/health'); // also checks its database
const gameHealthy = () => healthy('http://localhost:3002/health');

async function healthy(url: string): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(url).then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not become healthy within 30 s`);
}

// SIGKILL: no clean shutdown. Open transactions are cut off and memory is lost.
async function killAndRestart(service: string, waitUntilHealthy: () => Promise<void>): Promise<void> {
  compose(['kill', service]);
  console.log(`Killed: ${service}`);
  await new Promise((r) => setTimeout(r, DOWNTIME_MS));
  start(service);
  await waitUntilHealthy();
  console.log(`Back:   ${service}`);
}

function restoreAll(): void {
  start('postgres');
  start('game');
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
  await walletHealthy();
  await runLoad('chaos', async () => {
    await killAndRestart('wallet', walletHealthy);
    await killAndRestart('postgres', walletHealthy); // both services must reconnect by themselves
    await killAndRestart('game', gameHealthy); // the rounds it was playing are finished by recovery
  });
} finally {
  restoreAll();
  await walletHealthy(); // so the next command doesn't hit a restarting wallet
  console.log('Wallet faults switched off');
}
