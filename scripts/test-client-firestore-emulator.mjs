import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = resolve(projectRoot, 'node_modules/tsx/dist/cli.mjs');
const testFile = resolve(projectRoot, 'src/lib/firebase/client-emulator.integration.test.mjs');
const emulatorEnv = {
  ...process.env,
  CASAIO_RUN_FIRESTORE_EMULATOR_TESTS: 'true',
  NODE_ENV: 'test',
  NEXT_PUBLIC_CASAIO_FIREBASE_EMULATORS: 'true',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  FIREBASE_PROJECT_ID: 'demo-casaio-rules',
  GCLOUD_PROJECT: 'demo-casaio-rules',
  GOOGLE_CLOUD_PROJECT: 'demo-casaio-rules',
  FIRESTORE_EMULATOR_HOST: '127.0.0.1:18080',
  FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
  FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
  STORAGE_EMULATOR_HOST: 'http://127.0.0.1:9199',
};
for (const credentialName of [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'FIREBASE_CONFIG',
  'FIREBASE_CLIENT_EMAIL',
  'FIREBASE_PRIVATE_KEY',
  'NODE_OPTIONS',
]) {
  delete emulatorEnv[credentialName];
}
for (const environmentName of Object.keys(emulatorEnv)) {
  if (/^(RAZORPAY|SHIPROCKET|UPSTASH)_/.test(environmentName)) {
    delete emulatorEnv[environmentName];
  }
}

if (process.argv.includes('--run-tests')) {
  process.chdir(projectRoot);
  process.argv = [
    process.execPath,
    tsxCli,
    '--test',
    '--test-reporter=spec',
    testFile,
  ];
  await import(pathToFileURL(tsxCli).href);
} else {
  const isolatedWorkdir = mkdtempSync(resolve(tmpdir(), 'casaio-firestore-emulator-'));
  const isolatedConfig = resolve(isolatedWorkdir, 'firebase.json');
  const passwdShim = resolve(isolatedWorkdir, 'node-passwd-shim.cjs');
  const isolatedXdgConfig = resolve(isolatedWorkdir, 'xdg-config');
  const isolatedAppData = resolve(isolatedWorkdir, 'appdata');
  mkdirSync(isolatedXdgConfig);
  mkdirSync(isolatedAppData);
  emulatorEnv.XDG_CONFIG_HOME = isolatedXdgConfig;
  emulatorEnv.APPDATA = isolatedAppData;
  emulatorEnv.FIREBASE_CLI_DISABLE_UPDATE_CHECK = 'true';
  writeFileSync(passwdShim, "require('node:os').userInfo = () => ({ username: 'casaio-local-test' });\n");
  emulatorEnv.NODE_OPTIONS = `--require="${passwdShim.replaceAll('\\', '/')}"`;
  writeFileSync(isolatedConfig, JSON.stringify({
    firestore: {
      rules: resolve(projectRoot, 'firestore.rules'),
      indexes: resolve(projectRoot, 'firestore.indexes.json'),
    },
    emulators: {
      firestore: { host: '127.0.0.1', port: 18080 },
      ui: { enabled: false },
      singleProjectMode: true,
    },
  }, null, 2));

  const firebaseCli = resolve(projectRoot, 'node_modules/firebase-tools/lib/bin/firebase.js');
  const childCommand = `"${process.execPath}" "${fileURLToPath(import.meta.url)}" --run-tests`;
  const result = spawnSync(process.execPath, [
    firebaseCli,
    'emulators:exec',
    '--project',
    'demo-casaio-rules',
    '--only',
    'firestore',
    '--config',
    isolatedConfig,
    '--non-interactive',
    childCommand,
  ], {
    cwd: isolatedWorkdir,
    env: emulatorEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  if (result.error) {
    console.error('Could not start the isolated demo-project Firestore emulator.');
    process.exitCode = 1;
  } else {
    process.exitCode = result.status ?? 1;
  }
}
