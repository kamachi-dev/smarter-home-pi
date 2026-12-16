import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { encodeCarrierAcSignal } from '../carrierAcEncoder.js';
import { CarrierIrTransmitter } from '../irTransmitter.js';
import { AcSyncHandler } from '../../../sync/acSyncHandler.js';

describe('Carrier AC IR Encoder & Transmitter + AcSyncHandler Integration', () => {
  it('encodes Carrier/Coolix OFF command (0xB27BE0) with 38kHz repeated frame pulses', () => {
    const offSignal = encodeCarrierAcSignal({ power: false });
    assert.equal(offSignal.brand, 'carrier');
    assert.equal(offSignal.carrierHz, 38000);
    assert.equal(offSignal.hexCode, '0xB27BE0');
    // 2 repeats * (2 header + 48*2 bits + 1 stop) + 1 inter-frame gap = 2 * 99 + 1 = 199 pulses
    assert.equal(offSignal.pulsesUs.length, 199);
    assert.equal(offSignal.pulsesUs[0], 4500);
    assert.equal(offSignal.pulsesUs[1], 4500);
    assert.ok(offSignal.mode2Text.startsWith('pulse 4500\nspace 4500\n'));
  });

  it('encodes Carrier/Coolix ON command with clamped temperature (17-30°C) and mode', () => {
    const onSignal = encodeCarrierAcSignal({ power: true, temperature: 22, mode: 'cool', fan: 'auto' });
    assert.equal(onSignal.options.temperature, 22);
    assert.notEqual(onSignal.hexCode, '0xB27BE0');
    assert.ok(onSignal.hexCode.startsWith('0xB2'));
    assert.equal(onSignal.pulsesUs.length, 199);

    // Clamping test
    const clampedHigh = encodeCarrierAcSignal({ power: true, temperature: 40 });
    assert.equal(clampedHigh.options.temperature, 30);
    const clampedLow = encodeCarrierAcSignal({ power: true, temperature: 10 });
    assert.equal(clampedLow.options.temperature, 17);
  });

  it('encodes Carrier AC64 64-bit NEC-style protocol when selected', () => {
    const sig = encodeCarrierAcSignal({ power: true, temperature: 24, mode: 'cool', protocol: 'carrier_ac64' });
    assert.equal(sig.protocol, 'carrier_ac64');
    assert.equal(sig.pulsesUs[0], 9000);
    assert.equal(sig.pulsesUs[1], 4500);
    // 2 header + 64*2 bits + 1 stop = 131 pulses
    assert.equal(sig.pulsesUs.length, 131);
  });

  it('transmits Carrier AC IR command via AcSyncHandler when ac_power toggles', async () => {
    process.env.NODE_ENV = 'test';
    const registered = new Map<string, any>();
    const mockRegistry: any = {
      getSensor: (id: string) => registered.get(id),
      getAllSensors: () => Array.from(registered.values()),
      registerSensor: async (cfg: any) => {
        const relay = {
          id: cfg.id,
          type: 'relay',
          bcmGpio: cfg.bcmGpio,
          config: cfg,
          power: Boolean(cfg.options?.initialPower),
          setPower(p: boolean) { this.power = p; },
        };
        registered.set(cfg.id, relay);
        return relay;
      },
    };

    const mockSupabase: any = {
      from: (table: string) => {
        if (table === 'home_states') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      value: {
                        'room-master': { ir_controller: 'main', ir_tx_gpio: 23 },
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      },
    };

    const handler = new AcSyncHandler({
      supabase: mockSupabase,
      registry: mockRegistry,
      getLinkedHomeId: async () => 'home-1',
    });

    await handler.syncRoomsAc([
      { id: 'room-master', name: 'Master Bedroom', ac_power: false, temperature: 24 },
    ]);

    const beforeCount = CarrierIrTransmitter.getInstance().getStats().txCount;

    // Toggle AC ON via Realtime room update (using ac_temp, ignoring ambient temperature)
    handler.handleRoomRecordUpdate({
      id: 'room-master',
      name: 'Master Bedroom',
      ac_power: true,
      ac_temp: 23,
      ac_mode: 'cool',
      ac_fan: 'auto',
      temperature: 29,
    });

    const statsAfterOn = CarrierIrTransmitter.getInstance().getStats();
    assert.equal(statsAfterOn.txCount, beforeCount + 1);
    assert.equal(statsAfterOn.lastResult?.txBcmGpio, 23);
    assert.equal(statsAfterOn.lastResult?.signal.options.power, true);
    assert.equal(statsAfterOn.lastResult?.signal.options.temperature, 23);

    // Rapid duplicate broadcast/DB echo with identical state must not fire a second IR blast
    handler.handleRoomRecordUpdate({
      id: 'room-master',
      name: 'Master Bedroom',
      ac_power: true,
      ac_temp: 23,
      ac_mode: 'cool',
      ac_fan: 'auto',
      forceEmit: true,
    });
    assert.equal(CarrierIrTransmitter.getInstance().getStats().txCount, beforeCount + 1);

    // Toggle AC OFF
    handler.handleRoomRecordUpdate({
      id: 'room-master',
      name: 'Master Bedroom',
      ac_power: false,
    });

    const statsAfterOff = CarrierIrTransmitter.getInstance().getStats();
    assert.equal(statsAfterOff.txCount, beforeCount + 2);
    assert.equal(statsAfterOff.lastResult?.signal.options.power, false);
    assert.equal(statsAfterOff.lastResult?.signal.hexCode, '0xB27BE0');

    // Unified master command sends a single combined command per room
    const masterSent = handler.handleMasterAcCommand({
      power: true,
      temperature: 21,
      mode: 'dry',
      fan: 'high',
    });
    assert.equal(masterSent, 1);
    const statsAfterMaster = CarrierIrTransmitter.getInstance().getStats();
    assert.equal(statsAfterMaster.txCount, beforeCount + 3);
    assert.equal(statsAfterMaster.lastResult?.signal.options.power, true);
    assert.equal(statsAfterMaster.lastResult?.signal.options.temperature, 21);
    assert.equal(statsAfterMaster.lastResult?.signal.options.mode, 'dry');
    assert.equal(statsAfterMaster.lastResult?.signal.options.fan, 'high');
  });

  it('decodes TX -> RX round-trip Carrier pulses (with ±15% jitter) and syncs ac_power back to Supabase', async () => {
    const { decodeCarrierAcPulses } = await import('../carrierAcEncoder.js');

    // 1. Round-trip ON (22°C, cool, high) with simulated real-world ±15% IR receiver jitter
    const encodedOn = encodeCarrierAcSignal({ power: true, temperature: 22, mode: 'cool', fan: 'high' });
    const jitteredOn = encodedOn.pulsesUs.map((us, i) => Math.round(us * (i % 2 === 0 ? 1.12 : 0.88)));
    const decodedOn = decodeCarrierAcPulses(jitteredOn);
    assert.ok(decodedOn);
    assert.equal(decodedOn.power, true);
    assert.equal(decodedOn.temperature, 22);
    assert.equal(decodedOn.mode, 'cool');
    assert.equal(decodedOn.fan, 'high');
    assert.equal(decodedOn.hexCode, encodedOn.hexCode);

    // 2. Round-trip OFF (0xB27BE0)
    const encodedOff = encodeCarrierAcSignal({ power: false });
    const decodedOff = decodeCarrierAcPulses(encodedOff.pulsesUs);
    assert.ok(decodedOff);
    assert.equal(decodedOff.power, false);
    assert.equal(decodedOff.hexCode, '0xB27BE0');

    // 3. Round-trip Carrier AC64
    const encoded64 = encodeCarrierAcSignal({ power: true, temperature: 25, mode: 'heat', fan: 'low', protocol: 'carrier_ac64' });
    const decoded64 = decodeCarrierAcPulses(encoded64.pulsesUs);
    assert.ok(decoded64);
    assert.equal(decoded64.protocol, 'carrier_ac64');
    assert.equal(decoded64.power, true);
    assert.equal(decoded64.temperature, 25);
    assert.equal(decoded64.mode, 'heat');
    assert.equal(decoded64.fan, 'low');

    // 4. Reject random noise / corrupted pulses
    assert.equal(decodeCarrierAcPulses([100, 200, 300]), null);

    // 5. Full AcSyncHandler RX -> Supabase rooms.ac_power/ac_temp/ac_mode/ac_fan syncback (without TX echo)
    const roomUpdates: Array<{ id: string; ac_power: boolean; ac_temp?: number; ac_mode?: string; ac_fan?: string }> = [];
    const mockSupabase: any = {
      from: (table: string) => {
        if (table === 'home_states') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      value: {
                        'room-living': { ir_controller: 'main', ir_rx_gpio: 22, ir_tx_gpio: 23 },
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === 'rooms') {
          return {
            update: (payload: any) => ({
              eq: async (_col: string, id: string) => {
                roomUpdates.push({
                  id,
                  ac_power: payload.ac_power,
                  ac_temp: payload.ac_temp,
                  ac_mode: payload.ac_mode,
                  ac_fan: payload.ac_fan,
                });
                return { error: null };
              },
            }),
          };
        }
        return {};
      },
    };

    const handler = new AcSyncHandler({
      supabase: mockSupabase,
      registry: { getSensor: () => undefined, getAllSensors: () => [], registerSensor: async () => ({}) } as any,
      getLinkedHomeId: async () => 'home-1',
    });

    await handler.syncRoomsAc([{ id: 'room-living', name: 'Living Room', ac_power: false }]);

    const txCountBeforeRx = CarrierIrTransmitter.getInstance().getStats().txCount;
    // Simulate receiving the Carrier ON pulse train on GPIO 22
    const rxEvent = handler.ingestIrPulsesForRoom('room-living', encodedOn.pulsesUs);
    assert.ok(rxEvent);
    assert.equal(rxEvent.power, true);
    assert.equal(rxEvent.temperature, 22);

    // Wait a tick for async Supabase update in listener
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(roomUpdates.length, 1);
    assert.equal(roomUpdates[0].id, 'room-living');
    assert.equal(roomUpdates[0].ac_power, true);
    assert.equal(roomUpdates[0].ac_temp, 22);
    assert.equal(roomUpdates[0].ac_mode, 'cool');
    assert.equal(roomUpdates[0].ac_fan, 'high');

    // Resulting Supabase Realtime rooms update must NOT re-blast IR TX
    handler.handleRoomRecordUpdate({
      id: 'room-living',
      name: 'Living Room',
      ac_power: true,
      ac_temp: 22,
      ac_mode: 'cool',
      ac_fan: 'high',
    });
    assert.equal(CarrierIrTransmitter.getInstance().getStats().txCount, txCountBeforeRx);
  });

  it('encodes with the real IRLingo v3.14.0 CLI and decodes all official hvac_carrier_mca.json test captures', async () => {
    const {
      encodeCarrierWithIrlingo,
      decodeCarrierWithIrlingoProfile,
      loadIrlingoProfile,
      irlingoSymbolsToPulses,
    } = await import('../irlingoCodec.js');

    const canRunArm64Binary = process.platform === 'linux' && process.arch === 'arm64';

    if (canRunArm64Binary) {
      // 1. Encode ON (23°C, cool, auto) via real IRLingo binary
      const irlingoOn = encodeCarrierWithIrlingo({ power: true, temperature: 23, mode: 'cool', fan: 'auto' });
      assert.ok(irlingoOn, 'Expected IRLingo binary to encode Carrier ON command');
      assert.equal(irlingoOn.engine, 'irlingo');
      assert.equal(irlingoOn.hexCode, '0xB2BF50');
      assert.equal(irlingoOn.pulsesUs.length, 199);

      // Decode IRLingo's own output pulses (with ±12% jitter) using IRLingo JSON profile
      const jittered = irlingoOn.pulsesUs.map((us, i) => Math.round(us * (i % 2 === 0 ? 1.12 : 0.88)));
      const decodedOn = decodeCarrierWithIrlingoProfile(jittered);
      assert.ok(decodedOn);
      assert.equal(decodedOn.power, true);
      assert.equal(decodedOn.temperature, 23);
      assert.equal(decodedOn.mode, 'cool');
      assert.equal(decodedOn.hexCode, '0xB2BF50');

      // 2. Encode OFF via real IRLingo binary
      const irlingoOff = encodeCarrierWithIrlingo({ power: false });
      assert.ok(irlingoOff);
      assert.equal(irlingoOff.hexCode, '0xB27BE0');
      const decodedOff = decodeCarrierWithIrlingoProfile(irlingoOff.pulsesUs);
      assert.ok(decodedOff);
      assert.equal(decodedOff.power, false);
    } else {
      // Built-in fallback verification on non-ARM64/non-Linux development hosts
      const builtinOn = encodeCarrierAcSignal({ power: true, temperature: 23, mode: 'cool', fan: 'auto' });
      assert.equal(builtinOn.hexCode, '0xB2BF50');
      const builtinOff = encodeCarrierAcSignal({ power: false });
      assert.equal(builtinOff.hexCode, '0xB27BE0');
    }

    // 3. Validate decoder against every official real-world capture in hvac_carrier_mca.json
    const profile = loadIrlingoProfile('hvac_carrier_mca');
    assert.ok(profile?.tests && profile.tests.length > 0);
    for (const tc of profile.tests) {
      const pulses = irlingoSymbolsToPulses(tc.outcome, profile);
      const decoded = decodeCarrierWithIrlingoProfile(pulses);
      assert.ok(decoded, `Failed to decode IRLingo capture: ${tc.description}`);
      assert.equal(decoded.power, tc.features.power === 'ON', `Power mismatch on ${tc.description}`);
      if (tc.features.power === 'ON') {
        assert.equal(decoded.mode, tc.features.mode.toLowerCase(), `Mode mismatch on ${tc.description}`);
        if (tc.features.mode !== 'FAN') {
          assert.equal(decoded.temperature, Number(tc.features.temperature), `Temp mismatch on ${tc.description}`);
        }
      }
    }
  });

  it('transmits updated Carrier IR commands when acTemp, acMode, or fanSpeed change on Climate page', async () => {
    const mockSupabase: any = {
      from: (table: string) => {
        if (table === 'home_states') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      value: {
                        'room-on': { ir_controller: 'main', ir_tx_gpio: 23 },
                        'room-off': { ir_controller: 'main', ir_tx_gpio: 24 },
                      },
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {};
      },
    };

    const handler = new AcSyncHandler({
      supabase: mockSupabase,
      registry: { getSensor: () => undefined, getAllSensors: () => [], registerSensor: async () => ({}) } as any,
      getLinkedHomeId: async () => 'home-1',
    });

    await handler.syncRoomsAc([
      { id: 'room-on', name: 'Living Room', ac_power: true },
      { id: 'room-off', name: 'Guest Room', ac_power: false },
    ]);

    // Changing thermostat to 20°C should only transmit to room-on (GPIO 23), not room-off (GPIO 24)
    const sentTemp = handler.handleClimateStateUpdate('acTemp', 20);
    assert.equal(sentTemp, 1);
    const lastAfterTemp = CarrierIrTransmitter.getInstance().getStats().lastResult;
    assert.equal(lastAfterTemp?.txBcmGpio, 23);
    assert.equal(lastAfterTemp?.encoder, process.platform === 'linux' && process.arch === 'arm64' ? 'irlingo' : 'builtin');
    assert.equal(lastAfterTemp?.signal.options.temperature, 20);

    // Changing mode to 'dry' and fanSpeed to 'medium' should re-transmit with updated Carrier code
    const sentMode = handler.handleClimateStateUpdate('acMode', 'dry');
    assert.equal(sentMode, 1);
    assert.equal(CarrierIrTransmitter.getInstance().getStats().lastResult?.signal.options.mode, 'dry');

    const sentFan = handler.handleClimateStateUpdate('fanSpeed', 'medium');
    assert.equal(sentFan, 1);
    assert.equal(CarrierIrTransmitter.getInstance().getStats().lastResult?.signal.options.fan, 'med');

    // Verify local dashboard AC test switch (toggleRoomAcWithSync OFF) transmits Carrier OFF (0xB27BE0)
    const toggleOff = await handler.toggleRoomAcWithSync('room-on', false);
    assert.equal(toggleOff.success, true);
    assert.equal(toggleOff.power, false);
    assert.equal(CarrierIrTransmitter.getInstance().getStats().lastResult?.signal.hexCode, '0xB27BE0');

    // Verify master AC test switch (setAllRoomsAcPower OFF) updates all rooms
    const masterOff = await handler.setAllRoomsAcPower(false);
    assert.equal(masterOff.success, true);
    assert.equal(masterOff.power, false);
    assert.ok(masterOff.updatedRooms.includes('room-on'));
  });
});
