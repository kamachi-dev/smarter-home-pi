import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const srcDir = path.join(rootDir, 'src');
const tsxCli = path.join(rootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');

function collectTestFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isHardwareTest(filePath) {
  const relPath = path.relative(srcDir, filePath);
  return (
    /\.hardware\.test\.ts$/i.test(relPath) ||
    /(?:^|[\\/])__tests__[\\/]hardware(?:[\\/]|$)/i.test(relPath)
  );
}

function runSuite(label, files, envOverrides) {
  if (files.length === 0) {
    if (label === 'hardware') {
      console.log(
        '[test:hardware] No hardware test files found (*.hardware.test.ts or __tests__/hardware/*.test.ts). Physical hardware verification can be run manually via node scripts/test_carrier_ir_loopback.mjs when connected.'
      );
    } else {
      console.log(`[test:${label}] No ${label} test files found.`);
    }
    return 0;
  }

  console.log(`[test:${label}] Running ${files.length} ${label} test file(s)...`);
  const result = spawnSync(process.execPath, [tsxCli, '--test', ...files], {
    cwd: rootDir,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...envOverrides,
    },
  });

  if (result.error) {
    console.error(`[test:${label}] Failed to launch test runner:`, result.error);
    return 1;
  }
  return result.status ?? 1;
}

const mode = (process.argv[2] || 'software').toLowerCase();
if (!['software', 'hardware', 'all'].includes(mode)) {
  console.error(`Unknown test mode "${mode}". Expected one of: software, hardware, all.`);
  process.exit(1);
}

const allTestFiles = collectTestFiles(srcDir);
const hardwareFiles = allTestFiles.filter(isHardwareTest);
const softwareFiles = allTestFiles.filter((file) => !isHardwareTest(file));

const softwareEnv = {
  NODE_ENV: 'test',
  SIMULATE_HARDWARE: 'true',
  FORCE_SIMULATION: 'true',
  HARDWARE_TESTS: 'false',
};

const hardwareEnv = {
  NODE_ENV: 'test',
  SIMULATE_HARDWARE: 'false',
  FORCE_SIMULATION: 'false',
  HARDWARE_TESTS: 'true',
};

if (mode === 'software') {
  process.exit(runSuite('software', softwareFiles, softwareEnv));
}

if (mode === 'hardware') {
  process.exit(runSuite('hardware', hardwareFiles, hardwareEnv));
}

const swStatus = runSuite('software', softwareFiles, softwareEnv);
if (swStatus !== 0) {
  process.exit(swStatus);
}
process.exit(runSuite('hardware', hardwareFiles, hardwareEnv));
