#!/usr/bin/env node
/**
 * Raspberry Pi Physical Carrier AC IR Loopback Verification Script
 * Point your IR Transmitter LED (TX pin) at your 38kHz IR Receiver (RX pin, e.g. TSOP4838 / VS1838B)
 * and run:
 *   node scripts/test_carrier_ir_loopback.mjs --tx 23 --rx 22
 */
import { spawn } from 'child_process';
import { encodeCarrierAcSignal, decodeCarrierAcPulses } from '../dist/sensors/ir/carrierAcEncoder.js';
import { CarrierIrTransmitter } from '../dist/sensors/ir/irTransmitter.js';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? Number(args[idx + 1]) : fallback;
};

const txPin = getArg('--tx', 23);
const rxPin = getArg('--rx', 22);

console.log(`=== Carrier AC IR Hardware Loopback Test (TX=GPIO ${txPin}, RX=GPIO ${rxPin}) ===`);
console.log('Ensure IR emitter LED on TX pin is aimed at the 38kHz IR receiver on RX pin.\n');

const pyRx = [
  'import os, time, json, lgpio',
  `pin = ${rxPin}`,
  'h = lgpio.gpiochip_open(4) if os.path.exists("/dev/gpiochip4") else lgpio.gpiochip_open(0)',
  'lgpio.gpio_claim_alert(h, pin, lgpio.BOTH_EDGES)',
  'pulses = []',
  'last_tick = None',
  'def cb(chip, gpio, level, tick):',
  '  global last_tick, pulses',
  '  if last_tick is not None:',
  '    dt_us = int((tick - last_tick) / 1000)',
  '    if 150 <= dt_us <= 20000: pulses.append(dt_us)',
  '  last_tick = tick',
  'lgpio.callback(h, pin, lgpio.BOTH_EDGES, cb)',
  'deadline = time.time() + 4.0',
  'while time.time() < deadline:',
  '  time.sleep(0.02)',
  '  if pulses and last_tick is not None and (time.monotonic_ns() - last_tick) > 20_000_000:',
  '    print(json.dumps(pulses), flush=True)',
  '    break',
  'lgpio.gpiochip_close(h)',
].join('\n');

const rxProc = spawn('python3', ['-u', '-c', pyRx], { stdio: ['ignore', 'pipe', 'inherit'] });
let rxOut = '';
rxProc.stdout.on('data', (d) => { rxOut += d.toString(); });

setTimeout(() => {
  const expected = encodeCarrierAcSignal({ power: true, temperature: 23, mode: 'cool', fan: 'auto' });
  console.log(`Transmitting Carrier AC ON (23°C, cool) [hex=${expected.hexCode}, pulses=${expected.pulsesUs.length}]...`);
  const txRes = CarrierIrTransmitter.getInstance().sendCarrierAcCommand(txPin, { power: true, temperature: 23, mode: 'cool', fan: 'auto' });
  console.log(`TX completed via backend=${txRes.backend}`);
}, 300);

rxProc.on('close', () => {
  const trimmed = rxOut.trim();
  if (!trimmed) {
    console.error('❌ No IR pulse train captured on RX pin. Check wiring, 38kHz receiver polarity, and LED alignment.');
    process.exit(1);
  }
  const captured = JSON.parse(trimmed);
  console.log(`Captured ${captured.length} pulse/space timings on GPIO ${rxPin}.`);
  const decoded = decodeCarrierAcPulses(captured);
  if (!decoded) {
    console.error('❌ Captured pulses did not decode as a valid Carrier AC frame.');
    process.exit(1);
  }
  console.log('✅ Decoded Carrier AC status from RX pin:', decoded);
  process.exit(0);
});
