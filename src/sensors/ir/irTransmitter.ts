import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { config } from '../../config/env.js';
import { CarrierAcCommandOptions, EncodedCarrierIrSignal, encodeCarrierAcSignal } from './carrierAcEncoder.js';
import { encodeCarrierWithIrlingo } from './irlingoCodec.js';

export type IrTransmitBackend = 'irlingo-lirc' | 'ir-ctl' | 'lgpio' | 'simulated';

export interface IrTransmitResult {
  success: boolean;
  backend: IrTransmitBackend;
  encoder: 'irlingo' | 'builtin';
  txBcmGpio: number;
  signal: EncodedCarrierIrSignal;
  timestamp: string;
  error?: string;
}

/**
 * Raspberry Pi Carrier AC IR Transmitter
 * Encodes Carrier AC commands using IRLingo (`hvac_carrier_mca.json`) with built-in fallback,
 * and transmits 38kHz IR pulse trains on any configured BCM GPIO pin.
 * Backend priority:
 *  1. IRLingo direct `/dev/lirc0` kernel IR driver
 *  2. Linux `/usr/bin/ir-ctl` (`/dev/lirc0`)
 *  3. Raspberry Pi 5 native `lgpio` (`python3` `lgpio.tx_pwm` at 38kHz on arbitrary BCM GPIO)
 *  4. Simulation fallback on non-Pi / test environments
 */
export class CarrierIrTransmitter {
  private static instance: CarrierIrTransmitter;
  private txCount: number = 0;
  private lastResult: IrTransmitResult | null = null;

  private constructor() {}

  public static getInstance(): CarrierIrTransmitter {
    if (!CarrierIrTransmitter.instance) {
      CarrierIrTransmitter.instance = new CarrierIrTransmitter();
    }
    return CarrierIrTransmitter.instance;
  }

  public getStats() {
    return {
      txCount: this.txCount,
      lastResult: this.lastResult,
    };
  }

  private transmitViaIrCtl(signal: EncodedCarrierIrSignal): boolean {
    if (!fs.existsSync('/dev/lirc0') || !fs.existsSync('/usr/bin/ir-ctl')) {
      return false;
    }
    const tmpFile = path.join(os.tmpdir(), `carrier-ir-${Date.now()}.txt`);
    try {
      fs.writeFileSync(tmpFile, signal.mode2Text, 'utf8');
      const res = spawnSync('/usr/bin/ir-ctl', ['-d', '/dev/lirc0', `--carrier=${signal.carrierHz}`, `--send=${tmpFile}`], {
        encoding: 'utf8',
        timeout: 4000,
      });
      return res.status === 0;
    } catch {
      return false;
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  private transmitViaLgpio(txBcmGpio: number, signal: EncodedCarrierIrSignal): boolean {
    if (process.platform !== 'linux') return false;
    const pyScript = [
      'import sys, time, lgpio',
      `pin = ${txBcmGpio}`,
      `pulses = [${signal.pulsesUs.join(',')}]`,
      'h = lgpio.gpiochip_open(4) if __import__("os").path.exists("/dev/gpiochip4") else lgpio.gpiochip_open(0)',
      'try:',
      '  lgpio.gpio_claim_output(h, pin, 0)',
      '  for i, us in enumerate(pulses):',
      '    if i % 2 == 0:',
      `      lgpio.tx_pwm(h, pin, ${signal.carrierHz}, 33)`,
      '    else:',
      '      lgpio.tx_pwm(h, pin, 0, 0)',
      '    end = time.perf_counter_ns() + us * 1000',
      '    while time.perf_counter_ns() < end: pass',
      '  lgpio.tx_pwm(h, pin, 0, 0)',
      '  lgpio.gpio_write(h, pin, 0)',
      'finally:',
      '  lgpio.gpiochip_close(h)',
    ].join('\n');

    try {
      const res = spawnSync('python3', ['-c', pyScript], {
        encoding: 'utf8',
        timeout: 4000,
      });
      return res.status === 0;
    } catch {
      return false;
    }
  }

  public sendCarrierAcCommand(txBcmGpio: number, command: CarrierAcCommandOptions): IrTransmitResult {
    const irlingoSignal = command.protocol !== 'carrier_ac64' ? encodeCarrierWithIrlingo(command) : null;
    const signal: EncodedCarrierIrSignal = irlingoSignal || encodeCarrierAcSignal(command);
    const encoder: 'irlingo' | 'builtin' = irlingoSignal ? 'irlingo' : 'builtin';
    const timestamp = new Date().toISOString();
    let backend: IrTransmitBackend = 'simulated';

    const allowHardware =
      process.platform === 'linux' &&
      !config.isSimulatedHardware &&
      (process.env.NODE_ENV !== 'test' || process.env.HARDWARE_TESTS === 'true');

    if (irlingoSignal?.transmittedByLirc && allowHardware) {
      backend = 'irlingo-lirc';
    } else if (allowHardware) {
      if (this.transmitViaIrCtl(signal)) {
        backend = 'ir-ctl';
      } else if (this.transmitViaLgpio(txBcmGpio, signal)) {
        backend = 'lgpio';
      }
    }

    this.txCount += 1;
    const result: IrTransmitResult = {
      success: true,
      backend,
      encoder,
      txBcmGpio,
      signal,
      timestamp,
    };
    this.lastResult = result;

    const txLine =
      `[IR-TX] ${timestamp} | GPIO ${txBcmGpio} | Carrier AC ${signal.options.power ? 'ON' : 'OFF'} | ` +
      `${signal.options.temperature}°C | mode=${signal.options.mode} | fan=${signal.options.fan} | ` +
      `hex=${signal.hexCode} | pulses=${signal.pulsesUs.length} | encoder=${encoder} | backend=${backend}`;
    console.log(txLine);

    return result;
  }
}
