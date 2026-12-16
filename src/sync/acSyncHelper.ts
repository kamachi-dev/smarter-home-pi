import { MqttBridgeService } from './mqttBridge.js';
import { CarrierAcStatusEvent } from '../sensors/ir/irReceiver.js';
import { config } from '../config/env.js';

export type AcMode = 'cool' | 'dry' | 'auto' | 'heat' | 'fan';
export type AcFan = 'auto' | 'low' | 'med' | 'high';

export interface RoomAcState {
  power: boolean;
  temp: number;
  mode: AcMode;
  fan: AcFan;
  timestamp: number;
}

export interface RoomAcMapping {
  irController: string;
  irTxGpio: number | null;
  irRxGpio: number | null;
  roomName?: string;
}

export function parseGpioNumber(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const parsed = parseInt(String(raw), 10);
  return isNaN(parsed) ? null : parsed;
}

export function clampAcTemp(raw: unknown, fallback: number = 24): number {
  const num = typeof raw === 'number' ? raw : Number(raw);
  if (raw === null || raw === undefined || raw === '' || isNaN(num)) {
    return Math.max(17, Math.min(30, Math.round(fallback)));
  }
  return Math.max(17, Math.min(30, Math.round(num)));
}

export function normalizeAcMode(raw: unknown, fallback: AcMode = 'cool'): AcMode {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return ['cool', 'dry', 'auto', 'heat', 'fan'].includes(norm) ? (norm as AcMode) : fallback;
}

export function normalizeAcFan(raw: unknown, fallback: AcFan = 'auto'): AcFan {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  const mapped = norm === 'medium' ? 'med' : norm;
  return ['auto', 'low', 'med', 'high'].includes(mapped) ? (mapped as AcFan) : fallback;
}

export function isSameRoomAcState(
  prev: RoomAcState | undefined,
  next: Omit<RoomAcState, 'timestamp'>
): boolean {
  return Boolean(
    prev &&
    prev.power === next.power &&
    prev.temp === next.temp &&
    prev.mode === next.mode &&
    prev.fan === next.fan
  );
}

export async function dispatchCarrierIrStatusTelemetry(event: CarrierAcStatusEvent): Promise<void> {
  if (process.env.NODE_ENV === 'test' && process.env.HARDWARE_TESTS !== 'true') {
    return;
  }

  const payload = {
    source: 'raspberry-pi-ir-rx',
    type: 'ir_ac_status',
    sensorId: `sensor-ir-${event.rxBcmGpio}`,
    sensorName: `${event.roomName} Carrier IR Receiver`,
    data: {
      brand: event.brand,
      protocol: event.protocol,
      power: event.power,
      temperature: event.temperature,
      mode: event.mode,
      fan: event.fan,
      hexCode: event.hexCode,
      roomId: event.roomId,
      location: event.roomName,
      rxBcmGpio: event.rxBcmGpio,
      confirmedByRx: true,
      timestamp: event.timestamp,
    },
  };

  if (config.smarterHomeToken) {
    MqttBridgeService.getInstance().broadcastLocalTelemetry(config.smarterHomeToken, payload);
  }

  if (config.smarterHomeApiUrl && Boolean(config.smarterHomeApiUrl)) {
    try {
      const targetUrl = `${config.smarterHomeApiUrl.replace(/\/$/, '')}/api/pi/telemetry`;
      await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pi-token': config.smarterHomeToken,
          'x-pi-api-key': config.smarterHomeApiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2500),
      });
    } catch {}
  }
}
