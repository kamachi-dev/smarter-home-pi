import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../../config/env.js';
import { GpioManager } from '../gpio.js';

describe('Hardware Safety & Software-First Verification Guard', () => {
  it('enforces simulated hardware flags during default software test runs', () => {
    assert.equal(process.env.SIMULATE_HARDWARE, 'true');
    assert.equal(process.env.FORCE_SIMULATION, 'true');
    assert.equal(process.env.HARDWARE_TESTS, 'false');
    assert.equal(config.isSimulatedHardware, true);
    assert.equal(GpioManager.getInstance().isHardwareMode(), false);
  });

  it('defaults npm test to software-only suite and divides hardware tests into opt-in scripts', () => {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs software');
    assert.equal(pkg.scripts['test:software'], 'node scripts/run-tests.mjs software');
    assert.equal(pkg.scripts['test:hardware'], 'node scripts/run-tests.mjs hardware');
    assert.equal(pkg.scripts['test:all'], 'node scripts/run-tests.mjs all');
  });
});
