/**
 * Runs each cloud's start and stop commands the way the actions do, against
 * the stand-ins in fake-clouds.mjs, and checks the runner they leave at GitHub.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const NAME = 'ci-widgets-7-1';
/** How every configuration in fake-clouds.mjs begins. */
const CONFIG = 'Q09ORklH';
/** How a boot script begins in base64, the form two of the clouds take it in. */
const ENCODED_SCRIPT = Buffer.from('#!/bin/bash').toString('base64').slice(0, 12);
/** Always registered as well, and none of this run's business. */
const OTHER_RUN = { id: 98, name: 'ci-widgets-6-1', status: 'online' };

const CLOUDS = {
  aliyun: {
    env: { ALIYUN_ACCESS_KEY_ID: 'id', ALIYUN_ACCESS_KEY_SECRET: 'secret' },
    instance: 'i-1',
    folder: { work_folder: '/home/ci/work' },
  },
  gcp: {
    env: { GCP_ACCESS_TOKEN: 'token', GCP_PROJECT: 'project' },
    instance: `us-east1-b/${NAME}`,
    folder: { work_folder: '/home/ci/work' },
  },
  // Uses GitHub's default folder, _work inside the runner's own.
  tencent: { env: { TENCENT_SECRET_ID: 'id', TENCENT_SECRET_KEY: 'key' }, instance: 'ins-1', folder: {} },
};

/** Runs one command to its end and returns its exit code, log, step outputs and report. */
function command(cloud, name, story = [], env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'spot-runner-test-'));
  const [output, report] = [join(dir, 'output'), join(dir, 'report')];
  writeFileSync(output, '');
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['--import', './fake-clouds.mjs', `${cloud}-runner.mjs`, name],
    {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...CLOUDS[cloud].env,
        GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: 'example/widgets',
        GITHUB_RUN_ID: '7',
        GITHUB_RUN_ATTEMPT: '1',
        RUNNER_GITHUB_TOKEN: 'token',
        FAKE_REPORT: report,
        FAKE_STORY: JSON.stringify(story),
        ...env,
      },
    },
  );
  const outputs = Object.fromEntries(
    readFileSync(output, 'utf8').split('\n').filter(Boolean).map((line) => line.split(/=(.*)/s).slice(0, 2)),
  );
  const log = stdout + stderr;
  const { runners: [otherRun, ...runners], ...happened } = JSON.parse(readFileSync(report, 'utf8'));
  rmSync(dir, { recursive: true });
  assert.ok(!log.includes(CONFIG) && !log.includes(ENCODED_SCRIPT), 'the runner configuration must never reach the job log');
  assert.deepEqual(otherRun, OTHER_RUN, "another run's runner must be left alone");
  return { status, log, outputs, runners, ...happened };
}

for (const [cloud, { env, instance, folder }] of Object.entries(CLOUDS)) {
  test(`${cloud}: start registers one runner and gives its configuration to the machine`, () => {
    const { status, log, outputs, registrations, runners, requests, script } = command(cloud, 'start');

    assert.equal(status, 0, log);
    assert.deepEqual(registrations, [{ name: NAME, runner_group_id: 1, labels: ['self-hosted', NAME], ...folder }]);
    assert.deepEqual(runners.map(({ name, status: state }) => [name, state]), [[NAME, 'online']]);
    assert.match(script, new RegExp(`^sudo -u ci \\./run\\.sh --jitconfig ${CONFIG}\\+/1==$`, 'm'));
    assert.doesNotMatch(script, /config\.sh|--token/);
    assert.equal(outputs.ready, 'true');
    assert.equal(outputs.label, NAME);
    assert.equal(outputs['instance-id'], instance);
    assert.deepEqual(requests.filter((request) => request.includes('registration-token')), []);
  });

  test(`${cloud}: the boot script stops tracing before the configuration appears`, () => {
    const { script } = command(cloud, 'start');

    const lines = script.split('\n');
    const holding = lines.flatMap((line, index) => (line.includes(CONFIG) ? [index] : []));
    const before = lines.slice(0, holding[0]);
    assert.equal(holding.length, 1);
    assert.ok(before.lastIndexOf('set +x') > before.findLastIndex((line) => /^set -(\w*x|o xtrace)/.test(line)));
  });

  test(`${cloud}: no runner stays behind when no machine can be bought`, () => {
    const { status, machine, registrations, runners, outputs } = command(cloud, 'start', ['sold-out']);

    assert.equal(status, 1);
    assert.equal(machine, 'none');
    assert.equal(registrations.length, 1);
    assert.deepEqual(runners, []);
    assert.deepEqual(outputs, {});
  });

  test(`${cloud}: no runner stays behind when the machine never comes online`, () => {
    const { status, log, machine, registrations, runners, outputs } = command(cloud, 'start', ['never-online']);

    assert.equal(status, 1);
    assert.match(log, new RegExp(`runner ${NAME}.*8 minutes`));
    assert.equal(machine, 'destroyed');
    assert.equal(registrations.length, 1);
    assert.deepEqual(runners, []);
    assert.equal(outputs.ready, undefined);
  });

  test(`${cloud}: no runner stays behind even when the machine cannot be destroyed`, () => {
    const { status, machine, runners } = command(cloud, 'start', ['never-online', 'destroy-refused']);

    assert.equal(status, 1);
    assert.equal(machine, 'running');
    assert.deepEqual(runners, []);
  });

  test(`${cloud}: a runner that cannot be removed does not hide why start failed`, () => {
    const { status, log } = command(cloud, 'start', ['never-online', 'removal-refused']);

    assert.equal(status, 1);
    assert.match(log, new RegExp(`runner ${NAME}.*8 minutes`));
    assert.match(log, /may still be registered: .*403 Refused/);
  });

  test(`${cloud}: start names the GitHub token when it is missing`, () => {
    const { status, log, machine, requests } = command(cloud, 'start', [], { RUNNER_GITHUB_TOKEN: '' });

    assert.equal(status, 1);
    assert.match(log, /RUNNER_GITHUB_TOKEN is not set/);
    assert.doesNotMatch(log, /may still be registered/);
    assert.equal(machine, 'none');
    assert.deepEqual(requests.filter((request) => request.includes('/actions/runners')), []);
  });

  test(`${cloud}: start leaves alone a runner of the same name that is online`, () => {
    const { status, log, machine, runners } = command(cloud, 'start', ['taken']);

    assert.equal(status, 1);
    assert.match(log, /409 Already exists/);
    assert.equal(machine, 'none');
    assert.deepEqual(runners.map(({ id, status: state }) => [id, state]), [[99, 'online']]);
  });

  test(`${cloud}: start replaces a runner that an earlier attempt left under the same name`, () => {
    const { status, log, runners } = command(cloud, 'start', ['leftover']);

    assert.equal(status, 0, log);
    assert.deepEqual(runners.map(({ id, status: state }) => [id, state]), [[2, 'online']]);
  });

  test(`${cloud}: start registers again when GitHub's answer is lost`, () => {
    const { status, log, runners } = command(cloud, 'start', ['lost-answer']);

    assert.equal(status, 0, log);
    assert.equal(runners.length, 1);
    assert.equal(runners[0].status, 'online');
  });

  test(`${cloud}: stop destroys the machine and removes its runner`, () => {
    const { status, log, machine, runners } = command(cloud, 'stop', ['leftover'], { INSTANCE_ID: instance, RUNNER_LABEL: NAME });

    assert.equal(status, 0, log);
    assert.equal(machine, 'destroyed');
    assert.deepEqual(runners, []);
  });
}

test('aliyun: a dry run registers no runner and sends a boot script of the usual size', () => {
  const { status, log, registrations, machine, script, outputs } = command('aliyun', 'start', [], { SPOT_DRY_RUN: '1' });

  assert.equal(status, 0, log);
  assert.match(log, /Dry run passed/);
  assert.deepEqual(registrations, []);
  assert.equal(machine, 'none');
  assert.deepEqual(outputs, {});
  // A real configuration is about 4 KB, and the cloud checks the script's size too.
  assert.ok(script.length > 5_000);
});
