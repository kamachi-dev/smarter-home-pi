import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  CarrierAcCommandOptions,
  CarrierAcFan,
  CarrierAcMode,
  DecodedCarrierIrSignal,
  EncodedCarrierIrSignal,
} from './carrierAcEncoder.js';

export interface IrlingoSymbolDef {
  mark: number;
  space: number;
}

export interface IrlingoProfile {
  description: string;
  frequency: number;
  dutycycle?: number;
  symboldefinitions: Record<string, IrlingoSymbolDef>;
  template: string;
  features: Record<string, Record<string, string>>;
  tests?: Array<{ description: string; features: Record<string, string>; outcome: string }>;
}

const FAN_TO_IRLINGO: Record<CarrierAcFan, string> = {
  auto: 'AUTO',
  low: '1',
  med: '2',
  high: '3',
};

const IRLINGO_TO_FAN: Record<string, CarrierAcFan> = {
  AUTO: 'auto',
  '1': 'low',
  '2': 'med',
  '3': 'high',
  '4': 'high',
};

const cachedProfiles = new Map<string, IrlingoProfile>();

export function resolveIrlingoBinary(): string | null {
  const candidates = [
    process.env.IRLINGO_BIN,
    path.resolve(__dirname, '../../../vendor/irlingo/irlingo'),
    path.resolve(process.cwd(), 'vendor/irlingo/irlingo'),
    '/usr/bin/irlingo',
    '/usr/local/bin/irlingo',
  ].filter(Boolean) as string[];

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

export function resolveCarrierProfilePath(profileName: 'hvac_carrier_mca' | 'hvac_carrier_nqv' = 'hvac_carrier_mca'): string | null {
  const fileName = `${profileName}.json`;
  const candidates = [
    path.resolve(__dirname, `../../../vendor/irlingo/remotes/carrier/${fileName}`),
    path.resolve(process.cwd(), `vendor/irlingo/remotes/carrier/${fileName}`),
    `/usr/share/irlingo/conf/remotes/carrier/${fileName}`,
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function loadIrlingoProfile(profileName: 'hvac_carrier_mca' | 'hvac_carrier_nqv' = 'hvac_carrier_mca'): IrlingoProfile | null {
  if (cachedProfiles.has(profileName)) return cachedProfiles.get(profileName)!;
  const profilePath = resolveCarrierProfilePath(profileName);
  if (!profilePath) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(profilePath, 'utf8')) as IrlingoProfile;
    cachedProfiles.set(profileName, parsed);
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Expands an IRLingo symbol string (e.g. `H-10110010-01001101-...-0`) into a raw
 * microsecond mark/space pulse array using the profile's `symboldefinitions`.
 */
export function irlingoSymbolsToPulses(symbolString: string, profile: IrlingoProfile): number[] {
  const pulses: number[] = [];
  const defs = profile.symboldefinitions;
  for (let i = 0; i < symbolString.length; i++) {
    const ch = symbolString[i];
    const def = defs[ch];
    if (!def || (def.mark === 0 && def.space === 0)) continue;
    pulses.push(def.mark);
    // Final trailing symbol only needs its stop mark (matching irlingo's 199-pulse count)
    if (i < symbolString.length - 1) {
      pulses.push(def.space);
    }
  }
  return pulses;
}

function symbolStringToHex(symbolString: string): string {
  const firstFrame = symbolString.split('W')[0] || symbolString;
  const bits = firstFrame.replace(/[^01]/g, '');
  if (bits.length < 48) return '0x000000';
  const b0 = parseInt(bits.slice(0, 8), 2);
  const b1 = parseInt(bits.slice(16, 24), 2);
  const b2 = parseInt(bits.slice(32, 40), 2);
  return '0x' + [b0, b1, b2].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export interface IrlingoEncodeResult extends EncodedCarrierIrSignal {
  engine: 'irlingo';
  symbolString: string;
  transmittedByLirc: boolean;
}

/**
 * Encodes a Carrier AC command using the IRLingo CLI (`vendor/irlingo/irlingo`) and
 * its bundled `hvac_carrier_mca.json` remote configuration.
 */
export function encodeCarrierWithIrlingo(
  input: CarrierAcCommandOptions,
  profileName: 'hvac_carrier_mca' | 'hvac_carrier_nqv' = 'hvac_carrier_mca'
): IrlingoEncodeResult | null {
  const bin = resolveIrlingoBinary();
  const profilePath = resolveCarrierProfilePath(profileName);
  const profile = loadIrlingoProfile(profileName);
  if (!bin || !profilePath || !profile) return null;

  const temp = Math.max(17, Math.min(30, Math.round(typeof input.temperature === 'number' && !isNaN(input.temperature) ? input.temperature : 24)));
  const mode: CarrierAcMode = input.mode || 'cool';
  const fan: CarrierAcFan = input.fan || 'auto';
  const power = Boolean(input.power);

  const args = [
    '--remote', profilePath,
    '--feature', `power=${power ? 'ON' : 'OFF'}`,
    '--feature', `temperature=${temp}`,
    '--feature', `mode=${mode.toUpperCase()}`,
    '--feature', `fan=${FAN_TO_IRLINGO[fan] || 'AUTO'}`,
    '--verbose', 'DEBUG',
  ];

  // In test/simulated mode, point transmitter to /dev/null so irlingo never attempts hardware /dev/lirc0
  if (
    process.env.SIMULATE_HARDWARE === 'true' ||
    process.env.FORCE_SIMULATION === 'true' ||
    (process.env.NODE_ENV === 'test' && process.env.HARDWARE_TESTS !== 'true')
  ) {
    args.push('--transmitter', '/dev/null');
  }

  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 3000 });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const match = combined.match(/Transmitting:\s+([01HW\-]+)/);
  if (!match || !match[1]) return null;

  const symbolString = match[1].trim();
  const pulsesUs = irlingoSymbolsToPulses(symbolString, profile);
  const hexCode = symbolStringToHex(symbolString);
  const mode2Text = pulsesUs.map((us, idx) => `${idx % 2 === 0 ? 'pulse' : 'space'} ${us}`).join('\n') + '\n';
  const transmittedByLirc = res.status === 0 && !args.includes('/dev/null');

  return {
    brand: 'carrier',
    protocol: 'carrier_coolix',
    carrierHz: 38000,
    hexCode,
    pulsesUs,
    mode2Text,
    options: {
      power,
      temperature: temp,
      mode,
      fan,
      protocol: 'carrier_coolix',
    },
    engine: 'irlingo',
    symbolString,
    transmittedByLirc,
  };
}

function approx(actual: number, expected: number, tol = 0.35): boolean {
  return Math.abs(actual - expected) <= expected * tol;
}

function matchesMask(candidate: string, mask: string): boolean {
  const len = Math.min(candidate.length, mask.length);
  for (let i = 0; i < len; i++) {
    const expected = mask[i];
    if (expected === '0' || expected === '1') {
      if (candidate[i] !== expected) return false;
    }
  }
  return true;
}

/**
 * Decodes raw microsecond IR pulses directly against IRLingo's `hvac_carrier_mca.json`
 * `symboldefinitions` and `features` bitmasks.
 */
export function decodeCarrierWithIrlingoProfile(
  pulsesUs: number[],
  profileName: 'hvac_carrier_mca' | 'hvac_carrier_nqv' = 'hvac_carrier_mca'
): DecodedCarrierIrSignal | null {
  const profile = loadIrlingoProfile(profileName);
  if (!profile || !Array.isArray(pulsesUs) || pulsesUs.length < 98) return null;

  const defs = profile.symboldefinitions;
  const H = defs['H'];
  const ONE = defs['1'];
  const ZERO = defs['0'];
  if (!H || !ONE || !ZERO) return null;

  if (!approx(pulsesUs[0], H.mark) || !approx(pulsesUs[1], H.space)) return null;

  // Reconstruct 48-bit first frame symbol string matching profile.template layout:
  // H-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX-XXXXXXXX
  const bits: string[] = [];
  for (let i = 2; i < 2 + 48 * 2; i += 2) {
    const mark = pulsesUs[i];
    const space = pulsesUs[i + 1];
    if (!approx(mark, ONE.mark, 0.45)) return null;
    if (approx(space, ONE.space, 0.35)) {
      bits.push('1');
    } else if (approx(space, ZERO.space, 0.45)) {
      bits.push('0');
    } else {
      return null;
    }
  }

  const byteVals = [0, 1, 2, 3, 4, 5].map((b) => parseInt(bits.slice(b * 8, b * 8 + 8).join(''), 2));
  const [b0, nb0, b1, nb1, b2, nb2] = byteVals;
  if (((b0 ^ nb0) & 0xFF) !== 0xFF || ((b1 ^ nb1) & 0xFF) !== 0xFF || ((b2 ^ nb2) & 0xFF) !== 0xFF) {
    return null;
  }
  if (b0 !== 0xB2) return null;

  const hexCode = '0x' + [b0, b1, b2].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const formatted = `H-${[0, 1, 2, 3, 4, 5].map((b) => bits.slice(b * 8, b * 8 + 8).join('')).join('-')}`;

  // Check power using IRLingo profile features
  const powerFeatures = profile.features.power || {};
  if (powerFeatures['OFF'] && matchesMask(formatted, powerFeatures['OFF'])) {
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

  // Decode mode from B2 mode/temp bits (B1 bits may be overridden by fan speed in hvac_carrier_mca.json)
  const tempNibble = (b2 >> 4) & 0xF;
  const modeBits = (b2 >> 2) & 0x3;
  const modeMap: Record<number, CarrierAcMode> = { 0x0: 'cool', 0x1: 'dry', 0x2: 'auto', 0x3: 'heat' };
  const mode: CarrierAcMode = tempNibble === 0xE && modeBits === 0x1 ? 'fan' : (modeMap[modeBits] ?? 'cool');

  // Match temperature from IRLingo profile features
  let temperature: number | null = mode === 'fan' ? null : 24;
  if (mode !== 'fan') {
    const tempFeatures = profile.features.temperature || {};
    for (const [tempStr, mask] of Object.entries(tempFeatures)) {
      if (matchesMask(formatted, mask)) {
        temperature = Number(tempStr);
        break;
      }
    }
  }

  // Match fan speed
  const fanNibble = (b1 >> 4) & 0xF;
  const fan: CarrierAcFan = fanNibble === 0x9 ? 'low' : fanNibble === 0x5 ? 'med' : fanNibble === 0x3 ? 'high' : 'auto';
  const _fanMapCheck = IRLINGO_TO_FAN;
  void _fanMapCheck;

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
