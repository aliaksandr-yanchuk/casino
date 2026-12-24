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
// `start` keeps the same container, and so its data. It does nothing if Postgres is running.
const startPostgres = () => compose(['start', 'postgres']);

// The wallet's /health also checks its database.
async function walletHealthy(): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const ok = await fetch('http://localhost:3001/health').then((r) => r.ok, () => false);
    if (ok) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('The wallet did not become healthy within 30 s');
}

async function killAndRestartWallet(): Promise<void> {
  compose(['kill', 'wallet']); // SIGKILL: no clean shutdown, open transactions are cut off
  console.log('Wallet killed');
  await new Promise((r) => setTimeout(r, DOWNTIME_MS));
  startWallet(FAULTS);
  await walletHealthy();
  console.log('Wallet is back');
}

async function killAndRestartPostgres(): Promise<void> {
  compose(['kill', 'postgres']); // SIGKILL: committed entries must survive Postgres's crash recovery
  console.log('Postgres killed');
  await new Promise((r) => setTimeout(r, DOWNTIME_MS));
  startPostgres();
  await walletHealthy(); // the wallet must reconnect by itself: nobody restarts it here
  console.log('Postgres is back');
}

// Ctrl+C must not leave Postgres dead, or the wallet dead or faulty.
process.once('SIGINT', () => {
  startPostgres();
  startWallet(NO_FAULTS);
  process.exit(130);
});

try {
  console.log('Starting the wallet with faults:', FAULTS);
  startWallet(FAULTS);
  await walletHealthy();
  await runLoad('chaos', async () => {
    await killAndRestartWallet();
    await killAndRestartPostgres();
  });
} finally {
  startPostgres();
  startWallet(NO_FAULTS);
  await walletHealthy(); // so the next command doesn't hit a restarting wallet
  console.log('Wallet faults switched off');
}
