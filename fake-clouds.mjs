/**
 * Stand-ins for the three clouds and GitHub, for start.test.mjs. Loaded with
 * `node --import` ahead of a cloud's script, it answers every request the
 * script makes, moves the clock on instead of waiting, and writes what
 * happened to FAKE_REPORT when the process ends.
 *
 * FAKE_STORY says what goes wrong, as a JSON list of: sold-out (no machine can
 * be bought), never-online (the runner does not connect), destroy-refused (the
 * cloud will not destroy the machine), leftover (an offline runner of the same
 * name is already registered), taken (an online one is), removal-refused
 * (GitHub will not remove a runner) and lost-answer (GitHub registers the
 * runner, but its answer never arrives). The runner of another run is always
 * registered too, ahead of the rest.
 */
import { writeFileSync } from 'node:fs';

const story = new Set(JSON.parse(process.env.FAKE_STORY ?? '[]'));
const MACHINE = 'ci-widgets-7-1';
const decode = (text) => Buffer.from(text, 'base64').toString('utf8');

/* ── What happened ───────────────────────────────────────────────────── */

const report = {
  requests: [],
  registrations: [],
  runners: [{ id: 98, name: 'ci-widgets-6-1', status: 'online' }],
  machine: 'none',
  script: '',
};
if (story.has('leftover')) report.runners.push({ id: 99, name: MACHINE, status: 'offline' });
if (story.has('taken')) report.runners.push({ id: 99, name: MACHINE, status: 'online' });
process.on('exit', () => writeFileSync(process.env.FAKE_REPORT, JSON.stringify(report)));

/** The runner comes online only when the machine got the configuration GitHub gave for it. */
function buy(script) {
  report.script = script;
  if (story.has('sold-out')) return false;
  report.machine = 'running';
  const config = /--jitconfig (\S+)/.exec(script)?.[1];
  const runner = report.runners.find((item) => item.config && item.config === config);
  if (runner && !story.has('never-online')) runner.status = 'online';
  return true;
}

function destroy() {
  if (story.has('destroy-refused')) return false;
  report.machine = 'destroyed';
  return true;
}

/* ── GitHub ──────────────────────────────────────────────────────────── */

const RUNNERS = '/repos/example/widgets/actions/runners';

function register(body) {
  report.registrations.push(body);
  if (report.runners.some(({ name }) => name === body.name)) return [409, { message: 'Already exists' }];
  const id = report.registrations.length;
  const config = `Q09ORklH+/${id}==`;
  report.runners.push({ id, name: body.name, status: 'offline', config });
  if (story.has('lost-answer') && id === 1) throw new TypeError('fetch failed');
  return [201, { runner: { id, name: body.name }, encoded_jit_config: config }];
}

function github(method, path, headers, body) {
  if (path === '/repos/actions/runner/releases/latest') return [200, { tag_name: 'v2.339.1' }];
  if (headers.Authorization !== 'Bearer token') return [401, { message: 'Requires authentication' }];
  if (method === 'POST' && path === `${RUNNERS}/generate-jitconfig`) return register(body);
  if (method === 'GET' && path === RUNNERS) return [200, { runners: report.runners }];
  if (method === 'DELETE' && path.startsWith(`${RUNNERS}/`)) {
    if (story.has('removal-refused')) return [403, { message: 'Refused' }];
    report.runners = report.runners.filter(({ id }) => `${RUNNERS}/${id}` !== path);
    return [204];
  }
  return [404, { message: 'Not Found' }];
}

/* ── The clouds, each with one machine for sale ──────────────────────── */

const ALIYUN = {
  DescribeAvailableResource: () => {
    const type = { Status: 'Available', Value: 'ecs.g9ae.24xlarge' };
    const resources = { AvailableResource: [{ SupportedResources: { SupportedResource: [type] } }] };
    return { AvailableZones: { AvailableZone: [{ ZoneId: 'zone-a', AvailableResources: resources }] } };
  },
  DescribeSpotPriceHistory: () => ({ SpotPrices: { SpotPriceType: [{ Timestamp: '2026-01-01T00:00:00Z', SpotPrice: 12 }] } }),
  DescribeVpcs: () => ({ Vpcs: { Vpc: [{ VpcId: 'vpc-1' }] } }),
  DescribeVSwitches: () => ({ VSwitches: { VSwitch: [{ ZoneId: 'zone-a', VSwitchId: 'vsw-1' }] } }),
  DescribeSecurityGroups: () => ({ SecurityGroups: { SecurityGroup: [{ SecurityGroupId: 'sg-1' }] } }),
  DescribeImages: () => ({
    Images: { Image: [{ ImageId: 'm-1', ImageName: 'ci-runner-widgets-20261201-000000', CreationTime: '2026-12-01T00:00:00Z' }] },
  }),
  DescribeInstances: () => ({ Instances: { Instance: [{ Status: 'Running' }] } }),
  RunInstances: (query) => {
    const script = decode(query.get('UserData'));
    if (query.get('DryRun') === 'true') {
      report.script = script;
      return { Code: 'DryRunOperation', Message: 'the request would have succeeded' };
    }
    return buy(script) ? { InstanceIdSets: { InstanceIdSet: ['i-1'] } } : { Code: 'OperationDenied.NoStock', Message: 'sold out' };
  },
  DeleteInstances: () => (destroy() ? {} : { Code: 'IncorrectInstanceStatus.Initializing', Message: 'still starting' }),
};

function google(method, path, body) {
  const refused = (code) => ({ status: 'DONE', error: { errors: [{ code, message: 'refused' }] } });
  if (method === 'DELETE') return destroy() ? { status: 'DONE' } : refused('RESOURCE_NOT_READY');
  if (method === 'POST') return buy(body.metadata.items[0].value) ? { status: 'DONE' } : refused('ZONE_RESOURCE_POOL_EXHAUSTED');
  if (path.endsWith('/regions/us-east1')) return { zones: ['zones/us-east1-b'] };
  if (path.includes('/images/family/')) return { status: 'READY', selfLink: 'image', name: 'image' };
  return { status: 'RUNNING' };
}

const TENCENT = {
  DescribeZoneInstanceConfigInfos: () => ({
    InstanceTypeQuotaSet: [
      { Status: 'SELL', InstanceType: 'SA9.8XLARGE64', Zone: 'zone-a', Cpu: 32, Memory: 64, Price: { UnitPrice: 2 } },
    ],
  }),
  DescribeImages: () => ({ ImageSet: [{ OsName: 'Ubuntu Server 24.04 LTS', Architecture: 'x86_64', ImageId: 'img-1' }] }),
  RunInstances: ({ UserData }) =>
    buy(decode(UserData)) ? { InstanceIdSet: ['ins-1'] } : { Error: { Code: 'ResourceInsufficient', Message: 'sold out' } },
  TerminateInstances: () =>
    destroy() ? {} : { Error: { Code: 'OperationDenied.InstanceOperationInProgress', Message: 'still starting' } },
};

/* ── In place of the network and the clock ───────────────────────────── */

function answer(url, method, headers, body) {
  if (url.host === 'api.github.com') return github(method, url.pathname, headers, body);
  if (url.host === 'compute.googleapis.com') return [200, google(method, url.pathname, body)];
  if (url.host === 'cvm.tencentcloudapi.com') return [200, { Response: TENCENT[headers['X-TC-Action']](body) }];
  if (url.host.endsWith('.aliyuncs.com')) return [200, ALIYUN[headers['x-acs-action']](url.searchParams)];
  throw new Error(`no stand-in for ${url.host}`);
}

globalThis.fetch = async (input, { method = 'GET', headers = {}, body } = {}) => {
  const url = new URL(input);
  report.requests.push(`${method} ${url.host}${url.pathname}`);
  const [status, json] = answer(url, method, headers, body && JSON.parse(body));
  return status === 204 ? new Response(null, { status }) : Response.json(json, { status });
};

const { now } = Date;
const wait = globalThis.setTimeout;
let skipped = 0;
Date.now = () => now() + skipped;
globalThis.setTimeout = (callback, ms, ...args) => {
  skipped += ms;
  return wait(callback, 0, ...args);
};
