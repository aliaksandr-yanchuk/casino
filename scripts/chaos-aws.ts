import { withAws, type AwsTarget } from './aws.ts';
import { ready, runLoad } from './load.ts';

const SERVICES = ['wallet', 'game', 'reporting'];
const FAILOVER_TIMEOUT_MS = 15 * 60_000;

async function tasksOf({ aws, deployment }: AwsTarget, service: string): Promise<string[]> {
  const { taskArns } = await aws('ecs', 'list-tasks', '--cluster', deployment.cluster, '--service-name', service);
  return taskArns.sort();
}

// Stops all tasks of these services at once and waits until ECS has replaced them. ECS sends SIGTERM
// first, so this is gentler than the SIGKILL in chaos.ts.
async function stopAndWait(target: AwsTarget, services: string[]): Promise<void> {
  const { aws, deployment: { cluster } } = target;
  const tasks = (await Promise.all(services.map((service) => tasksOf(target, service)))).flat();
  const startedAt = Date.now();
  await Promise.all(tasks.map((task) => aws('ecs', 'stop-task', '--cluster', cluster, '--task', task, '--reason', 'chaos run')));
  console.log(`Stopped: ${services.join(' and ')}, ${tasks.length} tasks`);
  await aws('ecs', 'wait', 'tasks-stopped', '--cluster', cluster, '--tasks', ...tasks);
  await aws('ecs', 'wait', 'services-stable', '--cluster', cluster, '--services', ...services);
  await Promise.all([ready(target.walletUrl), ready(target.gameUrl)]);
  console.log(`Back:    ${services.join(' and ')}, after ${seconds(Date.now() - startedAt)}`);
}

// Moves the database to its copy in the other zone, and measures how long the wallet couldn't use it.
async function failOver(target: AwsTarget): Promise<void> {
  const { aws, deployment } = target;
  const allTasks = async () => (await Promise.all(SERVICES.map((service) => tasksOf(target, service)))).flat().join();
  const tasksBefore = await allTasks();
  const startedAt = new Date();
  await aws('rds', 'reboot-db-instance', '--db-instance-identifier', deployment.database_id, '--force-failover');
  console.log('Database failover started');

  let lastReady = Date.now();
  let longestGap = 0;
  let completed = false;
  let nextCheck = 0;
  for (;;) {
    const ok = await fetch(`${target.walletUrl}/ready`).then((r) => r.ok, () => false);
    if (ok) {
      longestGap = Math.max(longestGap, Date.now() - lastReady);
      lastReady = Date.now();
    }
    if (!completed && Date.now() > nextCheck) {
      const { Events } = await aws(
        'rds', 'describe-events', '--source-type', 'db-instance', '--source-identifier', deployment.database_id,
        '--start-time', startedAt.toISOString(),
      );
      completed = Events.some((event: any) => /failover completed/i.test(event.Message));
      nextCheck = Date.now() + 10_000;
    }
    if (completed && ok) break;
    if (Date.now() - startedAt.getTime() > FAILOVER_TIMEOUT_MS) throw new Error('The failover did not complete within 15 minutes');
    await new Promise((r) => setTimeout(r, 500));
  }
  console.log(`Database failover completed, the wallet had no database for up to ${seconds(longestGap)}`);

  // The load balancer checks /health, so ECS must not have replaced services that were only waiting.
  const replaced = (await allTasks()) !== tasksBefore;
  console.log(`  services replaced meanwhile: ${replaced ? 'YES, and they should not have been' : 'none'}`);
  if (replaced) process.exitCode = 1;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

await withAws(async (target) => {
  const disrupt = async () => {
    await stopAndWait(target, ['wallet']);
    await failOver(target);
    await stopAndWait(target, ['game', 'reporting']);
  };
  // A slow, steady stream of bets, because this takes minutes.
  await runLoad('chaos', target, { onHalfway: disrupt, pauseMs: 3000 });
});
