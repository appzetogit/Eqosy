import http from 'http';
import crypto from 'crypto';
import { exec } from 'child_process';

import app from './src/app.js';
import { config } from './src/config/env.js';
import { validateConfig } from './src/config/validateEnv.js';
import { connectDB, disconnectDB } from './src/config/db.js';
import { connectRedis, closeRedis } from './src/config/redis.js';
import { initSocket, initSocketEmitter } from './src/config/socket.js';
import { initializeQueues, closeBullMQConnection } from './src/queues/index.js';
import { expireExpiredOffers } from './src/modules/food/admin/services/admin.service.js';
import { finalizeCompletedMonths } from './src/modules/food/admin/services/commissionLeague.service.js';
import { syncExpiredFssaiNotifications } from './src/modules/food/restaurant/services/fssaiExpiry.service.js';
import { checkAndSendGigReminders } from './src/modules/food/delivery/services/gigReminder.service.js';
import { processNoShows } from './src/modules/food/delivery/services/gig.service.js';

import { logger } from './src/utils/logger.js';
import { initializeFirebaseRealtime } from './src/config/firebase.js';

const SHUTDOWN_TIMEOUT_MS = 10000;
let server = null;
let expireOffersInterval = null;
let fssaiExpiryInterval = null;
let leagueFinalizeInterval = null;
let gigReminderInterval = null;
let scheduledOrdersInterval = null;
let performanceSweepInterval = null;
let cancellationSweepInterval = null;
let fulfilmentSweepInterval = null;
let codVerificationSweepInterval = null;
let selfieCleanupInterval = null;
let abandonedOnlineOrdersInterval = null;
let surgeWeatherInterval = null;

const gracefulShutdown = async (signal) => {
    logger.info(`${signal} received, starting graceful shutdown`);
    if (!server) {
        process.exit(0);
        return;
    }
    server.close(async () => {
        try {
            await disconnectDB();
            await closeRedis();
            await closeBullMQConnection();
            if (expireOffersInterval) clearInterval(expireOffersInterval);
            if (fssaiExpiryInterval) clearInterval(fssaiExpiryInterval);
            if (leagueFinalizeInterval) clearInterval(leagueFinalizeInterval);
            if (gigReminderInterval) clearInterval(gigReminderInterval);
            if (scheduledOrdersInterval) clearInterval(scheduledOrdersInterval);
            if (performanceSweepInterval) clearInterval(performanceSweepInterval);
            if (cancellationSweepInterval) clearInterval(cancellationSweepInterval);
            if (fulfilmentSweepInterval) clearInterval(fulfilmentSweepInterval);
            if (codVerificationSweepInterval) clearInterval(codVerificationSweepInterval);
            if (selfieCleanupInterval) clearInterval(selfieCleanupInterval);
            if (abandonedOnlineOrdersInterval) clearInterval(abandonedOnlineOrdersInterval);
            if (surgeWeatherInterval) clearInterval(surgeWeatherInterval);
            logger.info('Graceful shutdown complete');
            process.exit(0);
        } catch (err) {
            logger.error(`Shutdown error: ${err.message}`);
            process.exit(1);
        }
    });
    setTimeout(() => {
        logger.error('Shutdown timeout, forcing exit');
        process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
};

const startServer = async () => {
    try {
        validateConfig();
        initializeFirebaseRealtime();

        // 1. Connect to Database (MongoDB)
        await connectDB();

        // 2. Create HTTP server from Express app
        const httpServer = http.createServer(app);

        // 3. Initialize Socket.IO with the HTTP server (Redis adapter when Redis enabled)
        if (config.socketStandalone) {
            // Socket.IO runs in its own process (socket.js); emit to it via Redis.
            const redisClient = config.redisEnabled ? await connectRedis() : null;
            if (!redisClient) {
                throw new Error('SOCKET_STANDALONE=true requires REDIS_ENABLED=true and a reachable Redis');
            }
            await initSocketEmitter(redisClient);
        } else {
            await initSocket(httpServer);
            if (config.redisEnabled) {
                await connectRedis();
            }
        }

        // 5a. Watchdog: Recover stuck orders from previous run
        try {
            const { recoverStuckOrders, expireAbandonedOnlineOrders } = await import('./src/modules/food/orders/services/order.service.js');
            await recoverStuckOrders();
            await expireAbandonedOnlineOrders();
            const { syncUnassignedRestaurantZones } = await import('./src/modules/food/restaurant/services/restaurant.service.js');
            await syncUnassignedRestaurantZones();
        } catch (err) {
            logger.error(`Watchdog startup error: ${err.message}`);
        }

        // 5. Conditionally initialize BullMQ queues.
        // BullMQ requires Redis; skip queue bootstrap when Redis is disabled.
        if (config.bullmqEnabled && config.redisEnabled) {
            try {
                initializeQueues();
            } catch (err) {
                logger.error(`BullMQ initialization error (server continues): ${err.message}`);
            }
        } else if (config.bullmqEnabled && !config.redisEnabled) {
            logger.warn('BullMQ is enabled but Redis is disabled. Queue initialization skipped.');
        }

        app.post('/api/deploy', (req, res) => {
            const signature = req.headers['x-hub-signature-256'];
            const secret = 'mysecret123';

            const hash = 'sha256=' + crypto
                .createHmac('sha256', secret)
                .update(JSON.stringify(req.body))
                .digest('hex');

            if (signature !== hash) {
                return res.status(403).send('Unauthorized');
            }

            exec('cd ~ && ./deploy.sh', (err, stdout, stderr) => {
                if (err) {
                    console.error(err);
                    return res.send('Deploy failed');
                }

                console.log(stdout);
                res.send('Deploy success');
            });
        });

        // 6. Start the HTTP server

        server = httpServer.listen(config.port, config.host, () => {
            logger.info(`Server running in ${config.nodeEnv} mode on ${config.host}:${config.port}`);
            console.log(`🌐 [URL] http://localhost:${config.port}`);
        });

        const runExpire = async () => {
            try {
                await expireExpiredOffers();
            } catch (err) {
                logger.error(`Expire offers error: ${err.message}`);
            }
        };
        runExpire();
        expireOffersInterval = setInterval(runExpire, 5 * 60 * 1000);

        const runFssaiExpirySync = async () => {
            try {
                await syncExpiredFssaiNotifications();
            } catch (err) {
                logger.error(`FSSAI expiry sync error: ${err.message}`);
            }
        };
        runFssaiExpirySync();
        fssaiExpiryInterval = setInterval(runFssaiExpirySync, 60 * 60 * 1000);

        // Monthly commission league: the live month resets itself (calendar-month queries); this only freezes
        // finished months so their league label survives later slab edits. Idempotent, safe to run hourly.
        const runLeagueFinalize = async () => {
            try {
                await finalizeCompletedMonths();
            } catch (err) {
                logger.error(`Commission league finalize error: ${err.message}`);
            }
        };
        runLeagueFinalize();
        leagueFinalizeInterval = setInterval(runLeagueFinalize, 60 * 60 * 1000);

        const runGigReminderCheck = async () => {
            try {
                await checkAndSendGigReminders();
                await processNoShows();
            } catch (err) {
                logger.error(`Gig reminder check error: ${err.message}`);
            }
        };
        runGigReminderCheck();
        gigReminderInterval = setInterval(runGigReminderCheck, 60 * 1000);

        let scheduledOrdersRunning = false;
        const runScheduledOrdersCheck = async () => {
            if (scheduledOrdersRunning) return;
            scheduledOrdersRunning = true;
            try {
                const { processScheduledFoodOrders } = await import('./src/modules/food/orders/services/order.service.js');
                await processScheduledFoodOrders();
            } catch (err) {
                logger.error(`Scheduled food orders check error: ${err.message}`);
            } finally {
                scheduledOrdersRunning = false;
            }
        };
        runScheduledOrdersCheck();
        scheduledOrdersInterval = setInterval(runScheduledOrdersCheck, 20 * 1000);

        const runPerformanceSweep = async () => {
            try {
                const { runPerformanceSweep: sweep } = await import('./src/modules/food/performance/services/performance.service.js');
                await sweep();
            } catch (err) {
                logger.error(`Performance sweep error: ${err.message}`);
            }
        };
        performanceSweepInterval = setInterval(runPerformanceSweep, 60 * 1000);

        // Expire abandoned online payments (>5m unpaid) and normalize historical unpaid cancelled online orders.
        const runAbandonedOnlineOrdersSweep = async () => {
            try {
                const { expireAbandonedOnlineOrders } = await import('./src/modules/food/orders/services/order.service.js');
                await expireAbandonedOnlineOrders();
            } catch (err) {
                logger.error(`Abandoned online orders sweep error: ${err.message}`);
            }
        };
        abandonedOnlineOrdersInterval = setInterval(runAbandonedOnlineOrdersSweep, 60 * 1000);

        // Food Rescue windows, penalty-payment reconciliation and settlement retries run on the server clock,
        // so they keep working when the rider or customer app is closed.
        const runCancellationSweep = async () => {
            try {
                const { runCancellationSweep: sweep } = await import('./src/modules/food/cancellation/services/cancellation.service.js');
                await sweep();
            } catch (err) {
                logger.error(`Cancellation sweep error: ${err.message}`);
            }
        };
        cancellationSweepInterval = setInterval(runCancellationSweep, 30 * 1000);

        // Partial-fulfilment customer-response timeouts (notify store/admin; never cancels an order).
        const runFulfilmentSweep = async () => {
            try {
                const { runFulfilmentSweep: sweep } = await import('./src/modules/food/orders/services/partialFulfilment.service.js');
                await sweep();
            } catch (err) {
                logger.error(`Fulfilment sweep error: ${err.message}`);
            }
        };
        fulfilmentSweepInterval = setInterval(runFulfilmentSweep, 20 * 1000);

        // COD phone verification deadlines: 2-min rider offer, 2-min customer call window, rider-search timeout.
        let codSweepRunning = false;
        const runCodVerificationSweep = async () => {
            if (codSweepRunning) return;
            codSweepRunning = true;
            try {
                const { runCodVerificationSweep: sweep } = await import('./src/modules/food/orders/services/codVerification.service.js');
                await sweep();
            } catch (err) {
                logger.error(`COD verification sweep error: ${err.message}`);
            } finally {
                codSweepRunning = false;
            }
        };
        codVerificationSweepInterval = setInterval(runCodVerificationSweep, 5 * 1000);

        // Weather per zone for the automatic rain / heat surge. Readings expire after 45 minutes.
        const runSurgeWeather = async () => {
            try {
                const { refreshSurgeWeather } = await import('./src/modules/food/admin/services/surgeWeather.service.js');
                await refreshSurgeWeather();
            } catch (err) {
                logger.error(`Surge weather error: ${err.message}`);
            }
        };
        runSurgeWeather();
        surgeWeatherInterval = setInterval(runSurgeWeather, 10 * 60 * 1000);

        // Delivery verification selfies are removed (file + DB) after 2 days (SELFIE_RETENTION_DAYS).
        const runSelfieCleanup = async () => {
            try {
                const { runSelfieCleanup: cleanup } = await import('./src/modules/food/delivery/services/selfieCleanup.service.js');
                await cleanup();
            } catch (err) {
                logger.error(`Selfie cleanup error: ${err.message}`);
            }
        };
        selfieCleanupInterval = setInterval(runSelfieCleanup, 60 * 60 * 1000);
        setTimeout(runSelfieCleanup, 60 * 1000);

        process.on('SIGINT', () => gracefulShutdown('SIGINT'));
        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

        // Handle server errors (like EADDRINUSE)
        server.on('error', (err) => {
            if (err.code === 'EADDRINUSE') {
                logger.error(`Port ${config.port} is already in use. Please kill the process or use a different port.`);
            } else {
                logger.error(`Server Error: ${err.message}`);
            }
            process.exit(1);
        });

        // Handle unhandled promise rejections
        process.on('unhandledRejection', (err) => {
            logger.error(`Unhandled Rejection: ${err?.message || err}`);
            if (config.nodeEnv === 'production') {
                if (server) server.close(() => process.exit(1));
                else process.exit(1);
            }
        });

        process.on('uncaughtException', (err) => {
            logger.error(`Uncaught Exception: ${err?.message || err}`);
            if (config.nodeEnv === 'production') {
                process.exit(1);
            }
        });

    } catch (error) {
        logger.error(`Error starting server: ${error.message}`);
        process.exit(1);
    }
};

startServer();

