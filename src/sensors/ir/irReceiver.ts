import EventEmitter from 'events';
import { spawn, ChildProcess } from 'child_process';
import { config } from '../../config/env.js';
import { decodeCarrierAcPulses, DecodedCarrierIrSignal } from './carrierAcEncoder.js';
import { decodeCarrierWithIrlingoProfile } from './irlingoCodec.js';

export interface CarrierAcStatusEvent extends DecodedCarrierIrSignal {
  roomId: string;
  roomName: string;
  rxBcmGpio: number;
  timestamp: string;
}

/**
 * Raspberry Pi Carrier AC IR Receiver
 * Captures 38kHz demodulated IR pulse trains on any BCM GPIO input pin (using lgpio edge alerts on RPi 5)
 * and decodes Carrier AC power/temperature/mode/fan frames using IRLingo's Carrier JSON profile
 * (with built-in fallback) to keep dashboard AC status in sync.
 */
export class CarrierIrReceiver extends EventEmitter {
  public readonly rxBcmGpio: number;
  public readonly roomId: string;
  public readonly roomName: string;
  private worker: ChildProcess | null = null;
  private rxCount: number = 0;
  private lastStatus: CarrierAcStatusEvent | null = null;

  constructor(options: { rxBcmGpio: number; roomId: string; roomName: string }) {
    super();
    this.rxBcmGpio = options.rxBcmGpio;
    this.roomId = options.roomId;
    this.roomName = options.roomName;
  }

  public getStats() {
    return {
      rxBcmGpio: this.rxBcmGpio,
      roomId: this.roomId,
      roomName: this.roomName,
      rxCount: this.rxCount,
      lastStatus: this.lastStatus,
      isListening: this.worker !== null,
    };
  }

  /**
   * Ingest a raw microsecond mark/space pulse array (from hardware edge capture or unit/loopback tests)
   * and emit `ac_status_received` if it decodes as a valid Carrier AC frame.
   */
  public ingestPulses(pulsesUs: number[]): CarrierAcStatusEvent | null {
    const decoded = decodeCarrierWithIrlingoProfile(pulsesUs) || decodeCarrierAcPulses(pulsesUs);
    if (!decoded) return null;

    const event: CarrierAcStatusEvent = {
      ...decoded,
      roomId: this.roomId,
      roomName: this.roomName,
      rxBcmGpio: this.rxBcmGpio,
      timestamp: new Date().toISOString(),
    };

    this.rxCount += 1;
    this.lastStatus = event;
    console.log(
      `[CarrierIrReceiver] Decoded Carrier AC IR on GPIO ${this.rxBcmGpio} (${this.roomName}): ` +
      `${event.power ? `ON ${event.temperature ?? '?'}°C ${event.mode} (fan=${event.fan})` : 'OFF'} [hex=${event.hexCode}]`
    );
    this.emit('ac_status_received', event);
    return event;
  }

  public start(): void {
    if (this.worker) return;
    if (
      process.platform !== 'linux' ||
      config.isSimulatedHardware ||
      (process.env.NODE_ENV === 'test' && process.env.HARDWARE_TESTS !== 'true')
    ) {
      return;
    }

    // Spawn lightweight Python lgpio edge-capture worker for RPi 5 (active-low IR receiver like TSOP4838 / VS1838B)
    const pyScript = [
      'import os, sys, time, json, lgpio',
      `pin = ${this.rxBcmGpio}`,
      'h = lgpio.gpiochip_open(4) if os.path.exists("/dev/gpiochip4") else lgpio.gpiochip_open(0)',
      'lgpio.gpio_claim_alert(h, pin, lgpio.BOTH_EDGES)',
      'pulses = []',
      'last_tick = None',
      'def cb(chip, gpio, level, tick):',
      '  global last_tick, pulses',
      '  if last_tick is not None:',
      '    dt_us = int((tick - last_tick) / 1000)',
      '    if 150 <= dt_us <= 20000:',
      '      pulses.append(dt_us)',
      '  last_tick = tick',
      'lgpio.callback(h, pin, lgpio.BOTH_EDGES, cb)',
      'try:',
      '  while True:',
      '    time.sleep(0.02)',
      '    if pulses and last_tick is not None:',
      '      idle_us = int((time.monotonic_ns() - last_tick) / 1000)',
      '      if idle_us > 15000:',
      '        if len(pulses) >= 96:',
      '          print(json.dumps(pulses), flush=True)',
      '        pulses = []',
      'except KeyboardInterrupt:',
      '  pass',
      'finally:',
      '  lgpio.gpiochip_close(h)',
    ].join('\n');

    try {
      this.worker = spawn('python3', ['-u', '-c', pyScript], { stdio: ['ignore', 'pipe', 'ignore'] });
      let buffer = '';
      this.worker.stdout?.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              this.ingestPulses(parsed);
            }
          } catch {}
        }
      });
      this.worker.on('exit', () => {
        this.worker = null;
      });
    } catch {
      this.worker = null;
    }
  }

  public stop(): void {
    if (this.worker) {
      try { this.worker.kill(); } catch {}
      this.worker = null;
    }
  }
}
