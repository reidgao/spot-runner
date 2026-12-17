import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launchRequest, sweep } from './tencent-runner.mjs';

const repo = 'example/widgets';

test('launch tags the instance with the full repository name', () => {
  const request = launchRequest({
    repo, offer: { zone: 'ap-hongkong-2', type: 'SA9.8XLARGE64' }, imageId: 'img-test',
    name: 'ci-widgets-1-1', userData: 'fixture', diskGb: 100,
  });
  assert.deepEqual(request.TagSpecification, [
    { ResourceType: 'instance', Tags: [{ Key: 'ci-owner', Value: 'example/widgets' }] },
  ]);
  assert.equal(request.InstanceCount, 1);
  assert.equal(request.InstanceChargeType, 'SPOTPAID');
});

test('sweep requires the full owner tag, an eligible prefix and an expired machine', async (t) => {
  const calls = [];
  const expired = { CreatedTime: '2020-01-01T00:00:00Z', InstanceName: 'ci-widgets-1-1',
    Tags: [{ Key: 'ci-owner', Value: repo }] };
  t.mock.method(globalThis, 'fetch', async (_url, { headers, body }) => {
    calls.push([headers['X-TC-Action'], JSON.parse(body)]);
    return Response.json({ Response: { InstanceSet: [
      { ...expired, InstanceId: 'owned' },
      { ...expired, InstanceId: 'untagged', Tags: undefined },
      { ...expired, InstanceId: 'other-owner', Tags: [{ Key: 'ci-owner', Value: 'other/widgets' }] },
      { ...expired, InstanceId: 'wrong-key', Tags: [{ Key: 'other', Value: repo }] },
      { ...expired, InstanceId: 'wrong-prefix', InstanceName: 'unrelated' },
      { ...expired, InstanceId: 'fresh', CreatedTime: new Date().toISOString() },
    ] } });
  });
  process.env.TENCENT_SECRET_ID = 'fixture';
  process.env.TENCENT_SECRET_KEY = 'fixture';
  process.env.GITHUB_REPOSITORY = repo;
  process.env.SPOT_SWEEP_PREFIXES = 'ci-widgets-';
  process.env.SPOT_MAX_AGE_MINUTES = '75';
  await sweep();
  assert.deepEqual(calls, [
    ['DescribeInstances', { Limit: 100, Filters: [{ Name: 'tag:ci-owner', Values: [repo] }] }],
    ['TerminateInstances', { InstanceIds: ['owned'] }],
  ]);
  delete process.env.GITHUB_REPOSITORY;
  await assert.rejects(sweep(), /GITHUB_REPOSITORY/);
  assert.equal(calls.length, 2);
});
