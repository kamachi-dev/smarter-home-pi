import { SupabaseClient } from '@supabase/supabase-js';
import { SensorRegistry } from '../sensors/registry.js';

export async function syncAndMapRooms(
  rooms: any[],
  registry: SensorRegistry,
  supabase: SupabaseClient | null,
  homeId: string | null
): Promise<any[]> {
  let ctrlMap: Record<string, any> = {};
  if (supabase) {
    try {
      let q = supabase.from('home_states').select('value').eq('key', 'room_controllers');
      if (homeId) q = q.eq('home_id', homeId);
      const { data: ctrlData } = await q.maybeSingle();
      if (ctrlData?.value && typeof ctrlData.value === 'object') ctrlMap = ctrlData.value;
    } catch {}
  }

  const mappedRooms = rooms.map(room => {
    const roomCtrl = ctrlMap[room.id] || {};
    const isRpi = room.camera_ip === 'rpi-camera' || room.camera_type === 'rpi' || Boolean(room.camera_stream_url && room.camera_stream_url.startsWith('rpicam'));
    const isTapo = !isRpi && (room.camera_enabled || Boolean(room.camera_ip));
    const irRxGpio = room.ir_rx_gpio ?? roomCtrl.ir_rx_gpio ?? room.ir_gpio ?? roomCtrl.ir_gpio ?? null;
    const irTxGpio = room.ir_tx_gpio ?? roomCtrl.ir_tx_gpio ?? null;
    return {
      ...room,
      light_controller: room.light_controller || roomCtrl.light_controller || 'main',
      temp_controller: room.temp_controller || roomCtrl.temp_controller || 'main',
      camera_controller: room.camera_controller || roomCtrl.camera_controller || 'main',
      ir_controller: room.ir_controller || roomCtrl.ir_controller || 'main',
      ir_rx_gpio: irRxGpio,
      ir_tx_gpio: irTxGpio,
      ir_gpio: irRxGpio,
      camera_type: isRpi ? 'rpi' : (isTapo ? 'tapo' : 'none')
    };
  });

  for (const room of mappedRooms) {
    const camSensorId = `sensor-cam-${room.id}`;
    const isRpi = room.camera_type === 'rpi';
    if (room.camera_enabled && (isRpi || room.camera_ip)) {
      let realStreamUrl: string;
      let cameraType: 'rpi' | 'tapo';
      if (isRpi) {
        realStreamUrl = 'rpicam://0';
        cameraType = 'rpi';
      } else {
        const hasAuth = Boolean(room.camera_username && room.camera_password);
        const authPrefix = hasAuth
          ? `${encodeURIComponent(room.camera_username)}:${encodeURIComponent(room.camera_password)}@`
          : (room.camera_username ? `${encodeURIComponent(room.camera_username)}@` : '');
        realStreamUrl = room.camera_stream_url || `rtsp://${authPrefix}${room.camera_ip}:554/stream1`;
        cameraType = 'tapo';
      }

      const existing = registry.getSensor(camSensorId);
      const needsUpdate = !existing ||
        existing.config.options?.streamUrl !== realStreamUrl ||
        existing.config.options?.cameraType !== cameraType;

      if (needsUpdate) {
        console.log(`[SmarterHomeSync] 📹 Initializing ${cameraType.toUpperCase()} camera for "${room.name}" -> [${realStreamUrl}]`);
        await registry.registerSensor({
          id: camSensorId,
          name: `${room.name} Camera`,
          type: 'camera',
          pollIntervalMs: 2000,
          enabled: true,
          options: {
            roomId: room.id,
            cameraType,
            ip: room.camera_ip,
            user: room.camera_username,
            password: room.camera_password,
            streamUrl: realStreamUrl
          }
        }, false);
      }
    } else if (registry.getSensor(camSensorId)) {
      await registry.unregisterSensor(camSensorId, false);
    }
  }

  if (registry.getSensor('sensor-cam-1')) {
    await registry.unregisterSensor('sensor-cam-1', false);
  }

  return mappedRooms;
}
