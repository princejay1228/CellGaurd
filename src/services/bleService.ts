import { SensorReading, ESP32Status } from '../types';
import { decodeCellGuardPacket } from './cellguardPacket';

/**
 * Web Bluetooth API Service for ESP32 DevKit V1
 * Connects directly to hardware running `esp32_cellguard.ino`
 */

// Custom GATT Service & Characteristics UUIDs
export const BLE_UUIDS = {
  SERVICE: '4fafc201-1fb5-459e-8fcc-c5c9c331914b',
  TELEMETRY: 'beb5483e-36e1-4688-b7f5-ea07361b26a8',
  WIFI_PROV: 'cba1d466-344c-4be3-ab3f-189f80dd7518',
  DEVICE_INFO: 'd8e3b4a2-71c9-4b68-9689-0ef5b9e07831',
};

class BLEService {
  private device: BluetoothDevice | null = null;
  private server: BluetoothRemoteGATTServer | null = null;
  private telemetryChar: BluetoothRemoteGATTCharacteristic | null = null;
  private wifiProvChar: BluetoothRemoteGATTCharacteristic | null = null;
  private readTimer: ReturnType<typeof setInterval> | null = null;
  private lastPacketTs: number | null = null;
  private onReadingCallback: ((reading: SensorReading) => void) | null = null;
  private statusListeners = new Set<(status: ESP32Status) => void>();
  
  private status: ESP32Status = {
    connected: false,
    mode: 'ble',
    isSimulating: false,
  };

  public isBluetoothSupported(): boolean {
    return typeof navigator !== 'undefined' && 'bluetooth' in navigator;
  }

  public getStatus(): ESP32Status {
    return { ...this.status };
  }

  public onReading(callback: (reading: SensorReading) => void) {
    this.onReadingCallback = callback;
  }

  public onStatusChange(callback: (status: ESP32Status) => void) {
    this.statusListeners.add(callback);
    return () => { this.statusListeners.delete(callback); };
  }

  private notifyStatus() {
    for (const cb of this.statusListeners) cb({ ...this.status });
  }

  public async connect(): Promise<boolean> {
    if (!this.isBluetoothSupported()) {
      throw new Error('Web Bluetooth API is not supported in this browser. Please use Google Chrome, Microsoft Edge, or Opera on Windows/Mac/Android.');
    }

    try {
      console.log('[BLE] Requesting Bluetooth Device...');
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ namePrefix: 'CellGuard' }],
        optionalServices: [BLE_UUIDS.SERVICE]
      });

      const selectedDevice = this.device;
      this.device.addEventListener('gattserverdisconnected', () => {
        if (this.device !== selectedDevice) return;
        console.warn('[BLE] ESP32 Disconnected!');
        this.stopPolling();
        this.status.connected = false;
        this.status.isSimulating = false;
        this.status.lastReadingTime = undefined;
        this.notifyStatus();
      });

      console.log('[BLE] Connecting to GATT Server...');
      this.server = await this.device.gatt?.connect() || null;
      if (!this.server) throw new Error('Failed to connect to GATT Server');

      console.log('[BLE] Getting Primary Service...');
      const service = await this.server.getPrimaryService(BLE_UUIDS.SERVICE);

      console.log('[BLE] Getting Telemetry Characteristic...');
      this.telemetryChar = await service.getCharacteristic(BLE_UUIDS.TELEMETRY);

      // Start Notifications
      await this.telemetryChar.startNotifications();
      this.telemetryChar.addEventListener('characteristicvaluechanged', (event: any) => {
        this.handleTelemetryData(event.target.value);
      });

      // Get Wi-Fi Provisioning Characteristic
      try {
        this.wifiProvChar = await service.getCharacteristic(BLE_UUIDS.WIFI_PROV);
      } catch (e) {
        console.log('[BLE] Wi-Fi Prov characteristic not available');
      }

      this.status.connected = true;
      this.status.isSimulating = false;
      this.status.deviceName = this.device.name || 'CellGuard-ESP32';
      this.status.deviceAddress = this.device.id;
      this.status.lastReadingTime = undefined;
      this.startPolling();
      this.notifyStatus();

      return true;
    } catch (err: any) {
      console.error('[BLE Error]', err);
      this.stopPolling();
      if (this.device?.gatt?.connected) this.device.gatt.disconnect();
      this.status.connected = false;
      this.status.lastReadingTime = undefined;
      this.status.isSimulating = false;
      this.notifyStatus();
      throw err;
    }
  }

  public async disconnect(): Promise<void> {
    if (this.device && this.device.gatt?.connected) {
      await this.device.gatt.disconnect();
    }
    this.stopPolling();
    this.status.connected = false;
    this.status.isSimulating = false;
    this.status.lastReadingTime = undefined;
    this.device = null;
    this.server = null;
    this.telemetryChar = null;
    this.wifiProvChar = null;
    this.notifyStatus();
  }

  private stopPolling() {
    if (this.readTimer !== null) clearInterval(this.readTimer);
    this.readTimer = null;
    this.lastPacketTs = null;
  }

  private startPolling() {
    this.stopPolling();
    let pending = false;
    this.readTimer = setInterval(async () => {
      if (pending || !this.status.connected || !this.telemetryChar ||
          Date.now() - (this.status.lastReadingTime ?? 0) < 2200) return;
      pending = true;
      const characteristic = this.telemetryChar;
      try {
        const value = await characteristic.readValue();
        if (characteristic === this.telemetryChar) this.handleTelemetryData(value);
      } catch { /* A later BLE notification or read can recover. */ }
      finally { pending = false; }
    }, 1500);
  }

  private handleTelemetryData(value: DataView) {
    if (!this.status.connected || !this.device?.gatt?.connected) return;
    const data = decodeCellGuardPacket(value);
    if (!data || data.sequence === this.lastPacketTs) return;
    this.lastPacketTs = data.sequence;
    const clampedV = Math.max(3.0, Math.min(4.2, data.voltage));
    const soc = Math.max(0, Math.min(100, ((clampedV - 3.0) / 1.2) * 100));
    const reading: SensorReading = {
      timestamp: Date.now(),
      voltage: data.voltage,
      current: data.current,
      temperature: data.temperature,
      power: data.power,
      soc: +soc.toFixed(1),
      soh: Number.NaN, // These sensors do not measure capacity health.
      isSimulated: data.isSimulated,
      source: 'ble'
    };
    this.status.lastReadingTime = Date.now();
    this.status.isSimulating = reading.isSimulated;
    this.onReadingCallback?.(reading);
    this.notifyStatus();
  }

  /**
   * Provision Wi-Fi Credentials to ESP32 over BLE
   */
  public async provisionWifi(ssid: string, pass: string): Promise<{ success: boolean; message: string }> {
    if (!this.status.connected || !this.wifiProvChar) {
      return {
        success: false,
        message: 'ESP32 is not connected via BLE. Please connect via Bluetooth first to provision Wi-Fi credentials.'
      };
    }

    try {
      const payload = JSON.stringify({ ssid, pass });
      const encoder = new TextEncoder();
      await this.wifiProvChar.writeValue(encoder.encode(payload));
      this.status.wifiSSID = ssid;
      this.notifyStatus();
      return {
        success: true,
        message: `Wi-Fi credentials successfully transmitted to ESP32 for network "${ssid}".`
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Failed to send credentials over BLE characteristic.'
      };
    }
  }
}

export const bleService = new BLEService();
