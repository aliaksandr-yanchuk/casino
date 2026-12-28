import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import { runLoad, type Target } from './load.ts';

const run = promisify(execFile);
const TUNNEL_PORT = 15432;
const RDS_CERTIFICATES = 'https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem';

// The output `test_run` in infra/outputs.tf.
interface Deployment {
  account_id: string;
  region: string;
  wallet_url: string;
  game_url: string;
  cluster: string;
  tunnel_task: string;
  subnets: string[];
  security_group: string;
  database_id: string;
  database_host: string;
  password_secret: string;
  dead_letters_url: string;
  log_groups: Record<string, string>;
}

export interface AwsTarget extends Target {
  deployment: Deployment;
  aws(...args: string[]): Promise<any>;
}

// Connects to what Terraform deployed, calls `use`, and always removes the tunnel afterwards.
export async function withAws(use: (target: AwsTarget) => Promise<void>): Promise<void> {
  const { stdout } = await run('terraform', ['-chdir=infra', 'output', '-json', 'test_run']);
  const deployment: Deployment = JSON.parse(stdout);
  // Always this profile: the default login may belong to another company.
  const login = ['--profile', 'casino', '--region', deployment.region, '--output', 'json'];
  const aws = async (...args: string[]) => {
    const { stdout } = await run('aws', [...args, ...login], { maxBuffer: 1024 ** 3 });
    return stdout.trim() ? JSON.parse(stdout) : undefined;
  };
  const { Account } = await aws('sts', 'get-caller-identity');
  if (Account !== deployment.account_id) throw new Error(`Logged in to account ${Account}, not ${deployment.account_id}`);

  const { SecretString: password } = await aws('secretsmanager', 'get-secret-value', '--secret-id', deployment.password_secret);
  const ca = await fetch(RDS_CERTIFICATES).then((r) => r.text());

  console.log('Starting the tunnel to the database (about a minute)');
  const { cluster } = deployment;
  const started = await aws(
    'ecs', 'run-task', '--cluster', cluster, '--task-definition', deployment.tunnel_task,
    '--launch-type', 'FARGATE', '--enable-execute-command', '--network-configuration',
    JSON.stringify({ awsvpcConfiguration: { subnets: deployment.subnets, securityGroups: [deployment.security_group] } }),
  );
  const task: string | undefined = started.tasks[0]?.taskArn;
  if (!task) throw new Error(`The tunnel did not start: ${JSON.stringify(started.failures)}`);

  let session: ReturnType<typeof spawn> | undefined;
  const closeSession = () => {
    // The whole process group: the AWS CLI starts session-manager-plugin, which does the work.
    if (session?.pid && session.exitCode === null) process.kill(-session.pid);
    session = undefined;
  };
  const stopTunnel = async () => {
    closeSession();
    await aws('ecs', 'stop-task', '--cluster', cluster, '--task', task);
    console.log('Tunnel stopped');
  };
  process.once('SIGINT', () => {
    stopTunnel().then(
      () => process.exit(130),
      (err) => {
        console.error(`Stop the tunnel by hand: ${task}`, err);
        process.exit(1);
      },
    );
  });

  const target: AwsTarget = {
    deployment,
    aws,
    walletUrl: deployment.wallet_url,
    gameUrl: deployment.game_url,

    async openDatabase() {
      const sessionTarget = await waitForTunnel(aws, cluster, task);
      session = spawn(
        'aws',
        [
          'ssm', 'start-session', '--target', sessionTarget,
          '--document-name', 'AWS-StartPortForwardingSessionToRemoteHost', '--parameters',
          JSON.stringify({ host: [deployment.database_host], portNumber: ['5432'], localPortNumber: [String(TUNNEL_PORT)] }),
          ...login,
        ],
        { detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      await outputOf(session, 'Waiting for connections');
      const pool = new pg.Pool({
        host: '127.0.0.1',
        port: TUNNEL_PORT,
        user: 'wallet',
        database: 'wallet',
        password,
        ssl: { ca, servername: deployment.database_host }, // still checks that it is the real database
      });
      const close = async () => {
        await pool.end();
        closeSession();
      };
      return { pool, close };
    },

    async countDeadLetters() {
      const { Attributes } = await aws(
        'sqs', 'get-queue-attributes', '--queue-url', deployment.dead_letters_url,
        '--attribute-names', 'ApproximateNumberOfMessages',
      );
      return Number(Attributes.ApproximateNumberOfMessages);
    },

    async logLines(service, msg, prefix, startedAt) {
      await new Promise((r) => setTimeout(r, 10_000)); // log lines arrive in CloudWatch a few seconds late
      const lines: string[] = await aws(
        'logs', 'filter-log-events', '--log-group-name', deployment.log_groups[service]!,
        '--start-time', String(startedAt - 60_000),
        '--filter-pattern', `{ $.msg = "${msg}" && $.playerId = "${prefix}*" }`,
        '--query', 'events[].message',
      );
      return lines.map((line) => JSON.parse(line));
    },
  };

  try {
    // Fail now, not after a long run whose results could then not be checked.
    const { pool, close } = await target.openDatabase();
    await pool.query('SELECT 1');
    await close();
    await use(target);
  } finally {
    await stopTunnel();
  }
}

// Returns the task's name for a session, as soon as it accepts one.
async function waitForTunnel(aws: AwsTarget['aws'], cluster: string, task: string): Promise<string> {
  for (let i = 0; i < 60; i++) {
    const { tasks } = await aws('ecs', 'describe-tasks', '--cluster', cluster, '--tasks', task);
    const container = tasks[0].containers[0];
    const agent = container.managedAgents?.find((a: any) => a.name === 'ExecuteCommandAgent');
    if (agent?.lastStatus === 'RUNNING') return `ecs:${cluster}_${task.split('/').at(-1)}_${container.runtimeId}`;
    if (tasks[0].lastStatus === 'STOPPED') throw new Error(`The tunnel stopped: ${tasks[0].stoppedReason}`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('The tunnel accepted no session within 3 minutes');
}

function outputOf(child: ReturnType<typeof spawn>, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = '';
    const read = (chunk: Buffer) => {
      output += chunk;
      if (output.includes(text)) resolve();
    };
    child.stdout!.on('data', read);
    child.stderr!.on('data', read);
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`The session ended: ${output}`)));
  });
}

if (import.meta.main) await withAws((target) => runLoad('load', target));
