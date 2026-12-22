/**
 * Helpers shared by the cloud scripts: settings, polling, names, the GitHub API
 * and GitHub Actions outputs. tencent-runner.mjs predates them: it takes the
 * GitHub part from here and keeps its own copies of the rest.
 */
import { appendFileSync } from 'node:fs';

export const NAME_PREFIX = 'ci-';
export const POLL_MS = 3_000;
export const RUNNER_ONLINE_TIMEOUT_MS = 8 * 60_000;
/** The group every repository's runners belong to. */
const DEFAULT_RUNNER_GROUP = 1;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const setting = (name, fallback) => process.env[name] || fallback;
export const words = (name, fallback = '') => setting(name, fallback).split(/\s+/).filter(Boolean);
export const isoSeconds = (date) => date.toISOString().replace(/\.\d{3}Z$/, 'Z');
export const secondsSince = (start) => Math.round((Date.now() - start) / 1000);

export function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** This repository's name, lowercase, safe in machine and image names. */
export function repoSlug() {
  const name = process.env.GITHUB_REPOSITORY?.split('/')[1] ?? 'local';
  return name.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40).replace(/-+$/, '');
}

/** A timestamp for image and builder names, such as 20261114-153000. */
export const stamp = () => isoSeconds(new Date()).replace(/[-:]/g, '').replace('T', '-').replace('Z', '');
const STAMP = /^\d{8}-\d{6}$/;

/**
 * Whether an image name is the prefix followed directly by a stamp(). The
 * prefix alone is not enough: ci-runner-app- also begins
 * ci-runner-app-website-20261114-153000, another repository's image.
 */
export const isImageOf = (prefix, name) => name.startsWith(prefix) && STAMP.test(name.slice(prefix.length));

/** Machine and runner name: ci-<repo>-<run>-<attempt>, lowercase, at most 60 characters. */
export function machineName() {
  const repo = required('GITHUB_REPOSITORY').split('/')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const suffix = `-${required('GITHUB_RUN_ID')}-${required('GITHUB_RUN_ATTEMPT')}`;
  return `${NAME_PREFIX}${repo.slice(0, 60 - NAME_PREFIX.length - suffix.length).replace(/-+$/, '')}${suffix}`;
}

/** The machine types to try, best first, each with whatever extra fields the caller wants back. */
export function sizes(fallback, example) {
  const list = JSON.parse(setting('SPOT_SIZES', fallback));
  if (!Array.isArray(list) || list.length === 0 || list.some((size) => typeof size?.type !== 'string')) {
    throw new Error(`SPOT_SIZES must be a JSON list like [{"type":"${example}","workers":60}]`);
  }
  return list;
}

/**
 * Runs a request again when it fails before an answer arrives (a reset
 * connection, a DNS hiccup), and names the host when it gives up. Each call
 * must be safe to repeat: the scripts sign every attempt afresh and give
 * every purchase an idempotency token.
 */
export async function withRetry(send, host, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await send();
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      const reason = `${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`;
      if (attempt >= attempts) throw new Error(`${host}: ${reason}`, { cause: error });
      console.warn(`${host}: ${reason}; trying again`);
      await sleep(attempt * 2_000);
    }
  }
}

export async function waitFor(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await sleep(POLL_MS);
  }
  throw new Error(`${what} not ready after ${Math.round(timeoutMs / 60_000)} minutes`);
}

/** Writes step outputs; a no-op outside GitHub Actions. */
export function setOutputs(values) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  appendFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''));
}

/* ── GitHub API ──────────────────────────────────────────────────────── */

export async function github(path, init = {}) {
  const token = process.env.RUNNER_GITHUB_TOKEN;
  const response = await withRetry(
    () =>
      fetch(`https://api.github.com${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      }),
    'api.github.com',
  );
  if (!response.ok) {
    const { message = '' } = await response.json().catch(() => ({}));
    throw Object.assign(new Error(`GitHub ${path}: ${response.status} ${message}`.trim()), { status: response.status });
  }
  return response.status === 204 ? null : response.json();
}

export async function findRunner(repo, name) {
  const { runners } = await github(`/repos/${repo}/actions/runners?per_page=100`);
  return runners.find((runner) => runner.name === name);
}

export const latestRunnerVersion = async () =>
  (await github('/repos/actions/runner/releases/latest')).tag_name.replace(/^v/, '');

/** Waits for the runner, logging when the machine itself comes up. */
export async function waitForRunner({ repo, name, boughtAt, isRunning }) {
  let running = false;
  await waitFor(
    async () => {
      if (!running && (await isRunning())) {
        running = true;
        console.info(`Machine running after ${secondsSince(boughtAt)} s`);
      }
      return (await findRunner(repo, name))?.status === 'online';
    },
    RUNNER_ONLINE_TIMEOUT_MS,
    `runner ${name}`,
  );
  console.info(`Runner ${name} is online after ${secondsSince(boughtAt)} s`);
}

async function deleteRunner(repo, { id, name }) {
  await github(`/repos/${repo}/actions/runners/${id}`, { method: 'DELETE' });
  console.info(`Removed runner ${name}`);
}

/** Removes a runner registration if it is still there. */
export async function removeRunner(repo, name) {
  const runner = await findRunner(repo, name);
  if (runner) await deleteRunner(repo, runner);
}

/**
 * Registers a runner and returns GitHub's answer: the runner, and its
 * just-in-time configuration, which is this one runner's settings and key, good
 * for at most one job. Anything on the machine can read what the machine starts
 * with, and a registration token there would register more runners, with any
 * labels.
 */
async function registerRunner({ repo, name, workFolder }) {
  required('RUNNER_GITHUB_TOKEN');
  const register = () =>
    github(`/repos/${repo}/actions/runners/generate-jitconfig`, {
      method: 'POST',
      body: JSON.stringify({
        name,
        runner_group_id: DEFAULT_RUNNER_GROUP,
        // Jobs ask for both: runs-on: [self-hosted, <label>]. GitHub adds no
        // default label to a runner registered this way.
        labels: ['self-hosted', name],
        work_folder: workFolder,
      }),
    });
  try {
    return await register();
  } catch (error) {
    if (error.status !== 409) throw error;
    const namesake = await findRunner(repo, name);
    // Another start of the same run bought the machine that is behind it.
    if (namesake?.status === 'online') throw error;
    // Left over from the cloud tried before, or from a request that was sent
    // again after a lost answer.
    if (namesake) await deleteRunner(repo, namesake);
    return await register();
  }
}

/**
 * Registers a runner, passes its configuration to `use`, and removes that
 * runner again when `use` fails. GitHub lists the runner from the moment it
 * hands out the configuration, so without this a machine that was never bought,
 * or never came online, would leave it there.
 */
export async function withRunner({ repo, name, workFolder }, use) {
  const { runner, encoded_jit_config: jitConfig } = await registerRunner({ repo, name, workFolder });
  try {
    return await use(jitConfig);
  } catch (error) {
    await deleteRunner(repo, runner).catch((failure) => console.warn(`Runner ${name} may still be registered: ${failure.message}`));
    throw error;
  }
}

/** Runs the command named on the command line. */
export async function run(commands, script) {
  const command = commands[process.argv[2]];
  if (!command) {
    console.error(`usage: ${script} ${Object.keys(commands).join('|')}`);
    process.exit(2);
  }
  await command().catch((error) => {
    const cause = error.cause?.cause?.code ?? error.cause?.code;
    console.error(cause && !error.message.includes(cause) ? `${error.message} (${cause})` : error.message);
    process.exit(1);
  });
}
