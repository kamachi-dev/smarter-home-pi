import { BaseSensor } from '../base.js';
import { IrReading, SensorConfig } from '../../types/index.js';
import { GpioManager } from '../../hardware/gpio.js';

export interface IrSensorEvent {
  sensorId: string;
  sensorName: string;
  detected: boolean;
  rawValue: 0 | 1;
  bcmGpio?: number;
  txBcmGpio?: number;
  txActive?: boolean;
  roomId?: string;
  roomName?: string;
  model: 'FC-51' | 'HC-SR501' | 'TCRT5000' | 'generic';
  triggerCount: number;
  timestamp: string;
}

/**
 * Raspberry Pi Digital IR Sensor Driver (Dual-Pin Receiver + Transmitter)
 * - Receiver pin (bcmGpio): GPIO input reading active-low (FC-51 / TCRT5000 / IR break-beam RX)
 *   or active-high (HC-SR501 PIR) detection signal.
 * - Transmitter pin (options.txBcmGpio): optional GPIO output driving the IR emitter LED.
 */
export class IrSensor extends BaseSensor {
  private gpioManager: GpioManager;
  private activeLow: boolean;
  private model: 'FC-51' | 'HC-SR501' | 'TCRT5000' | 'generic';
  private debounceMs: number;
  private txBcmGpio?: number;
  private txActive: boolean = false;
  private lastDetected: boolean = false;
  private lastTransitionAt: number = 0;
  private lastTriggeredAt: string | null = null;
  private triggerCount: number = 0;
  private simulatedDetected: boolean | null = null;

  constructor(config: SensorConfig) {
    super(config);
    this.gpioManager = GpioManager.getInstance();
    this.model = (config.options?.model as 'FC-51' | 'HC-SR501' | 'TCRT5000' | 'generic') || 'FC-51';
    const defaultActiveLow = this.model === 'HC-SR501' ? false : true;
    this.activeLow = config.options?.activeLow !== undefined ? Boolean(config.options.activeLow) : defaultActiveLow;
    this.debounceMs = typeof config.options?.debounceMs === 'number' ? config.options.debounceMs : 500;
    const rawTx = config.options?.txBcmGpio;
    if (rawTx !== undefined && rawTx !== null && rawTx !== '' && !isNaN(Number(rawTx))) {
      this.txBcmGpio = Number(rawTx);
    }
  }

  public async init(): Promise<void> {
    if (this.config.bcmGpio !== undefined) {
      this.gpioManager.exportPin(this.config.bcmGpio, 'in');
    }
    if (this.txBcmGpio !== undefined) {
      this.gpioManager.exportPin(this.txBcmGpio, 'out');
      const initialTx = this.config.options?.txEnabled !== undefined ? Boolean(this.config.options.txEnabled) : true;
      this.setTransmitterEnabled(initialTx);
    }
    console.log(
      `[IrSensor] Initialized "${this.name}" RX=GPIO ${this.config.bcmGpio ?? '?'}` +
      `${this.txBcmGpio !== undefined ? `, TX=GPIO ${this.txBcmGpio}` : ''} ` +
      `[model=${this.model}, activeLow=${this.activeLow}]`
    );
  }

  public getTxBcmGpio(): number | undefined {
    return this.txBcmGpio;
  }

  public isTransmitterEnabled(): boolean {
    return this.txActive;
  }

  public setTransmitterEnabled(enabled: boolean): boolean {
    this.txActive = enabled;
    if (this.txBcmGpio !== undefined) {
      this.gpioManager.writePin(this.txBcmGpio, enabled ? 1 : 0);
    }
    return this.txActive;
  }

  public getDetected(): boolean {
    return this.lastDetected;
  }

  public getTriggerCount(): number {
    return this.triggerCount;
  }

  public getLastTriggeredAt(): string | null {
    return this.lastTriggeredAt;
  }

  /**
   * Override detection state in simulation/testing environments.
   * Pass null to return to reading directly from GpioManager.
   */
  public setSimulatedDetected(detected: boolean | null): void {
    this.simulatedDetected = detected;
    if (detected !== null && this.config.bcmGpio !== undefined && !this.gpioManager.isHardwareMode()) {
      const raw: 0 | 1 = this.activeLow ? (detected ? 0 : 1) : (detected ? 1 : 0);
      this.gpioManager.writePin(this.config.bcmGpio, raw);
    }
  }

  public async read(): Promise<IrReading> {
    const now = Date.now();
    const isoNow = new Date(now).toISOString();
    let rawValue: 0 | 1 = this.activeLow ? 1 : 0;

    if (this.simulatedDetected !== null) {
      rawValue = this.activeLow ? (this.simulatedDetected ? 0 : 1) : (this.simulatedDetected ? 1 : 0);
    } else if (this.config.bcmGpio !== undefined) {
      const pinVal = this.gpioManager.readPin(this.config.bcmGpio);
      if (this.gpioManager.isHardwareMode()) {
        rawValue = pinVal ? 1 : 0;
      } else {
        rawValue = pinVal ? 1 : (this.activeLow ? 1 : 0);
      }
    }

    const detected = this.activeLow ? rawValue === 0 : rawValue === 1;

    if (detected !== this.lastDetected && (now - this.lastTransitionAt >= this.debounceMs || this.lastTransitionAt === 0)) {
      this.lastDetected = detected;
      this.lastTransitionAt = now;

      if (detected) {
        this.triggerCount += 1;
        this.lastTriggeredAt = isoNow;
      }

      const eventPayload: IrSensorEvent = {
        sensorId: this.id,
        sensorName: this.name,
        detected,
        rawValue,
        bcmGpio: this.config.bcmGpio,
        txBcmGpio: this.txBcmGpio,
        txActive: this.txActive,
        roomId: this.config.options?.roomId,
        roomName: this.config.options?.roomName,
        model: this.model,
        triggerCount: this.triggerCount,
        timestamp: isoNow
      };

      this.emit(detected ? 'ir_triggered' : 'ir_cleared', eventPayload);
    }

    const reading: IrReading = {
      sensorId: this.id,
      sensorType: 'ir',
      timestamp: isoNow,
      status: 'ok',
      detected: this.lastDetected,
      rawValue,
      activeLow: this.activeLow,
      model: this.model,
      bcmGpio: this.config.bcmGpio,
      txBcmGpio: this.txBcmGpio,
      txActive: this.txActive,
      roomId: this.config.options?.roomId,
      roomName: this.config.options?.roomName,
      lastTriggeredAt: this.lastTriggeredAt,
      triggerCount: this.triggerCount
    };

    this.lastReading = reading;
    return reading;
  }

  public async cleanup(): Promise<void> {
    this.stop();
    if (this.txBcmGpio !== undefined) {
      this.setTransmitterEnabled(false);
      this.gpioManager.unexportPin(this.txBcmGpio);
    }
    if (this.config.bcmGpio !== undefined) {
      this.gpioManager.unexportPin(this.config.bcmGpio);
    }
  }
}
