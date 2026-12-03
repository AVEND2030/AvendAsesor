import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const sandbox = mkdtempSync(join(root, '.rag-syn03-ci-'));
const api = join(sandbox, 'apps/api');
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => ['path', 'pathext', 'systemroot', 'tmp', 'temp', 'tmpdir'].includes(key.toLowerCase())),
);
const patch = fileURLToPath(new URL('./fixtures/syn03.patch', import.meta.url));
const guard = fileURLToPath(new URL('./fixtures/sin-red.cjs', import.meta.url));
const jest = createRequire(join(root, 'apps/api/package.json')).resolve('jest/bin/jest');
const gitEnv = { ...env, GIT_CEILING_DIRECTORIES: dirname(sandbox) };

function execute(binary, flags, cwd, childEnv = env) {
  const result = spawnSync(binary, flags, { cwd, env: childEnv, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

function gitApply(...flags) {
  return execute('git', ['apply', '--no-index', ...flags, patch], sandbox, gitEnv);
}

function smoke() {
  const run = execute(process.execPath, [
    '--require', guard, jest, '--runInBand', '--no-watchman', '--json', '--runTestsByPath',
    'src/chat/chat-rag.integration.spec.ts', '--testNamePattern', 'offline SYN-03',
  ], api);
  assert.ok(run.stdout.trim().startsWith('{'), run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.numTotalTestSuites, 1);
  return { code: run.status, report };
}

try {
  mkdirSync(api, { recursive: true });
  for (const item of ['src', 'package.json', 'tsconfig.json']) {
    cpSync(join(root, 'apps/api', item), join(api, item), { recursive: true });
  }
  const check = gitApply('--check');
  if (check.status === 0) {
    const applied = gitApply();
    assert.equal(applied.status, 0, applied.stderr);
    console.log('SYN-03: parche aplicado en copia aislada');
  } else {
    const reverse = gitApply('--reverse', '--check');
    assert.equal(reverse.status, 0, 'El parche no aplica ni coincide con la correcciÃ³n ya integrada.');
    console.log('SYN-03: parche ya integrado en la copia aislada');
  }
  const inject = process.env.RAG_INJECT_SYN03_REGRESSION;
  assert.ok(inject === undefined || inject === '1', 'Bandera de inyección desconocida');
  if (inject !== '1') {
    const positive = smoke();
    assert.equal(positive.code, 0);
    assert.equal(positive.report.numPassedTests, 4);
    assert.equal(positive.report.numFailedTests, 0);
    console.log('Con guarda: 4/4 Â· exit 0');

  }
  const target = join(api, 'src/chat/chat.service.ts');
  const source = readFileSync(target, 'utf8');
  const needle = 'if (hasDisconnectedCitedClaim(reviewAnswer, validationSources)) {';
  assert.equal(source.split(needle).length, 2, 'La guarda debe aparecer exactamente una vez.');
  writeFileSync(target, source.replace(needle, 'if (false) {'));
  const negative = smoke();
  assert.equal(negative.code, 1, 'El humo debe fallar al retirar la guarda.');
  assert.equal(negative.report.numPassedTests, 3);
  assert.equal(negative.report.numFailedTests, 1);
  const failure = negative.report.testResults[0].assertionResults.find((item) => item.status === 'failed');
  assert.equal(failure.title, 'SYN-03 cita sin respaldo');
  for (const event of ['no_evidence', 'sources', 'token']) {
    assert.match(failure.failureMessages.join('\n'), new RegExp(event, 'u'));
  }
  console.log('Sin guarda: 3/4 Â· exit 1 Â· SYN-03 cita sin respaldo');
  if (inject === '1') process.exitCode = negative.code;
} finally {
  assert.equal(dirname(sandbox), dirname(join(root, 'sentinel')));
  rmSync(sandbox, { recursive: true, force: true });
}
