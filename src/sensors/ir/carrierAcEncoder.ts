export type CarrierAcMode = 'cool' | 'dry' | 'auto' | 'heat' | 'fan';
export type CarrierAcFan = 'auto' | 'low' | 'med' | 'high';
export type CarrierProtocol = 'carrier_coolix' | 'carrier_ac64';

export interface CarrierAcCommandOptions {
  power: boolean;
  temperature?: number; // 17..30 °C (default 24)
  mode?: CarrierAcMode; // default 'cool'
  fan?: CarrierAcFan; // default 'auto'
  protocol?: CarrierProtocol; // default 'carrier_coolix'
}

export interface EncodedCarrierIrSignal {
  brand: 'carrier';
  protocol: CarrierProtocol;
  carrierHz: 38000;
  hexCode: string;
  pulsesUs: number[]; // alternating mark, space, mark, space... in microseconds
  mode2Text: string;  // format accepted by Linux `ir-ctl --send`
  options: Required<CarrierAcCommandOptions>;
}

/**
 * Standard Carrier / Coolix 4-bit Gray-coded temperature nibble (17°C - 30°C)
 * Reference: IRremoteESP8266 ir_Coolix.cpp / Carrier split & inverter AC remotes
 */
const COOLIX_TEMP_MAP: Record<number, number> = {
  17: 0x0,
  18: 0x1,
  19: 0x3,
  20: 0x2,
  21: 0x6,
  22: 0x7,
  23: 0x5,
  24: 0x4,
  25: 0xC,
  26: 0xD,
  27: 0x9,
  28: 0x8,
  29: 0xA,
  30: 0xB,
};

const COOLIX_MODE_BITS: Record<CarrierAcMode, number> = {
  cool: 0x0,
  dry: 0x1,
  auto: 0x2,
  heat: 0x3,
  fan: 0x1, // Fan uses dry mode bits with 0xE temp nibble
};

const COOLIX_FAN_BITS: Record<CarrierAcFan, number> = {
  auto: 0xB,
  low: 0x9,
  med: 0x5,
  high: 0x3,
};

function clampTemp(temp?: number): number {
  if (typeof temp !== 'number' || isNaN(temp)) return 24;
  return Math.max(17, Math.min(30, Math.round(temp)));
}

function appendByteMsb(pulses: number[], byte: number, bitMark: number, oneSpace: number, zeroSpace: number): void {
  for (let bit = 7; bit >= 0; bit--) {
    pulses.push(bitMark);
    pulses.push(((byte >> bit) & 1) ? oneSpace : zeroSpace);
  }
}

/**
 * Encodes a Carrier AC command into a 38kHz raw mark/space microsecond pulse train.
 * - `carrier_coolix` (default): 24-bit Carrier/Coolix protocol (each byte followed by its bitwise
 *   complement = 48 bits, repeated twice with a 5200µs gap, 4500/4500µs header, 560/1690/560µs bits).
 * - `carrier_ac64`: 64-bit Carrier NEC-style protocol (9000/4500µs header, 560/1690/560µs bits).
 */
export function encodeCarrierAcSignal(input: CarrierAcCommandOptions): EncodedCarrierIrSignal {
  const options: Required<CarrierAcCommandOptions> = {
    power: Boolean(input.power),
    temperature: clampTemp(input.temperature),
    mode: input.mode || 'cool',
    fan: input.fan || 'auto',
    protocol: input.protocol || 'carrier_coolix',
  };

  const pulsesUs: number[] = [];
  let hexCode = '';

  if (options.protocol === 'carrier_ac64') {
    // Carrier AC64 (NEC-style 9000/4500 header, 4 bytes + inverted complement = 64 bits)
    const b0 = 0x4D; // Carrier AC64 manufacturer prefix
    const b1 = options.power ? 0xB2 : 0x7B;
    const tempVal = Math.max(0, Math.min(15, options.temperature - 16));
    const modeVal = COOLIX_MODE_BITS[options.mode] ?? 0;
    const fanVal = options.fan === 'low' ? 1 : options.fan === 'med' ? 2 : options.fan === 'high' ? 3 : 0;
    const b2 = ((fanVal & 0x3) << 6) | ((modeVal & 0x3) << 4) | (tempVal & 0xF);
    const b3 = (b0 + b1 + b2) & 0xFF;

    const bytes = [b0, (~b0) & 0xFF, b1, (~b1) & 0xFF, b2, (~b2) & 0xFF, b3, (~b3) & 0xFF];
    hexCode = '0x' + bytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

    pulsesUs.push(9000, 4500);
    for (const b of bytes) {
      appendByteMsb(pulsesUs, b, 560, 1690, 560);
    }
    pulsesUs.push(560); // trailing stop mark
  } else {
    // Carrier / Coolix 24-bit protocol (B0=0xB2, B1=Fan/Power, B2=Temp/Mode)
    const b0 = 0xB2;
    let b1: number;
    let b2: number;

    if (!options.power) {
      // Standard Carrier/Coolix OFF command: 0xB27BE0
      b1 = 0x7B;
      b2 = 0xE0;
    } else {
      const fanNibble = COOLIX_FAN_BITS[options.fan] ?? 0xB;
      b1 = ((fanNibble & 0xF) << 4) | 0xF;
      const tempNibble = options.mode === 'fan' ? 0xE : (COOLIX_TEMP_MAP[options.temperature] ?? 0x4);
      const modeBits = (COOLIX_MODE_BITS[options.mode] ?? 0x0) << 2;
      b2 = ((tempNibble & 0xF) << 4) | (modeBits & 0x0C);
    }

    const frameBytes = [b0, (~b0) & 0xFF, b1, (~b1) & 0xFF, b2, (~b2) & 0xFF];
    hexCode = '0x' + [b0, b1, b2].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

    // Carrier/Coolix transmits the 48-bit frame twice with a 5200µs gap
    for (let repeat = 0; repeat < 2; repeat++) {
      pulsesUs.push(4500, 4500);
      for (const b of frameBytes) {
        appendByteMsb(pulsesUs, b, 560, 1690, 560);
      }
      pulsesUs.push(560);
      if (repeat === 0) {
        pulsesUs.push(5200);
      }
    }
  }

  const mode2Lines = pulsesUs.map((us, idx) => `${idx % 2 === 0 ? 'pulse' : 'space'} ${us}`);

  return {
    brand: 'carrier',
    protocol: options.protocol,
    carrierHz: 38000,
    hexCode,
    pulsesUs,
    mode2Text: mode2Lines.join('\n') + '\n',
    options,
  };
}

export interface DecodedCarrierIrSignal {
  brand: 'carrier';
  protocol: CarrierProtocol;
  power: boolean;
  temperature: number | null;
  mode: CarrierAcMode;
  fan: CarrierAcFan;
  hexCode: string;
}

const COOLIX_TEMP_REVERSE: Record<number, number> = Object.fromEntries(
  Object.entries(COOLIX_TEMP_MAP).map(([temp, code]) => [code, Number(temp)])
);

const COOLIX_MODE_REVERSE: Record<number, CarrierAcMode> = {
  0x0: 'cool',
  0x1: 'dry',
  0x2: 'auto',
  0x3: 'heat',
};

const COOLIX_FAN_REVERSE: Record<number, CarrierAcFan> = {
  0xB: 'auto',
  0x9: 'low',
  0x5: 'med',
  0x3: 'high',
};

function approx(actual: number, expected: number, tolerance = 0.35): boolean {
  return Math.abs(actual - expected) <= expected * tolerance;
}

function decodeBitsMsb(pulsesUs: number[], startIndex: number, byteCount: number): number[] | null {
  const needed = byteCount * 16;
  if (startIndex + needed > pulsesUs.length) return null;

  const bytes: number[] = [];
  let idx = startIndex;
  for (let b = 0; b < byteCount; b++) {
    let val = 0;
    for (let bit = 7; bit >= 0; bit--) {
      const mark = pulsesUs[idx++];
      const space = pulsesUs[idx++];
      if (!approx(mark, 560, 0.45)) return null;
      if (approx(space, 1690, 0.35)) {
        val |= 1 << bit;
      } else if (!approx(space, 560, 0.45)) {
        return null;
      }
    }
    bytes.push(val);
  }
  return bytes;
}

/**
 * Decodes a raw microsecond mark/space IR pulse train captured from a 38kHz IR receiver
 * into a structured Carrier AC status command (power, temperature, mode, fan).
 * Returns null if the signal is not a valid Carrier/Coolix or Carrier AC64 frame.
 */
export function decodeCarrierAcPulses(pulsesUs: number[]): DecodedCarrierIrSignal | null {
  if (!Array.isArray(pulsesUs) || pulsesUs.length < 98) return null;

  // 1. Carrier / Coolix 48-bit frame (4500/4500µs header, 6 bytes: B0, ~B0, B1, ~B1, B2, ~B2)
  if (approx(pulsesUs[0], 4500) && approx(pulsesUs[1], 4500)) {
    const bytes = decodeBitsMsb(pulsesUs, 2, 6);
    if (!bytes) return null;
    const [b0, nb0, b1, nb1, b2, nb2] = bytes;
    // Validate inverted complement bytes & Carrier/Coolix 0xB2 prefix
    if (((b0 ^ nb0) & 0xFF) !== 0xFF) return null;
    if (((b1 ^ nb1) & 0xFF) !== 0xFF) return null;
    if (((b2 ^ nb2) & 0xFF) !== 0xFF) return null;
    if (b0 !== 0xB2) return null;

    const hexCode = '0x' + [b0, b1, b2].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

    // Standard OFF frame: 0xB27BE0
    if (b1 === 0x7B && b2 === 0xE0) {
      return {
        brand: 'carrier',
        protocol: 'carrier_coolix',
        power: false,
        temperature: null,
        mode: 'cool',
        fan: 'auto',
        hexCode,
      };
    }

    const fanNibble = (b1 >> 4) & 0xF;
    const tempNibble = (b2 >> 4) & 0xF;
    const modeBits = (b2 >> 2) & 0x3;

    const isFanMode = tempNibble === 0xE && modeBits === 0x1;
    const temperature = isFanMode ? null : (COOLIX_TEMP_REVERSE[tempNibble] ?? 24);
    const mode: CarrierAcMode = isFanMode ? 'fan' : (COOLIX_MODE_REVERSE[modeBits] ?? 'cool');
    const fan: CarrierAcFan = COOLIX_FAN_REVERSE[fanNibble] ?? 'auto';

    return {
      brand: 'carrier',
      protocol: 'carrier_coolix',
      power: true,
      temperature,
      mode,
      fan,
      hexCode,
    };
  }

  // 2. Carrier AC64 64-bit NEC-style frame (9000/4500µs header, 8 bytes)
  if (approx(pulsesUs[0], 9000) && approx(pulsesUs[1], 4500) && pulsesUs.length >= 130) {
    const bytes = decodeBitsMsb(pulsesUs, 2, 8);
    if (!bytes) return null;
    const [b0, nb0, b1, nb1, b2, nb2, b3, nb3] = bytes;
    if (((b0 ^ nb0) & 0xFF) !== 0xFF) return null;
    if (((b1 ^ nb1) & 0xFF) !== 0xFF) return null;
    if (((b2 ^ nb2) & 0xFF) !== 0xFF) return null;
    if (((b3 ^ nb3) & 0xFF) !== 0xFF) return null;
    if (b0 !== 0x4D || ((b0 + b1 + b2) & 0xFF) !== b3) return null;

    const power = b1 !== 0x7B;
    const fanBits = (b2 >> 6) & 0x3;
    const modeBits = (b2 >> 4) & 0x3;
    const tempVal = (b2 & 0xF) + 16;
    const fan: CarrierAcFan = fanBits === 1 ? 'low' : fanBits === 2 ? 'med' : fanBits === 3 ? 'high' : 'auto';
    const mode: CarrierAcMode = COOLIX_MODE_REVERSE[modeBits] ?? 'cool';
    const hexCode = '0x' + bytes.map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();

    return {
      brand: 'carrier',
      protocol: 'carrier_ac64',
      power,
      temperature: power ? tempVal : null,
      mode,
      fan,
      hexCode,
    };
  }

  return null;
}
