/**
 * Tests for common.mjs. Run them with `node --test` (Node 20 or later).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isImageOf, stamp } from './common.mjs';

// Bakes name an image <prefix><stamp>, the default prefix being
// ci-runner-<repository>-. This one belongs to a repository named app-website.
const website = 'ci-runner-app-website-20261116-130934';

test('a repository leaves alone the images of one whose name it begins', () => {
  assert.equal(isImageOf('ci-runner-app-', website), false);
  assert.equal(isImageOf('ci-runner-shop-', 'ci-runner-shop-website-20261116-130934'), false);
});

test('a repository still finds its own images', () => {
  assert.equal(isImageOf('ci-runner-app-website-', website), true);
  assert.equal(isImageOf('ci-runner-app-', 'ci-runner-app-20261117-010203'), true);
});

test('an image-prefix override is matched the same way', () => {
  const dashboard = 'ci-runner-app-dashboard-20261117-010203';
  assert.equal(isImageOf('ci-runner-app-dashboard-', dashboard), true);
  assert.equal(isImageOf('ci-runner-app-', dashboard), false);
});

test('the name a bake gives its new image matches', () => {
  const prefix = 'ci-runner-app-';
  assert.equal(isImageOf(prefix, `${prefix}${stamp()}`), true);
});

test('only a whole timestamp right after the prefix counts', () => {
  for (const name of [
    'ci-runner-app-20261117-010203-copy',
    'ci-runner-app-20261117',
    'ci-runner-app-2026111-0102030',
    'ci-runner-app-',
    'old-ci-runner-app-20261117-010203',
  ]) {
    assert.equal(isImageOf('ci-runner-app-', name), false, name);
  }
});
