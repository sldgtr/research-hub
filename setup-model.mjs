import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const model = 'Xenova/bge-small-zh-v1.5';
const revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781';
const root = join(import.meta.dirname, 'models', model);
const files = {
  'config.json': 'd4193ead3a810fd694fa8a31d7fc72fbaebc0668b603e398734bf2f6538ff42f',
  'tokenizer.json': '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
  'tokenizer_config.json': 'e6f3b96db926a37d4039995fbf5ad17de158dfb8f6343d607e4dbaad18d75f5a',
  'onnx/model_quantized.onnx': '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
};

async function matches(path, expected) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return hash.digest('hex') === expected;
}

async function download(url, path) {
  const signal = AbortSignal.timeout(120_000);
  for (let redirects = 0; redirects <= 8; redirects++) {
    const response = await fetch(url, { signal, redirect: 'manual' });
    if (response.status === 200) {
      await pipeline(response.body, createWriteStream(path), { signal });
      return;
    }
    await response.body?.cancel();
    const location = response.headers.get('location');
    if (!location || response.status < 300 || response.status >= 400) break;
    url = new URL(location, url);
    if (url.protocol !== 'https:') break;
  }
  throw new Error('Download failed');
}

async function curl(url, path) {
  await promisify(execFile)('curl', [
    '-q', '-fsSL', '--proto', '=https', '--max-redirs', '8',
    '--connect-timeout', '10', '--max-time', '120', '-o', path, url,
  ], { windowsHide: true, timeout: 125_000 });
}

async function stage(name, path) {
  const url = `https://huggingface.co/${model}/resolve/${revision}/${name}`;
  const attempts = [download, curl, download];
  for (const [i, transfer] of attempts.entries()) {
    try {
      await transfer(url, path);
      if (await matches(path, files[name])) return;
      console.error(`${name}: SHA-256 mismatch.`);
    } catch {
      console.error(`${name}: ${transfer === curl ? 'curl' : 'Node'} download failed.`);
    }
    if (i + 1 < attempts.length) await delay(1000 * (i + 1));
  }
  throw new Error('Retries exhausted');
}

async function setup() {
  const pending = [];
  for (const [name, digest] of Object.entries(files)) {
    if (await matches(join(root, name), digest)) console.log(`${name}: verified, skipped.`);
    else pending.push(name);
  }
  if (!pending.length) return;

  await mkdir(join(root, 'onnx'), { recursive: true });
  const temp = await mkdtemp(join(root, '.download-'));
  try {
    await mkdir(join(temp, 'onnx'));
    for (const name of pending) {
      console.log(`${name}: downloading.`);
      await stage(name, join(temp, name));
    }
    for (const name of pending) {
      await rename(join(temp, name), join(root, name));
      console.log(`${name}: installed.`);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

try {
  await setup();
} catch {
  console.error('Model setup failed. Check network and file permissions, then retry.');
  process.exitCode = 1;
}
