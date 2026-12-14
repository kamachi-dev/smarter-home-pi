import { SupabaseClient } from '@supabase/supabase-js';
import { SensorRegistry } from '../sensors/registry.js';
import { CarrierIrTransmitter, IrTransmitResult } from '../sensors/ir/irTransmitter.js';
import { CarrierAcCommandOptions } from '../sensors/ir/carrierAcEncoder.js';
import { CarrierIrReceiver, CarrierAcStatusEvent } from '../sensors/ir/irReceiver.js';
import { MqttBridgeService } from './mqttBridge.js';
import { config } from '../config/env.js';

export interface AcSyncOptions {
  supabase: SupabaseClient | null;
  registry: SensorRegistry;
  getLinkedHomeId: () => Promise<string | null>;
}

interface RoomAcMapping {
  irController: string;
  irTxGpio: number | null;
  irRxGpio: number | null;
  roomName?: string;
}

export class AcSyncHandler {
  private supabase: SupabaseClient | null;
  private getLinkedHomeId: () => Promise<string | null>;
  private irTransmitter: CarrierIrTransmitter;
  private irReceivers: Map<string, CarrierIrReceiver> = new Map(); // roomId -> CarrierIrReceiver
  private roomControllerMap: Map<string, RoomAcMapping> = new Map();
  private lastKnownAcPower: Map<string, boolean> = new Map();
  private currentAcTemp: number = 24;
  private currentAcMode: 'cool' | 'dry' | 'auto' | 'heat' | 'fan' = 'cool';
  private currentFanSpeed: 'auto' | 'low' | 'med' | 'high' = 'auto';

  constructor(options: AcSyncOptions) {
    this.supabase = options.supabase;
    void options.registry;
    this.getLinkedHomeId = options.getLinkedHomeId;
    this.irTransmitter = CarrierIrTransmitter.getInstance();
  }

  public updateSupabaseClient(client: SupabaseClient | null) {
    this.supabase = client;
  }

  private isLocalController(controller?: string): boolean {
    return !controller || ['main', 'hub', 'rpi'].includes(controller.toLowerCase());
  }

  private async loadRoomControllersMap(): Promise<Record<string, any>> {
    if (!this.supabase) return {};
    try {
      const homeId = await this.getLinkedHomeId();
      let q = this.supabase.from('home_states').select('value').eq('key', 'room_controllers');
      if (homeId) q = q.eq('home_id', homeId);
      const { data } = await q.maybeSingle();
      return data?.value && typeof data.value === 'object' ? data.value : {};
    } catch {
      return {};
    }
  }

  private parseGpio(raw: unknown): number | null {
    if (raw === null || raw === undefined || raw === '') return null;
    const parsed = parseInt(String(raw), 10);
    return isNaN(parsed) ? null : parsed;
  }

  private dispatchCarrierIr(
    roomId: string,
    irController: string,
    irTxGpio: number | null,
    command: CarrierAcCommandOptions
  ): IrTransmitResult | boolean {
    if (irTxGpio === null || isNaN(irTxGpio)) return false;

    if (!this.isLocalController(irController)) {
      if (config.smarterHomeToken) {
        MqttBridgeService.getInstance().publishSubCommand(config.smarterHomeToken, irController, {
          action: 'ir_ac_command',
          brand: 'carrier',
          property: 'ir_tx_gpio',
          roomId,
          txPin: irTxGpio,
          power: command.power,
          temperature: command.temperature ?? 24,
          mode: command.mode ?? 'cool',
          fan: command.fan ?? 'auto',
          protocol: command.protocol ?? 'carrier_coolix',
        });
        return true;
      }
      return false;
    }

    return this.irTransmitter.sendCarrierAcCommand(irTxGpio, command);
  }

  /**
   * Synchronize room definitions with Carrier AC IR transmitters (ir_tx_gpio)
   * and IR receivers (ir_rx_gpio).
   */
  public async syncRoomsAc(rooms: any[]): Promise<void> {
    if (!Array.isArray(rooms)) return;

    const ctrlMap = await this.loadRoomControllersMap();
    this.roomControllerMap.clear();

    for (const room of rooms) {
      const roomCtrl = ctrlMap[room.id] || {};
      const irTxGpio = this.parseGpio(
        room.ir_tx_gpio !== undefined && room.ir_tx_gpio !== null && room.ir_tx_gpio !== ''
          ? room.ir_tx_gpio
          : roomCtrl.ir_tx_gpio
      );
      const irRxGpio = this.parseGpio(
        room.ir_rx_gpio !== undefined && room.ir_rx_gpio !== null && room.ir_rx_gpio !== ''
          ? room.ir_rx_gpio
          : roomCtrl.ir_rx_gpio !== undefined && roomCtrl.ir_rx_gpio !== null && roomCtrl.ir_rx_gpio !== ''
            ? roomCtrl.ir_rx_gpio
            : room.ir_gpio ?? roomCtrl.ir_gpio
      );

      const irController = (room.ir_controller || roomCtrl.ir_controller || 'main').toLowerCase();
      const mapping: RoomAcMapping = { irController, irTxGpio, irRxGpio, roomName: room.name };

      if (room.id) this.roomControllerMap.set(room.id, mapping);
      if (room.name) {
        const norm = room.name.toLowerCase().replace(/[\s_-]/g, '');
        this.roomControllerMap.set(norm, mapping);
      }

      // Attach Carrier IR receiver on local Pi if ir_rx_gpio is configured
      if (room.id && irRxGpio !== null && this.isLocalController(irController)) {
        const existingRx = this.irReceivers.get(room.id);
        if (!existingRx || existingRx.rxBcmGpio !== irRxGpio) {
          existingRx?.stop();
          const rx = new CarrierIrReceiver({
            rxBcmGpio: irRxGpio,
            roomId: room.id,
            roomName: room.name || room.id,
          });
          rx.on('ac_status_received', (evt: CarrierAcStatusEvent) => {
            this.handleCarrierIrStatusReceived(evt).catch(() => {});
          });
          rx.start();
          this.irReceivers.set(room.id, rx);
        }
      } else if (room.id && this.irReceivers.has(room.id)) {
        this.irReceivers.get(room.id)?.stop();
        this.irReceivers.delete(room.id);
      }

      const prevPower = room.id ? this.lastKnownAcPower.get(room.id) : undefined;
      if (room.id && typeof room.ac_power === 'boolean') {
        this.lastKnownAcPower.set(room.id, room.ac_power);
        if (prevPower !== undefined && prevPower !== room.ac_power && irTxGpio !== null) {
          this.dispatchCarrierIr(room.id, irController, irTxGpio, {
            power: room.ac_power,
            temperature: typeof room.temperature === 'number' ? room.temperature : 24,
            mode: 'cool',
          });
        }
      }
    }
  }

  /**
   * Handle Realtime UPDATE/INSERT from `rooms` table:
   * transmits a Carrier AC 38kHz IR command on ir_tx_gpio when ac_power changes.
   */
  public handleRoomRecordUpdate(room: any): void {
    if (!room) return;

    const mapped = (room.id && this.roomControllerMap.get(room.id)) ||
      (room.name && this.roomControllerMap.get(room.name.toLowerCase().replace(/[\s_-]/g, '')));

    const irController = (room.ir_controller || mapped?.irController || 'main').toLowerCase();
    const irTxGpio = this.parseGpio(room.ir_tx_gpio) ?? (mapped?.irTxGpio ?? null);

    if (typeof room.ac_power === 'boolean') {
      if (room.id) this.lastKnownAcPower.set(room.id, room.ac_power);

      if (irTxGpio !== null) {
        this.dispatchCarrierIr(room.id || room.name || 'room', irController, irTxGpio, {
          power: room.ac_power,
          temperature: typeof room.temperature === 'number' ? room.temperature : 24,
          mode: 'cool',
        });
      }
    }
  }

  /**
   * Turn a specific room's AC ON or OFF by transmitting the Carrier AC IR command on ir_tx_gpio.
   */
  public setRoomAcPower(
    roomIdentifier: string,
    power: boolean,
    _source: 'realtime_supabase' | 'local_api' | 'manual' = 'realtime_supabase',
    emitIr: boolean = true
  ): boolean {
    const normalized = roomIdentifier.toLowerCase().replace(/[\s_-]/g, '');
    const mapped = this.roomControllerMap.get(roomIdentifier) || this.roomControllerMap.get(normalized);

    if (emitIr && mapped?.irTxGpio !== null && mapped?.irTxGpio !== undefined) {
      return Boolean(this.dispatchCarrierIr(roomIdentifier, mapped.irController, mapped.irTxGpio, {
        power,
        temperature: this.currentAcTemp,
        mode: this.currentAcMode,
        fan: this.currentFanSpeed,
      }));
    }

    return false;
  }

  /**
   * Explicitly transmit a Carrier AC IR command (power, temperature, mode, fan) for a room.
   */
  public sendRoomCarrierIr(roomIdentifier: string, command: CarrierAcCommandOptions): IrTransmitResult | boolean {
    const normalized = roomIdentifier.toLowerCase().replace(/[\s_-]/g, '');
    const mapped = this.roomControllerMap.get(roomIdentifier) || this.roomControllerMap.get(normalized);
    if (!mapped || mapped.irTxGpio === null) return false;
    return this.dispatchCarrierIr(roomIdentifier, mapped.irController, mapped.irTxGpio, command);
  }

  /**
   * Handle Realtime updates to global Climate controls (`acTemp`, `acMode`, `fanSpeed`, `acPower`)
   * from `home_states` so thermostat/mode/fan changes on the Climate page immediately transmit
   * updated Carrier AC 38kHz IR commands to all rooms whose AC is ON (or all IR-enabled rooms on `acPower`).
   */
  public handleClimateStateUpdate(key: string, value: any): number {
    let changed = false;

    if (key === 'acTemp' && typeof value === 'number' && !isNaN(value)) {
      const clamped = Math.max(17, Math.min(30, Math.round(value)));
      if (clamped !== this.currentAcTemp) {
        this.currentAcTemp = clamped;
        changed = true;
      }
    } else if (key === 'acMode' && typeof value === 'string') {
      const norm = value.toLowerCase() as 'cool' | 'dry' | 'auto' | 'heat' | 'fan';
      if (['cool', 'dry', 'auto', 'heat', 'fan'].includes(norm) && norm !== this.currentAcMode) {
        this.currentAcMode = norm;
        changed = true;
      }
    } else if (key === 'fanSpeed' && typeof value === 'string') {
      const lower = value.toLowerCase();
      const mappedFan = (lower === 'medium' ? 'med' : lower) as 'auto' | 'low' | 'med' | 'high';
      if (['auto', 'low', 'med', 'high'].includes(mappedFan) && mappedFan !== this.currentFanSpeed) {
        this.currentFanSpeed = mappedFan;
        changed = true;
      }
    } else if (key === 'acPower' && typeof value === 'boolean') {
      changed = true;
    }

    if (!changed) return 0;

    let sentCount = 0;
    const visitedRooms = new Set<string>();

    for (const [roomKey, mapping] of Array.from(this.roomControllerMap.entries())) {
      const dedupeKey = `${mapping.roomName || roomKey}:${mapping.irTxGpio ?? 'none'}`;
      if (visitedRooms.has(dedupeKey)) continue;

      const isRoomOn = this.lastKnownAcPower.get(roomKey);
      if (key === 'acPower') {
        visitedRooms.add(dedupeKey);
        this.lastKnownAcPower.set(roomKey, Boolean(value));
        if (mapping.irTxGpio !== null) {
          this.dispatchCarrierIr(roomKey, mapping.irController, mapping.irTxGpio, {
            power: Boolean(value),
            temperature: this.currentAcTemp,
            mode: this.currentAcMode,
            fan: this.currentFanSpeed,
          });
          sentCount += 1;
        }
      } else if (isRoomOn === true && mapping.irTxGpio !== null) {
        visitedRooms.add(dedupeKey);
        this.dispatchCarrierIr(roomKey, mapping.irController, mapping.irTxGpio, {
          power: true,
          temperature: this.currentAcTemp,
          mode: this.currentAcMode,
          fan: this.currentFanSpeed,
        });
        sentCount += 1;
      }
    }

    return sentCount;
  }

  /**
   * Toggle a single room's AC (Carrier IR TX) and persist to Supabase (`rooms.ac_power` + `home_states.acPower`)
   * so both `smarter-home-pi` local dashboard and `smarter-home` Climate page stay synced.
   */
  public async toggleRoomAcWithSync(
    roomId: string,
    power: boolean,
    opts?: { temperature?: number; mode?: 'cool' | 'dry' | 'auto' | 'heat' | 'fan'; fan?: 'auto' | 'low' | 'med' | 'high' }
  ): Promise<{ success: boolean; roomId: string; power: boolean; irResult: IrTransmitResult | boolean }> {
    const temp = typeof opts?.temperature === 'number' ? opts.temperature : this.currentAcTemp;
    const mode = opts?.mode || this.currentAcMode;
    const fan = opts?.fan || this.currentFanSpeed;

    this.lastKnownAcPower.set(roomId, power);
    const mapped = this.roomControllerMap.get(roomId);

    let irResult: IrTransmitResult | boolean = false;
    if (mapped && mapped.irTxGpio !== null) {
      irResult = this.dispatchCarrierIr(roomId, mapped.irController, mapped.irTxGpio, {
        power,
        temperature: temp,
        mode,
        fan,
      });
    }

    if (this.supabase) {
      const now = new Date().toISOString();
      try {
        await this.supabase.from('rooms').update({ ac_power: power, updated_at: now }).eq('id', roomId);
        const anyOn = Array.from(this.lastKnownAcPower.values()).some(Boolean);
        const homeId = await this.getLinkedHomeId();
        if (homeId) {
          await this.supabase.from('home_states').upsert(
            { home_id: homeId, key: 'acPower', value: anyOn, updated_at: now },
            { onConflict: 'home_id,key' }
          );
        }
      } catch {}
    }

    return { success: true, roomId, power, irResult };
  }

  /**
   * Master AC toggle for all rooms (local dashboard test switch & synced with smarter-home Climate page).
   */
  public async setAllRoomsAcPower(
    power: boolean,
    opts?: { temperature?: number; mode?: 'cool' | 'dry' | 'auto' | 'heat' | 'fan'; fan?: 'auto' | 'low' | 'med' | 'high' }
  ): Promise<{ success: boolean; power: boolean; updatedRooms: string[] }> {
    const updatedRooms: string[] = [];
    const seen = new Set<string>();

    for (const [key, mapping] of Array.from(this.roomControllerMap.entries())) {
      const normName = mapping.roomName ? mapping.roomName.toLowerCase().replace(/[\s_-]/g, '') : '';
      if (normName && key === normName && this.roomControllerMap.has(key)) {
        const hasOtherId = Array.from(this.roomControllerMap.entries()).some(
          ([k, m]) => k !== key && m.roomName === mapping.roomName
        );
        if (hasOtherId) continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);

      await this.toggleRoomAcWithSync(key, power, opts);
      updatedRooms.push(key);
    }

    return { success: true, power, updatedRooms };
  }

  /**
   * Feed raw IR receiver pulses for a room (used for loopback verification & tests).
   */
  public ingestIrPulsesForRoom(roomId: string, pulsesUs: number[]): CarrierAcStatusEvent | null {
    const rx = this.irReceivers.get(roomId);
    if (!rx) return null;
    return rx.ingestPulses(pulsesUs);
  }

  /**
   * Syncs decoded Carrier AC status captured by the IR receiver back to Supabase & dashboard.
   */
  public async handleCarrierIrStatusReceived(event: CarrierAcStatusEvent): Promise<void> {
    this.lastKnownAcPower.set(event.roomId, event.power);

    // 1. Update room ac_power in Supabase so dashboard reflects real AC status
    if (this.supabase) {
      try {
        await this.supabase
          .from('rooms')
          .update({ ac_power: event.power, updated_at: event.timestamp })
          .eq('id', event.roomId);
      } catch {}
    }

    // 2. Broadcast ir_ac_status over MQTT and POST to smarter-home /api/pi/telemetry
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
}
