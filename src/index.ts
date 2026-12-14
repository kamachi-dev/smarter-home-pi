// Silence all noisy server console output except [IR-TX] transmit logs so the terminal stays clean
if (process.env.NODE_ENV !== 'test') {
  const originalLog = console.log.bind(console);
  const noop = () => {};
  console.log = (...args: any[]) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[IR-TX]')) {
      originalLog(...args);
    }
  };
  console.info = noop;
  console.warn = noop;
  console.debug = noop;
}

import fastify from 'fastify';
import cors from '@fastify/cors';
import websocket from '@fastify/websocket';
import { config } from './config/env.js';
import { apiRoutes } from './server/routes/api.js';
import { roomRoutes } from './server/routes/rooms.js';
import { wsRoutes } from './server/routes/ws.js';
import { dashboardHtml } from './server/dashboard.js';
import { SensorRegistry } from './sensors/registry.js';
import { SmarterHomeSync } from './sync/smarterHomeSync.js';
import { MqttBridgeService } from './sync/mqttBridge.js';
import { GpioManager } from './hardware/gpio.js';

async function bootstrap() {
  const app = fastify({
    logger: false
  });

  // Enable CORS
  await app.register(cors, {
    origin: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS']
  });

  // Enable WebSocket
  await app.register(websocket);

  // Register routes
  await app.register(apiRoutes);
  await app.register(roomRoutes);
  await app.register(wsRoutes);

  // Serve minimal dashboard
  app.get('/', async (request, reply) => {
    reply.type('text/html').send(dashboardHtml);
  });

  // Initialize hardware & subsystems
  const gpio = GpioManager.getInstance();
  const registry = SensorRegistry.getInstance();
  const syncGateway = SmarterHomeSync.getInstance();
  MqttBridgeService.getInstance(registry, () => syncGateway.getLinkedHomeId());

  try {
    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    process.stderr.write(`Fatal server listen error: ${(err as Error).message}\n`);
    process.exit(1);
  }

  // Graceful shutdown
  const shutdown = async () => {
    for (const sensor of registry.getAllSensors()) {
      await sensor.cleanup();
    }
    gpio.cleanupAll();
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch(err => {
  process.stderr.write(`Fatal initialization error: ${(err as Error).message}\n`);
  process.exit(1);
});
