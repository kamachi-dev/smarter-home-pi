import { SupabaseClient } from '@supabase/supabase-js';
import { SensorRegistry } from '../sensors/registry.js';
import { RelaySensor } from '../sensors/relay/index.js';
import { CarrierIrTransmitter, IrTransmitResult } from '../sensors/ir/irTransmitter.js';
import { CarrierAcCommandOptions } from '../sensors/ir/carrierAcEncoder.js';
import { CarrierIrReceiver, CarrierAcStatusEvent } from '../sensors/ir/irReceiver.js';
import { SensorConfig } from '../types/index.js';
import { getPinByBcmGpio } from '../hardware/pinout.js';
import { MqttBridgeService } from './mqttBridge.js';
import { config } from '../config/env.js';

export interface AcSyncOptions {
  supabase: SupabaseClient | null;
  registry: SensorRegistry;
  getLinkedHomeId: () => Promise<string | null>;
}

interface RoomAcMapping {
  controller: string;
  bcmGpio: number | null;
  irController: string;
  irTxGpio: number | null;
  irRxGpio: number | null;
  roomName?: string;
}

export class AcSyncHandler {
  private supabase: SupabaseClient | null;
  private registry: SensorRegistry;
  private getLinkedHomeId: () => Promise<string | null>;
  private irTransmitter: CarrierIrTransmitter;
  private activeRelayMap: Map<number, RelaySensor> = new Map(); // bcmGpio -> RelaySensor
  private irReceivers: Map<string, CarrierIrReceiver> = new Map(); // roomId -> CarrierIrReceiver
  private roomControllerMap: Map<string, RoomAcMapping> = new Map();
  private lastKnownAcPower: Map<string, boolean> = new Map();
  private currentAcTemp: number = 24;
  private currentAcMode: 'cool' | 'dry' | 'auto' | 'heat' | 'fan' = 'cool';
  private currentFanSpeed: 'auto' | 'low' | 'med' | 'high' = 'auto';

  constructor(options: AcSyncOptions) {
    this.supabase = options.supabase;
    this.registry = options.registry;
    this.getLinkedHomeId = options.getLinkedHomeId;
    this.irTransmitter = CarrierIrTransmitter.getInstance();
    this.indexExistingRelays();
  }

  public updateSupabaseClient(client: SupabaseClient | null) {
    this.supabase = client;
  }

  private isLocalController(controller?: string): boolean {
    return !controller || ['main', 'hub', 'rpi'].includes(controller.toLowerCase());
  }

  private indexExistingRelays(): void {
    const sensors = this.registry.getAllSensors();
    for (const sensor of sensors) {
      if (sensor instanceof RelaySensor && sensor.bcmGpio !== undefined) {
        if (sensor.id.startsWith('sensor-ac-relay-')) {
          this.activeRelayMap.set(sensor.bcmGpio, sensor);
        }
      }
    }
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
   * Synchronize room definitions with ac_gpio relays and linked ir_tx_gpio Carrier AC transmitters.
   */
  public async syncRoomsAc(rooms: any[]): Promise<void> {
    if (!Array.isArray(rooms)) return;

    const ctrlMap = await this.loadRoomControllersMap();
    this.roomControllerMap.clear();
    const activePins = new Set<number>();

    for (const room of rooms) {
      const roomCtrl = ctrlMap[room.id] || {};
      const bcmGpio = room.ac_gpio !== null && room.ac_gpio !== undefined && room.ac_gpio !== ''
        ? parseInt(String(room.ac_gpio), 10)
        : null;
      const rawIrTx = room.ir_tx_gpio !== undefined && room.ir_tx_gpio !== null && room.ir_tx_gpio !== ''
        ? room.ir_tx_gpio
        : roomCtrl.ir_tx_gpio;
      const irTxGpio = rawIrTx !== null && rawIrTx !== undefined && rawIrTx !== '' && !isNaN(parseInt(String(rawIrTx), 10))
        ? parseInt(String(rawIrTx), 10)
        : null;

      const rawIrRx = room.ir_rx_gpio !== undefined && room.ir_rx_gpio !== null && room.ir_rx_gpio !== ''
        ? room.ir_rx_gpio
        : roomCtrl.ir_rx_gpio !== undefined && roomCtrl.ir_rx_gpio !== null && roomCtrl.ir_rx_gpio !== ''
          ? roomCtrl.ir_rx_gpio
          : room.ir_gpio ?? roomCtrl.ir_gpio;
      const irRxGpio = rawIrRx !== null && rawIrRx !== undefined && rawIrRx !== '' && !isNaN(parseInt(String(rawIrRx), 10))
        ? parseInt(String(rawIrRx), 10)
        : null;

      const controller = (room.ac_controller || roomCtrl.ac_controller || 'main').toLowerCase();
      const irController = (room.ir_controller || roomCtrl.ir_controller || 'main').toLowerCase();
      const mapping: RoomAcMapping = { controller, bcmGpio, irController, irTxGpio, irRxGpio, roomName: room.name };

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
        // Transmit Carrier IR signal if power state transitioned during sync
        if (prevPower !== undefined && prevPower !== room.ac_power && irTxGpio !== null) {
          this.dispatchCarrierIr(room.id, irController, irTxGpio, {
            power: room.ac_power,
            temperature: typeof room.temperature === 'number' ? room.temperature : 24,
            mode: 'cool',
          });
        }
      }

      if (bcmGpio === null || isNaN(bcmGpio)) continue;
      if (!this.isLocalController(controller)) continue;

      activePins.add(bcmGpio);
      const sensorId = `sensor-ac-relay-${bcmGpio}`;
      let relay = this.registry.getSensor(sensorId) as RelaySensor | undefined;

      if (!relay) {
        const pin = getPinByBcmGpio(bcmGpio);
        const sensorConfig: SensorConfig = {
          id: sensorId,
          name: `${room.name || 'Room'} AC Power Relay (GPIO ${bcmGpio})`,
          type: 'relay',
          pinNumber: pin?.pinNumber,
          bcmGpio,
          pollIntervalMs: 0,
          enabled: true,
          options: {
            activeLow: false,
            isAcRelay: true,
            roomId: room.id,
            roomName: room.name,
            irTxGpio,
            initialPower: Boolean(room.ac_power)
          }
        };

        try {
          relay = (await this.registry.registerSensor(sensorConfig, true)) as RelaySensor;
          console.log(`[AcSyncHandler] Registered AC Relay for room "${room.name}" on GPIO ${bcmGpio}${irTxGpio !== null ? ` (linked Carrier IR TX GPIO ${irTxGpio})` : ''}`);
        } catch (err) {
          console.warn(`[AcSyncHandler] Failed to register AC relay on GPIO ${bcmGpio}:`, (err as Error).message);
        }
      }

      if (relay) {
        this.activeRelayMap.set(bcmGpio, relay);
        if (typeof room.ac_power === 'boolean') {
          relay.setPower(room.ac_power, 'realtime_supabase');
        }
      }
    }

    for (const [gpio] of Array.from(this.activeRelayMap.entries())) {
      if (!activePins.has(gpio)) {
        this.activeRelayMap.delete(gpio);
      }
    }
  }

  /**
   * Handle Realtime UPDATE/INSERT from `rooms` table:
   * switches the AC relay AND transmits a Carrier AC 38kHz IR command on ir_tx_gpio.
   */
  public handleRoomRecordUpdate(room: any): void {
    if (!room) return;
    const bcmGpio = room.ac_gpio !== null && room.ac_gpio !== undefined && room.ac_gpio !== ''
      ? parseInt(String(room.ac_gpio), 10)
      : null;

    const mapped = (room.id && this.roomControllerMap.get(room.id)) ||
      (room.name && this.roomControllerMap.get(room.name.toLowerCase().replace(/[\s_-]/g, '')));

    const controller = (room.ac_controller || mapped?.controller || 'main').toLowerCase();
    const irController = (room.ir_controller || mapped?.irController || 'main').toLowerCase();
    const rawIrTx = room.ir_tx_gpio !== undefined && room.ir_tx_gpio !== null && room.ir_tx_gpio !== ''
      ? parseInt(String(room.ir_tx_gpio), 10)
      : (mapped?.irTxGpio ?? null);
    const irTxGpio = rawIrTx !== null && !isNaN(rawIrTx) ? rawIrTx : null;

    if (typeof room.ac_power === 'boolean') {
      if (room.id) this.lastKnownAcPower.set(room.id, room.ac_power);

      // 1. Transmit Carrier AC IR signal on linked IR transmitter pin (local Pi or sub-controller)
      if (irTxGpio !== null) {
        this.dispatchCarrierIr(room.id || room.name || 'room', irController, irTxGpio, {
          power: room.ac_power,
          temperature: typeof room.temperature === 'number' ? room.temperature : 24,
          mode: 'cool',
        });
      }
    }

    // 2. Actuate AC Power Relay (sub-controller over MQTT or local Pi GPIO)
    if (!this.isLocalController(controller)) {
      if (config.smarterHomeToken && typeof room.ac_power === 'boolean') {
        MqttBridgeService.getInstance().publishSubCommand(config.smarterHomeToken, controller, {
          action: 'set_power',
          property: 'ac_gpio',
          roomId: room.id,
          pin: bcmGpio,
          txPin: irTxGpio,
          brand: 'carrier',
          power: room.ac_power
        });
      }
      return;
    }

    if (bcmGpio !== null && !isNaN(bcmGpio)) {
      const relay = this.getRelayByGpio(bcmGpio);
      if (relay && typeof room.ac_power === 'boolean') {
        console.log(`[AcSyncHandler] Realtime AC state update for room "${room.name || room.id}" (GPIO ${bcmGpio}): ${room.ac_power ? 'ON' : 'OFF'}`);
        relay.setPower(room.ac_power, 'realtime_supabase');
        return;
      }
    }

    if (typeof room.ac_power === 'boolean') {
      this.setRoomAcPower(room.id || room.name, room.ac_power, 'realtime_supabase', false);
    }
  }

  /**
   * Turn a specific room's AC relay ON or OFF and send the linked Carrier AC IR command.
   */
  public setRoomAcPower(
    roomIdentifier: string,
    power: boolean,
    source: 'realtime_supabase' | 'local_api' | 'manual' = 'realtime_supabase',
    emitIr: boolean = true
  ): boolean {
    const normalized = roomIdentifier.toLowerCase().replace(/[\s_-]/g, '');
    const mapped = this.roomControllerMap.get(roomIdentifier) || this.roomControllerMap.get(normalized);
    let found = false;

    if (emitIr && mapped?.irTxGpio !== null && mapped?.irTxGpio !== undefined) {
      const irRes = this.dispatchCarrierIr(roomIdentifier, mapped.irController, mapped.irTxGpio, {
        power,
        temperature: 24,
        mode: 'cool',
      });
      if (irRes) found = true;
    }

    if (mapped && !this.isLocalController(mapped.controller)) {
      if (config.smarterHomeToken) {
        MqttBridgeService.getInstance().publishSubCommand(config.smarterHomeToken, mapped.controller, {
          action: 'set_power',
          property: 'ac_gpio',
          roomId: roomIdentifier,
          pin: mapped.bcmGpio,
          txPin: mapped.irTxGpio,
          brand: 'carrier',
          power
        });
        return true;
      }
    }

    for (const sensor of this.registry.getAllSensors()) {
      if (sensor instanceof RelaySensor && sensor.config.options?.isAcRelay) {
        const opt = sensor.config.options || {};
        const sensorRoomId = (opt.roomId || '').toLowerCase().replace(/[\s_-]/g, '');
        const sensorRoomName = (opt.roomName || sensor.name || '').toLowerCase().replace(/[\s_-]/g, '');

        if (sensorRoomId === normalized || sensorRoomName.includes(normalized)) {
          sensor.setPower(power, source);
          found = true;
        }
      }
    }

    return found;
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
      const dedupeKey = `${mapping.roomName || roomKey}:${mapping.bcmGpio ?? 'none'}:${mapping.irTxGpio ?? 'none'}`;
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
        if (mapping.bcmGpio !== null) {
          const relay = this.getRelayByGpio(mapping.bcmGpio);
          if (relay) relay.setPower(Boolean(value), 'realtime_supabase');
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
   * Toggle a single room's AC (relay + Carrier IR TX) and persist to Supabase (`rooms.ac_power` + `home_states.acPower`)
   * so both `smarter-home-pi` local dashboard and `smarter-home` Climate page stay 100% synced.
   */
  public async toggleRoomAcWithSync(
    roomId: string,
    power: boolean,
    opts?: { temperature?: number; mode?: 'cool' | 'dry' | 'auto' | 'heat' | 'fan'; fan?: 'auto' | 'low' | 'med' | 'high' }
  ): Promise<{ success: boolean; roomId: string; power: boolean; irResult: IrTransmitResult | boolean; relayUpdated: boolean }> {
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

    let relayUpdated = false;
    if (mapped && mapped.bcmGpio !== null) {
      if (this.isLocalController(mapped.controller)) {
        const relay = this.getRelayByGpio(mapped.bcmGpio);
        if (relay) {
          relay.setPower(power, 'local_api');
          relayUpdated = true;
        }
      } else if (config.smarterHomeToken) {
        MqttBridgeService.getInstance().publishSubCommand(config.smarterHomeToken, mapped.controller, {
          action: 'set_power',
          property: 'ac_gpio',
          roomId,
          pin: mapped.bcmGpio,
          txPin: mapped.irTxGpio,
          brand: 'carrier',
          power,
        });
        relayUpdated = true;
      }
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

    return { success: true, roomId, power, irResult, relayUpdated };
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
      // Only iterate primary room IDs (skip normalized name aliases)
      const normName = mapping.roomName ? mapping.roomName.toLowerCase().replace(/[\s_-]/g, '') : '';
      if (normName && key === normName && this.roomControllerMap.has(key)) {
        // Check if another entry has the same roomName with a different key (UUID)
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

    // 1. Keep local AC relay in sync if present
    const mapped = this.roomControllerMap.get(event.roomId);
    if (mapped?.bcmGpio !== null && mapped?.bcmGpio !== undefined) {
      const relay = this.getRelayByGpio(mapped.bcmGpio);
      if (relay && relay.getPower() !== event.power) {
        relay.setPower(event.power, 'local_api');
      }
    }

    // 2. Update room ac_power in Supabase so dashboard reflects real AC status
    if (this.supabase) {
      try {
        await this.supabase
          .from('rooms')
          .update({ ac_power: event.power, updated_at: event.timestamp })
          .eq('id', event.roomId);
      } catch {}
    }

    // 3. Broadcast ir_ac_status over MQTT and POST to smarter-home /api/pi/telemetry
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

  public getRelayByGpio(bcmGpio: number): RelaySensor | undefined {
    return this.activeRelayMap.get(bcmGpio) ||
      (this.registry.getAllSensors().find(s => s.type === 'relay' && s.bcmGpio === bcmGpio && s.config.options?.isAcRelay) as RelaySensor | undefined);
  }
}
