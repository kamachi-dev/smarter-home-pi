import { SupabaseClient } from '@supabase/supabase-js';
import { SensorRegistry } from '../sensors/registry.js';
import { CarrierIrTransmitter, IrTransmitResult } from '../sensors/ir/irTransmitter.js';
import { CarrierAcCommandOptions } from '../sensors/ir/carrierAcEncoder.js';
import { CarrierIrReceiver, CarrierAcStatusEvent } from '../sensors/ir/irReceiver.js';
import { MqttBridgeService } from './mqttBridge.js';
import { config } from '../config/env.js';
import {
  AcFan,
  AcMode,
  RoomAcMapping,
  RoomAcState,
  clampAcTemp,
  dispatchCarrierIrStatusTelemetry,
  isSameRoomAcState,
  normalizeAcFan,
  normalizeAcMode,
  parseGpioNumber,
} from './acSyncHelper.js';

export interface AcSyncOptions {
  supabase: SupabaseClient | null;
  registry: SensorRegistry;
  getLinkedHomeId: () => Promise<string | null>;
}

export class AcSyncHandler {
  private supabase: SupabaseClient | null;
  private getLinkedHomeId: () => Promise<string | null>;
  private irTransmitter: CarrierIrTransmitter;
  private irReceivers: Map<string, CarrierIrReceiver> = new Map(); // roomId -> CarrierIrReceiver
  private roomControllerMap: Map<string, RoomAcMapping> = new Map();
  private lastKnownAcPower: Map<string, boolean> = new Map();
  private lastKnownAcState: Map<string, RoomAcState> = new Map();
  private currentAcTemp: number = 24;
  private currentAcMode: AcMode = 'cool';
  private currentFanSpeed: AcFan = 'auto';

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
    return parseGpioNumber(raw);
  }

  private clampTemp(raw: unknown, fallback: number = this.currentAcTemp): number {
    return clampAcTemp(raw, fallback);
  }

  private normalizeMode(raw: unknown, fallback: AcMode = this.currentAcMode): AcMode {
    return normalizeAcMode(raw, fallback);
  }

  private normalizeFan(raw: unknown, fallback: AcFan = this.currentFanSpeed): AcFan {
    return normalizeAcFan(raw, fallback);
  }

  private shouldSkipDuplicateTx(roomId: string, next: Omit<RoomAcState, 'timestamp'>): boolean {
    const prev = this.lastKnownAcState.get(roomId);
    return Boolean(isSameRoomAcState(prev, next) && Date.now() - prev!.timestamp < 1500);
  }

  private recordAcState(roomId: string, next: Omit<RoomAcState, 'timestamp'>): void {
    this.lastKnownAcPower.set(roomId, next.power);
    this.lastKnownAcState.set(roomId, { ...next, timestamp: Date.now() });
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

      const prevState = room.id ? this.lastKnownAcState.get(room.id) : undefined;
      if (room.id && typeof room.ac_power === 'boolean') {
        const nextState: Omit<RoomAcState, 'timestamp'> = {
          power: room.ac_power,
          temp: this.clampTemp(room.ac_temp ?? room.targetTemperature, this.currentAcTemp),
          mode: this.normalizeMode(room.ac_mode, this.currentAcMode),
          fan: this.normalizeFan(room.ac_fan, this.currentFanSpeed),
        };
        const changed = prevState !== undefined && !isSameRoomAcState(prevState, nextState);
        const deduped = this.shouldSkipDuplicateTx(room.id, nextState);
        this.recordAcState(room.id, nextState);

        if (changed && !deduped && irTxGpio !== null) {
          this.dispatchCarrierIr(room.id, irController, irTxGpio, {
            power: nextState.power,
            temperature: nextState.temp,
            mode: nextState.mode,
            fan: nextState.fan,
          });
        }
      }
    }
  }

  /**
   * Handle Realtime UPDATE/INSERT or explicit `ac_toggle` broadcast for a room:
   * transmits a Carrier AC 38kHz IR command on ir_tx_gpio when AC settings change.
   */
  public handleRoomRecordUpdate(room: any): void {
    if (!room) return;

    const mapped = (room.id && this.roomControllerMap.get(room.id)) ||
      (room.name && this.roomControllerMap.get(room.name.toLowerCase().replace(/[\s_-]/g, '')));

    const irController = (room.ir_controller || mapped?.irController || 'main').toLowerCase();
    const irTxGpio = this.parseGpio(room.ir_tx_gpio) ?? (mapped?.irTxGpio ?? null);
    const roomKey = room.id || room.name || 'room';
    const prevState = this.lastKnownAcState.get(roomKey);

    if (typeof room.ac_power === 'boolean') {
      const nextState: Omit<RoomAcState, 'timestamp'> = {
        power: room.ac_power,
        temp: this.clampTemp(room.ac_temp ?? room.targetTemperature, prevState?.temp ?? this.currentAcTemp),
        mode: this.normalizeMode(room.ac_mode, prevState?.mode ?? this.currentAcMode),
        fan: this.normalizeFan(room.ac_fan, prevState?.fan ?? this.currentFanSpeed),
      };

      const isExplicitBroadcast = Boolean(room.forceEmit);
      if (this.shouldSkipDuplicateTx(roomKey, nextState)) {
        return;
      }
      if (!isExplicitBroadcast && isSameRoomAcState(prevState, nextState)) {
        return;
      }

      this.recordAcState(roomKey, nextState);

      if (irTxGpio !== null) {
        this.dispatchCarrierIr(roomKey, irController, irTxGpio, {
          power: nextState.power,
          temperature: nextState.temp,
          mode: nextState.mode,
          fan: nextState.fan,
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
    if (key === 'acTemp' && typeof value === 'number' && !isNaN(value)) {
      const clamped = this.clampTemp(value, this.currentAcTemp);
      if (clamped === this.currentAcTemp) return 0;
      return this.handleMasterAcCommand({ temperature: clamped });
    }
    if (key === 'acMode' && typeof value === 'string') {
      const norm = this.normalizeMode(value, this.currentAcMode);
      if (norm === this.currentAcMode || !['cool', 'dry', 'auto', 'heat', 'fan'].includes(value.toLowerCase())) return 0;
      return this.handleMasterAcCommand({ mode: norm });
    }
    if (key === 'fanSpeed' && typeof value === 'string') {
      const lower = value.toLowerCase();
      const mapped = lower === 'medium' ? 'med' : lower;
      if (!['auto', 'low', 'med', 'high'].includes(mapped) || mapped === this.currentFanSpeed) return 0;
      return this.handleMasterAcCommand({ fan: mapped });
    }
    if (key === 'acPower' && typeof value === 'boolean') {
      return this.handleMasterAcCommand({ power: value });
    }
    return 0;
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
    const temp = this.clampTemp(opts?.temperature, this.currentAcTemp);
    const mode = this.normalizeMode(opts?.mode, this.currentAcMode);
    const fan = this.normalizeFan(opts?.fan, this.currentFanSpeed);

    this.recordAcState(roomId, { power, temp, mode, fan });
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
        await this.supabase
          .from('rooms')
          .update({ ac_power: power, ac_temp: temp, ac_mode: mode, ac_fan: fan, updated_at: now })
          .eq('id', roomId);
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
   * Apply a unified master AC command (power, temperature, mode, fan) across IR-enabled rooms
   * as a single combined Carrier AC 38kHz IR command per room.
   */
  public handleMasterAcCommand(payload: {
    power?: boolean;
    temperature?: number;
    ac_temp?: number;
    mode?: string;
    ac_mode?: string;
    fan?: string;
    ac_fan?: string;
    forceEmit?: boolean;
  }): number {
    if (!payload) return 0;
    const rawTemp = payload.temperature ?? payload.ac_temp;
    const rawMode = payload.mode ?? payload.ac_mode;
    const rawFan = payload.fan ?? payload.ac_fan;

    if (rawTemp !== undefined && rawTemp !== null) {
      this.currentAcTemp = this.clampTemp(rawTemp, this.currentAcTemp);
    }
    if (rawMode !== undefined && rawMode !== null) {
      this.currentAcMode = this.normalizeMode(rawMode, this.currentAcMode);
    }
    if (rawFan !== undefined && rawFan !== null) {
      this.currentFanSpeed = this.normalizeFan(rawFan, this.currentFanSpeed);
    }

    let sentCount = 0;
    const visitedRooms = new Set<string>();

    for (const [roomKey, mapping] of Array.from(this.roomControllerMap.entries())) {
      const dedupeKey = `${mapping.roomName || roomKey}:${mapping.irTxGpio ?? 'none'}`;
      if (visitedRooms.has(dedupeKey) || mapping.irTxGpio === null) continue;
      visitedRooms.add(dedupeKey);

      const prevPower = this.lastKnownAcPower.get(roomKey) ?? false;
      const targetPower = typeof payload.power === 'boolean' ? payload.power : prevPower;
      if (typeof payload.power !== 'boolean' && !prevPower) continue;

      const nextState: Omit<RoomAcState, 'timestamp'> = {
        power: targetPower,
        temp: this.currentAcTemp,
        mode: this.currentAcMode,
        fan: this.currentFanSpeed,
      };
      if (this.shouldSkipDuplicateTx(roomKey, nextState)) continue;

      this.recordAcState(roomKey, nextState);
      this.dispatchCarrierIr(roomKey, mapping.irController, mapping.irTxGpio, {
        power: nextState.power,
        temperature: nextState.temp,
        mode: nextState.mode,
        fan: nextState.fan,
      });
      sentCount += 1;
    }

    return sentCount;
  }

  /**
   * Syncs decoded Carrier AC status captured by the IR receiver back to Supabase & dashboard.
   */
  public async handleCarrierIrStatusReceived(event: CarrierAcStatusEvent): Promise<void> {
    const temp = this.clampTemp(event.temperature, this.currentAcTemp);
    const mode = this.normalizeMode(event.mode, this.currentAcMode);
    const fan = this.normalizeFan(event.fan, this.currentFanSpeed);

    // Record received state before updating Supabase so Realtime echoes don't re-blast IR
    this.recordAcState(event.roomId, { power: event.power, temp, mode, fan });

    // 1. Update room ac_power, ac_temp, ac_mode, ac_fan in Supabase so dashboard reflects real AC status
    if (this.supabase) {
      try {
        await this.supabase
          .from('rooms')
          .update({
            ac_power: event.power,
            ac_temp: temp,
            ac_mode: mode,
            ac_fan: fan,
            updated_at: event.timestamp,
          })
          .eq('id', event.roomId);
      } catch {}
    }

    // 2. Broadcast ir_ac_status over MQTT and POST to smarter-home /api/pi/telemetry
    await dispatchCarrierIrStatusTelemetry(event);
  }
}
