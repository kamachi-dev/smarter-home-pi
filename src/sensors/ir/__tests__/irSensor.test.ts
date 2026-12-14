import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { IrSensor, IrSensorEvent } from '../index.js';
import { SensorSyncHandler } from '../../../sync/sensorSyncHandler.js';
import { RPI_40_PIN_HEADER } from '../../../hardware/pinout.js';

describe('IrSensor (Raspberry Pi Dual-Pin RX/TX IR Sensor Driver)', () => {
  it('detects active-low IR triggers on RX pin and drives TX pin', async () => {
    const sensor = new IrSensor({
      id: 'test-ir-fc51',
      name: 'Living Room IR Sensor',
      type: 'ir',
      pinNumber: 15,
      bcmGpio: 22,
      pollIntervalMs: 0,
      enabled: true,
      options: {
        model: 'FC-51',
        activeLow: true,
        txBcmGpio: 23,
        txEnabled: true,
        debounceMs: 0,
        roomId: 'room-1',
        roomName: 'Living Room'
      }
    });

    const triggeredEvents: IrSensorEvent[] = [];
    const clearedEvents: IrSensorEvent[] = [];
    sensor.on('ir_triggered', (e) => triggeredEvents.push(e));
    sensor.on('ir_cleared', (e) => clearedEvents.push(e));

    await sensor.init();
    assert.equal(sensor.getTxBcmGpio(), 23);
    assert.equal(sensor.isTransmitterEnabled(), true);

    // Initially clear
    sensor.setSimulatedDetected(false);
    const initialReading = await sensor.read();
    assert.equal(initialReading.detected, false);
    assert.equal(initialReading.rawValue, 1);
    assert.equal(initialReading.txBcmGpio, 23);
    assert.equal(initialReading.txActive, true);

    // Trigger obstacle/beam-break
    sensor.setSimulatedDetected(true);
    const triggeredReading = await sensor.read();
    assert.equal(triggeredReading.detected, true);
    assert.equal(triggeredReading.rawValue, 0);
    assert.equal(triggeredReading.triggerCount, 1);
    assert.equal(triggeredEvents.length, 1);
    assert.equal(triggeredEvents[0].txBcmGpio, 23);

    // Toggle transmitter OFF
    sensor.setTransmitterEnabled(false);
    assert.equal(sensor.isTransmitterEnabled(), false);

    // Clear obstacle
    sensor.setSimulatedDetected(false);
    const clearedReading = await sensor.read();
    assert.equal(clearedReading.detected, false);
    assert.equal(clearedReading.txActive, false);
    assert.equal(clearedEvents.length, 1);

    await sensor.cleanup();
  });

  it('syncs both ir_rx_gpio and ir_tx_gpio from Supabase room_controllers via SensorSyncHandler', async () => {
    const registeredSensors = new Map<string, any>();
    const mockRegistry: any = {
      getSensor: (id: string) => registeredSensors.get(id),
      getAllSensors: () => Array.from(registeredSensors.values()),
      saveConfig: () => {},
      unregisterSensor: async (id: string) => registeredSensors.delete(id),
      registerSensor: async (cfg: any) => {
        const sensor = new IrSensor({ ...cfg, pollIntervalMs: 0 });
        registeredSensors.set(cfg.id, sensor);
        return sensor;
      },
      getPinsWithAssignments: () => RPI_40_PIN_HEADER
    };

    const mockSupabase: any = {
      from: (table: string) => {
        if (table === 'rooms') {
          return {
            select: () => ({
              eq: async () => ({
                data: [{ id: 'room-ir-1', name: 'Kitchen', light_gpio: null, temp_gpio: null, ac_gpio: null }],
                error: null
              })
            })
          };
        }
        if (table === 'home_states') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: {
                      value: {
                        'room-ir-1': { ir_rx_gpio: 22, ir_tx_gpio: 23, ir_controller: 'main' }
                      }
                    },
                    error: null
                  })
                })
              })
            })
          };
        }
        return {};
      }
    };

    const handler = new SensorSyncHandler({
      supabase: mockSupabase,
      registry: mockRegistry,
      getLinkedHomeId: async () => 'home-1'
    });

    const result = await handler.syncSensorsFromSupabase();
    const rxMapping = result.supabaseSensors.find((s) => s.property === 'ir_rx_gpio');
    const txMapping = result.supabaseSensors.find((s) => s.property === 'ir_tx_gpio');
    assert.ok(rxMapping);
    assert.ok(txMapping);
    assert.equal(rxMapping.bcmGpio, 22);
    assert.equal(txMapping.bcmGpio, 23);
    const registered = registeredSensors.get('sensor-ir-22') as IrSensor;
    assert.ok(registered);
    assert.equal(registered.getTxBcmGpio(), 23);
  });
});
