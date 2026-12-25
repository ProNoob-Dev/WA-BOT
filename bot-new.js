/**
 * WhatsApp Course Bot — MVC Edition
 * Main entry point for the bot
 */

import { config } from './src/config/config.js';
import { closeMongo, connectMongo } from './src/db/mongo.js';
import { logger } from './src/utils/logger.js';
import AdminPanel from './src/utils/adminPanel.js';
import { bootstrapMovieLinkPublicBase, resolveMovieLinkPublicBase } from './src/utils/publicBaseUrl.js';
import { botTelemetry } from './src/utils/botTelemetry.js';
import DatabaseModel from './src/models/Database.js';
import AuthDatabase from './src/models/AuthDatabase.js';
import CourseAPI from './src/models/CourseAPI.js';
import GroupManager from './src/models/GroupManager.js';
import CommandController from './src/controllers/CommandController.js';
import CourseController from './src/controllers/CourseController.js';
import NewsController from './src/controllers/NewsController.js';
import NewsDatabase from './src/models/NewsDatabase.js';
import EpicGamesController from './src/controllers/EpicGamesController.js';
import EpicGamesDatabase from './src/models/EpicGamesDatabase.js';
import InshortsScraper from './src/services/InshortsScraper.js';
import WhatsAppService from './src/services/WhatsAppService.js';
import LogManager from './src/services/LogManager.js';
import StickerForwarder from './src/services/StickerForwarder.js';
import ChannelStickerPoller from './src/services/ChannelStickerPoller.js';
import { startNewsScheduler } from './src/utils/newsScheduler.js';
import { startEpicScheduler } from './src/utils/epicScheduler.js';
import { startExportScheduler } from './src/utils/exportScheduler.js';
import { startSkillsScheduler } from './src/utils/skillsScheduler.js';
import { startGithubScheduler } from './src/utils/githubScheduler.js';
import { startAwesomeScheduler } from './src/utils/awesomeScheduler.js';
import MovieController from './src/controllers/MovieController.js';
import { TelegramMovieService } from './src/services/TelegramMovieService.js';
import GitHubTrendingController from './src/controllers/GitHubTrendingController.js';
import GitHubTrendingDatabase from './src/models/GitHubTrendingDatabase.js';
import AwesomeListsController from './src/controllers/AwesomeListsController.js';
import AwesomeListsDatabase from './src/models/AwesomeListsDatabase.js';
import InterviewQuestionStore from './src/interviewQuestion/interviewQuestion.storage.js';
import InterviewQuestionService from './src/interviewQuestion/interviewQuestion.service.js';
import { startInterviewQuestionScheduler } from './src/interviewQuestion/interviewQuestion.scheduler.js';
import RoastService from './src/services/RoastService.js';
import BirthdayService from './src/services/BirthdayService.js';
import AiUpdatesController from './src/controllers/AiUpdatesController.js';
import AiUpdatesDatabase from './src/models/AiUpdatesDatabase.js';
import { startAiUpdatesScheduler } from './src/utils/aiUpdatesScheduler.js';
import WarnDatabase from './src/models/WarnDatabase.js';
import NoStickerDatabase from './src/models/NoStickerDatabase.js';
import { NoStickerModerator } from './src/controllers/handlers/noStickerHandlers.js';
import BanDatabase from './src/models/BanDatabase.js';
import UserManager from './src/models/UserManager.js';
import StickerController from './src/controllers/StickerController.js';
import BotSettings from './src/models/BotSettings.js';
import { InstanceLock } from './src/utils/instanceLock.js';
import { shortLinkService } from './src/services/ShortLinkService.js';
import { urlShortener } from './src/utils/urlShortener.js';
import { pronoobDriveService } from './src/services/PronoobDriveService.js';
import GroupChatLogService from './src/services/GroupChatLogService.js';
import GroupSummaryController from './src/controllers/GroupSummaryController.js';
import AutoChatController from './src/controllers/AutoChatController.js';
import AssistService from './src/services/AssistService.js';
import ResumeProfileStore from './src/models/ResumeProfileStore.js';
import ResumeTailorService from './src/services/ResumeTailorService.js';
import { startGroupSummaryScheduler } from './src/utils/groupSummaryScheduler.js';
import { startAutoChatScheduler } from './src/utils/autoChatScheduler.js';
import TradeAlertController from './src/controllers/TradeAlertController.js';
import { startTradeAlertScheduler } from './src/utils/tradeAlertScheduler.js';
import SvmkrScanService from './src/services/SvmkrScanService.js';
import SvmkrPositionTracker from './src/services/SvmkrPositionTracker.js';
import { startSvmkrScheduler } from './src/utils/svmkrScheduler.js';
import { startTradeNowScheduler } from './src/utils/tradeNowScheduler.js';
import { initAutoDelete } from './src/utils/autoDelete.js';
import { startExpiryAlertScheduler } from './src/utils/expiryAlertScheduler.js';
import { startOutcomeResolverScheduler } from './src/utils/outcomeResolverScheduler.js';
import { startIpoAlertScheduler } from './src/utils/ipoAlertScheduler.js';
import IpoController from './src/controllers/IpoController.js';
import ExpiryTradeService from './src/services/ExpiryTradeService.js';
import { formatExpiryDigest } from './src/utils/expiryAlertFormatter.js';
import { deployNotificationService } from './src/services/DeployNotificationService.js';
import scalpAlertService from './src/services/ScalpAlertService.js';
import sweepAlertService from './src/services/SweepAlertService.js';
import { createJobQueue, startJobRuntime } from './src/jobs/index.js';

// Bot state
const botState = {
    isPaused: false,
    skipCourseBacklogOnce: false,
    coursePauseSnapshotIds: null,
    lastCheckTime: null,
    lastNewsCheckTime: null,
    lastNewsPostSlot: null,
    lastGithubPostSlot: null,
    lastGithubPostSlots: {},
    lastGithubCheckTime: null,
    githubTrendingCache: null,
    lastAwesomePostSlots: {},
    lastInterviewQSlots: {},
    lastGroupSummarySlot: null,
    lastTradeAlertSlot: null,
};

// ─── Main Application ─────────────────────────────────────────────────────────
class WhatsAppCourseBot {
    constructor() {
        this.database = null;
        this.authDatabase = null;
        this.groupManager = null;
        this.userManager = null;
        this.courseAPI = new CourseAPI();
        this.stickerForwarder = null;
        this.channelStickerPoller = null;
        this.commandController = null;
        this.courseController = null;
        this.newsController = null;
        this.whatsappService = null;
        this.logManager = new LogManager('bot.log', config.BOT_LOG_NUMBER || config.OWNER_NUMBERS[0] || '917887499710', 600000, 14400000); // Check every 10 min, delete after 4 hours — logs go to owner's number
        this.checkInterval = null;
        this.newsScheduler = null;
        this.epicScheduler = null;
        this.githubScheduler = null;
        this.aiUpdatesScheduler = null;
        this.awesomeScheduler = null;
        this.interviewQScheduler = null;
        this.groupSummaryScheduler = null;
        this.groupChatLogService = null;
        this.groupSummaryController = null;
        this.autoChatController = null;
        this.autoChatScheduler = null;
        this.tradeAlertController = null;
        this.tradeAlertScheduler = null;
        this.svmkrScanService = null;
        this.svmkrTracker = null;
        this.svmkrScheduler = null;
        this.expiryAlertScheduler = null;
        this.outcomeResolverScheduler = null;
        this.expiryTradeService = null;
        this.jobQueue = null;
        this.jobRuntime = null;
        this.stickerController = null;
        this.adminPanel = null;
        this.instanceLock = null;
        this.botSettings = null;
        this.assistService = null;
        this._isShuttingDown = false;
    }

    async start() {
        try {
            logger.info('🚀 Starting WhatsApp Course Bot...');
            
            const mongoDb = await connectMongo({
                uri: config.MONGODB_URI,
                dbName: config.MONGODB_DB_NAME,
            });

            // Persisted auto-deletes — a plain setTimeout is lost on deploy,
            // leaving those messages undeleted forever.
            initAutoDelete({
                mongoDb,
                getSock: () => this.whatsappService?.getSock?.() || null,
            });

            // Kept on the instance so schedulers started later can reach it.
            this.mongoDb = mongoDb;

            // Initialize databases
            this.database = new DatabaseModel(mongoDb);
            this.newsDatabase = new NewsDatabase(mongoDb);
            this.epicDatabase = new EpicGamesDatabase(mongoDb);
            this.githubTrendingDatabase = new GitHubTrendingDatabase(mongoDb);
            this.aiUpdatesDatabase = new AiUpdatesDatabase(mongoDb);
            this.awesomeListsDatabase = new AwesomeListsDatabase(mongoDb);
            this.interviewQuestionStore = new InterviewQuestionStore(mongoDb);
            this.warnDatabase = new WarnDatabase(mongoDb);
            this.noStickerDatabase = new NoStickerDatabase(mongoDb);
            this.banDatabase = new BanDatabase(mongoDb);
            this.groupManager = new GroupManager(mongoDb);
            this.userManager = new UserManager(mongoDb);
            this.authDatabase = new AuthDatabase(mongoDb);
            await Promise.all([
                this.database.init(),
                this.newsDatabase.init(),
                this.epicDatabase.init(),
                this.githubTrendingDatabase.init(),
                this.aiUpdatesDatabase.init(),
                this.awesomeListsDatabase.init(),
                this.interviewQuestionStore.init(),
                this.warnDatabase.init(),
                this.noStickerDatabase.init(),
                this.banDatabase.init(),
                this.groupManager.init(),
                this.authDatabase.init(),
            ]);
            await this.groupManager.initChannels();
            await this.groupManager.initPremium();
            await this.groupManager.initDynamicModerators();

            await bootstrapMovieLinkPublicBase();
            await shortLinkService.init(mongoDb);
            urlShortener.setService(shortLinkService);
            const movieLinkBase = resolveMovieLinkPublicBase() || shortLinkService.getPublicBaseUrl();
            logger.info(
                movieLinkBase
                    ? `🔗 Movie expiring links: ${movieLinkBase}/d/:code (7h TTL)`
                    : '⚠️ Movie expiring links disabled — no public URL (need KOYEB_PUBLIC_DOMAIN or PUBLIC_URL)',
            );
            await botTelemetry.init(mongoDb);
            this.jobQueue = await createJobQueue(mongoDb);
            if (this.adminPanel) {
                this.adminPanel.setShortLinkService(shortLinkService);
                this.adminPanel.setDashboardContext({
                    mongoDb,
                    groupManager: this.groupManager,
                    botState,
                    jobQueue: this.jobQueue,
                });
            }

            this.botSettings = new BotSettings(mongoDb);
            await this.botSettings.init();
            deployNotificationService.init(mongoDb);
            pronoobDriveService.setSettings(this.botSettings);
            await pronoobDriveService.loadUrls();
            botState.isPaused = await this.botSettings.getCoursesPaused();
            if (botState.isPaused) {
                logger.info('⏸️ Course posting is PAUSED (restored from database)');
            }

            this.instanceLock = new InstanceLock(mongoDb, () => {
                void this.shutdown('Another instance took over');
            });
            await this.instanceLock.claim();
            
            // Set owner numbers from config
            this.groupManager.setOwnerNumbers(config.OWNER_NUMBERS);
            this.groupManager.setModeratorNumbers(config.MODERATOR_NUMBERS);
            logger.info(`👑 Loaded ${config.OWNER_NUMBERS.length} owner(s) from .env`);
            logger.info(`🛡️ Loaded ${config.MODERATOR_NUMBERS.length} moderator(s) from .env`);
            logger.info(`🔐 WhatsApp group admins are auto-detected per group for staff & admin commands`);

            const inshortsScraper = new InshortsScraper(this.newsDatabase);
            this.newsController = new NewsController(
                this.newsDatabase,
                inshortsScraper,
                config,
                this.groupManager
            );
            this.epicController = new EpicGamesController(
                this.epicDatabase,
                config,
                this.groupManager
            );
            this.githubTrendingController = new GitHubTrendingController(
                config,
                this.groupManager,
                this.githubTrendingDatabase
            );
            this.aiUpdatesController = new AiUpdatesController(
                config,
                this.groupManager,
                this.aiUpdatesDatabase
            );
            this.awesomeListsController = new AwesomeListsController(
                config,
                this.groupManager,
                this.awesomeListsDatabase
            );
            this.interviewQuestionService = new InterviewQuestionService({
                store: this.interviewQuestionStore,
                groupManager: this.groupManager,
                cfg: config,
            });
            this.movieController = new MovieController(mongoDb, this.groupManager);
            await this.movieController.init();

            // Telegram movie search — lazy gramJS user client (logs in via /tglink).
            this.telegramMovieService = new TelegramMovieService();
            await this.telegramMovieService.init(mongoDb); // persistent link cache

            // Self-ping: hit our own public URL so free-tier hosts (Koyeb/Render)
            // see inbound traffic and never scale the instance to zero.
            this._startSelfPing();

            this.groupChatLogService = new GroupChatLogService(mongoDb, this.groupManager, config);
            await this.groupChatLogService.init();
            this.groupSummaryController = new GroupSummaryController(
                this.groupChatLogService,
                this.groupManager,
                config,
                mongoDb
            );
            await this.groupSummaryController.init();

            // Daily auto open/close chat (/autochat on groups) — 9 AM unlock + greeting, 11:55 PM lock.
            this.autoChatController = new AutoChatController(this.groupManager, config, mongoDb);
            await this.autoChatController.init();

            this.assistService = new AssistService(config, this.botSettings, this.groupManager, mongoDb);
            await this.assistService.init();
            this.resumeStore = new ResumeProfileStore(mongoDb);
            await this.resumeStore.init();
            this.resumeTailorService = new ResumeTailorService(config, this.resumeStore);

            this.tradeAlertController = new TradeAlertController(
                this.groupManager,
                config,
                mongoDb
            );
            await this.tradeAlertController.init();

            // SVMKR live scanner: UT Bot + HMA + slope on every closed 5m bar.
            // The tracker is built even when the loop is off, so `/svmkr stats`
            // still reads the history of previously tracked trades.
            this.svmkrScanService = new SvmkrScanService(config);
            this.svmkrTracker = new SvmkrPositionTracker(mongoDb, config);
            await this.svmkrTracker.init();

            this.stickerController = new StickerController(config);

            this.commandController = new CommandController(
                this.database,
                botState,
                this.groupManager,
                this.newsController,
                this.movieController,
                this.userManager,
                this.stickerController,
                this.botSettings,
                this.githubTrendingController,
                this.warnDatabase,
                this.authDatabase,
                this.courseAPI,
                this.awesomeListsController,
                this.telegramMovieService
            );
            this.commandController.setInterviewQuestionService(this.interviewQuestionService);
            this.commandController.setBanDatabase(this.banDatabase);

            // /bypass — HDHub/HubCloud/GDFlix link bypasser (own limits collection)
            await this.commandController.initBypassController(mongoDb, this.groupManager);

            // /roast — AI resume roast (multi-LLM router, per-phone daily limit)
            this.roastService = new RoastService({ mongoDb, cfg: config });
            await this.roastService.init();
            this.commandController.setRoastService(this.roastService);

            // /birthday — daily AI birthday wish + tag (dedup via Mongo)
            this.birthdayService = new BirthdayService({ mongoDb, groupManager: this.groupManager, userManager: this.userManager, cfg: config });
            await this.birthdayService.init();
            this.commandController.setBirthdayService(this.birthdayService);
            this.birthdayService.start({ getSock: () => this.whatsappService?.getSock?.() || null });

            // /aiupdateson — daily AI tools/India-AI/model-release posts, opt-in per group
            this.commandController.setAiUpdatesController(this.aiUpdatesController);
            this.commandController.setEpicController(this.epicController);

            this.courseController = new CourseController(
                this.database,
                this.courseAPI,
                config,
                this.groupManager,
                this.botSettings
            );

            // Sticker forwarder (channels/groups → target groups with /stickeron)
            this.stickerForwarder = new StickerForwarder({
                groupManager: this.groupManager,
                envTargetGroups: config.STICKER_TARGET_GROUPS,
                packName: config.STICKER_PACK_NAME,
                packAuthor: config.STICKER_PACK_AUTHOR,
                sourceChannels: config.STICKER_SOURCE_CHANNELS,
                concurrency: config.STICKER_FORWARD_CONCURRENCY,
                interSendDelayMs: config.STICKER_INTER_SEND_DELAY_MS,
            });
            await this.groupManager.ensureStickerTargetsFromEnv(config.STICKER_TARGET_GROUPS);
            this.stickerForwarder.startBackgroundWorkers();
            this.channelStickerPoller = new ChannelStickerPoller(this.stickerForwarder);
            const channelNote = config.STICKER_SOURCE_CHANNELS.length
                ? `${config.STICKER_SOURCE_CHANNELS.length} channel(s)`
                : 'all joined channels';
            const targetNote = config.STICKER_TARGET_GROUPS.length
                ? `${config.STICKER_TARGET_GROUPS.length} env target(s)`
                : 'use /stickeron in groups';
            logger.info(
                `🎨 Sticker forwarding | targets: ${targetNote} | sources: groups + ${channelNote} | ` +
                    `${config.STICKER_FORWARD_CONCURRENCY} parallel workers`
            );
            this.commandController.setStickerForwarder(this.stickerForwarder);
            this.commandController.setGroupChatLogService(this.groupChatLogService);
            this.commandController.setGroupSummaryController(this.groupSummaryController);
            this.commandController.setAutoChatController(this.autoChatController);
            this.commandController.setTradeAlertController(this.tradeAlertController);
            this.commandController.setAssistService(this.assistService);
            this.commandController.setResumeTailor(this.resumeStore, this.resumeTailorService);
            this.ipoController = new IpoController(config, mongoDb);
            await this.ipoController.init();
            this.commandController.setIpoController(this.ipoController);

            this.whatsappService = new WhatsAppService(
                this.commandController,
                this.stickerForwarder,
                this.authDatabase,
                this.groupManager,
                config.STICKER_SOURCE_CHANNELS,
                this.channelStickerPoller,
                this.userManager,
                this.adminPanel,
                this.groupChatLogService,
                this.assistService
            );
            this.whatsappService.setInterviewQuestionService(this.interviewQuestionService);
            this.commandController.setWhatsAppService(this.whatsappService);

            // /nosticker auto-moderation (independent of /activate)
            this.noStickerModerator = new NoStickerModerator({
                groupManager: this.groupManager,
                noStickerDatabase: this.noStickerDatabase,
            });
            this.commandController.setNoStickerModerator(this.noStickerModerator);
            this.whatsappService.setNoStickerModerator(this.noStickerModerator);
            
            // Give admin panel access to WhatsApp service for reconnect
            if (this.adminPanel) {
                this.adminPanel.setWhatsAppService(this.whatsappService);
            }
            
            // Connect to WhatsApp
            await this.whatsappService.connect();
            
            // Wait for connection to be ready
            await this.whatsappService.waitForReady();
            
            // Start log manager — resolve the report destination now that we
            // know the bot's own number, so the fallback never targets the bot
            // itself (e.g. OWNER_NUMBERS[0] being the bot's own number).
            const logSock = this.whatsappService.getSock();
            const botNumber = String(logSock?.user?.id || '').split(':')[0].replace(/\D/g, '');
            const logTarget = config.BOT_LOG_NUMBER
                || (config.OWNER_NUMBERS || []).find((n) => n !== botNumber)
                || (config.OWNER_NUMBERS || [])[0]
                || '917887499710';
            this.logManager.setSocket(logSock);
            this.logManager.setAdminNumber(logTarget);
            this.logManager.start();
            
            const githubInfo = config.GITHUB_TRENDING_ENABLED
                ? ` GitHub trending (${config.GITHUB_TRENDING_COUNT} repos) at ${config.GITHUB_TRENDING_TIMES.join(', ')} (${config.GITHUB_TRENDING_TIMEZONE}).`
                : '';
            const awesomeInfo = config.AWESOME_LISTS_ENABLED
                ? ` Awesome lists (1 random/slot) at ${config.AWESOME_LISTS_TIMES.join(', ')} (${config.AWESOME_LISTS_TIMEZONE}).`
                : '';
            const interviewInfo = config.INTERVIEW_Q_ENABLED
                ? ` Interview Q at ${config.INTERVIEW_Q_TIMES.join(', ')} (${config.INTERVIEW_Q_TIMEZONE}).`
                : '';
            logger.info(
                `🤖 Bot is ready! Courses every ${config.CHECK_INTERVAL}s. Tech news at ${config.NEWS_POST_TIMES.join(', ')} (${config.NEWS_TIMEZONE}).${githubInfo}${awesomeInfo}${interviewInfo}`
            );

            const sock = this.whatsappService.getSock();
            await deployNotificationService.completePendingOnStartup(sock);
            if (this.movieController) {
                this.movieController.setSock(sock);
            }
            if (this.groupSummaryController) {
                this.groupSummaryController.setSock(sock);
            }
            if (this.tradeAlertController) {
                this.tradeAlertController.setSock(sock);
            }
            if (this.stickerController) this.stickerController.setConnectionProvider(this.whatsappService);
            this.commandController.setGetSock(() => this.whatsappService.getSock());
            this.interviewQuestionService.setGetSock(() => this.whatsappService.getSock());

            this.jobRuntime = startJobRuntime({
                queue: this.jobQueue,
                concurrency: config.JOB_WORKER_CONCURRENCY,
                handlers: {
                    // Payload carries the slot's source filter, so a queued job
                    // targets the same groups the scheduler intended.
                    'trade.daily_alerts': async (payload = {}) => {
                        const sock = this.whatsappService?.getSock?.();
                        if (!sock) throw new Error('WhatsApp not ready for trade.daily_alerts');
                        await this.tradeAlertController.postDailyAlerts(sock, {
                            onlySources: payload.onlySources || null,
                            excludeSources: payload.excludeSources || null,
                            slotLabel: payload.slotLabel || null,
                            forceRefresh: payload.forceRefresh || false,
                        });
                    },
                    'news.scrape': async () => {
                        await this.newsController.scrapeAndQueueOnly();
                    },
                },
            });

            await this.courseController.checkAndPostCourses(sock, botState);

            this.newsScheduler = startNewsScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                newsController: this.newsController,
                config,
                botSettings: this.botSettings,
                jobQueue: this.jobQueue,
            });

            this.epicScheduler = startEpicScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                epicController: this.epicController,
                config,
            });

            this.exportScheduler = startExportScheduler({
                getSock: () => this.whatsappService.getSock(),
                groupManager: this.groupManager,
                config,
            });

            this.skillsScheduler = startSkillsScheduler({
                getSock: () => this.whatsappService.getSock(),
                groupManager: this.groupManager,
                config,
            });

            this.githubScheduler = startGithubScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                githubController: this.githubTrendingController,
                config,
            });

            this.aiUpdatesScheduler = startAiUpdatesScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                aiUpdatesController: this.aiUpdatesController,
                config,
            });

            this.awesomeScheduler = startAwesomeScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                awesomeController: this.awesomeListsController,
                config,
                botSettings: this.botSettings,
            });

            this.interviewQScheduler = startInterviewQuestionScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                service: this.interviewQuestionService,
                config,
            });

            this.groupSummaryScheduler = startGroupSummaryScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                groupSummaryController: this.groupSummaryController,
                config,
                botSettings: this.botSettings,
            });

            this.autoChatScheduler = startAutoChatScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                autoChatController: this.autoChatController,
                config,
                botSettings: this.botSettings,
            });

            this.tradeAlertScheduler = startTradeAlertScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                tradeAlertController: this.tradeAlertController,
                config,
                botSettings: this.botSettings,
                jobQueue: this.jobQueue,
            });

            // The only continuously-running scanner: wakes on each closed 5m bar
            // during market hours. Off unless SVMKR_ENABLED=true.
            this.svmkrScheduler = startSvmkrScheduler({
                getSock: () => this.whatsappService.getSock(),
                scanService: this.svmkrScanService,
                tracker: this.svmkrTracker,
                groupManager: this.groupManager,
                config,
            });
            this.commandController.setSvmkr({
                tracker: this.svmkrTracker,
                scheduler: this.svmkrScheduler,
            });

            // Continuous /tradenow auto-trigger. Off unless
            // TRADENOW_AUTO_ENABLED=true — it spends an LLM call per scan.
            this.tradeNowScheduler = startTradeNowScheduler({
                getSock: () => this.whatsappService.getSock(),
                tradeAlertController: this.tradeAlertController,
                groupManager: this.groupManager,
                config,
            });

            // Expiry-day option alerts — two slots, quiet on non-expiry days.
            this.expiryTradeService = new ExpiryTradeService(config);
            this.expiryAlertScheduler = startExpiryAlertScheduler({
                getSock: () => this.whatsappService.getSock(),
                botState,
                config,
                botSettings: this.botSettings,
                postExpiryAlerts: async (sock, slot) => {
                    const groups = await this.groupManager.getTradeAlertGroups();
                    if (!groups.length) {
                        logger.info('Expiry alert: no trade-alert groups enabled');
                        return;
                    }
                    const digest = await this.expiryTradeService.analyzeAllExpiring({ slot });
                    if (!digest.results.length) {
                        logger.warn('Expiry alert: no chain data, nothing posted');
                        return;
                    }
                    const text = formatExpiryDigest(digest, { slot });
                    for (const g of groups) {
                        const chatId = g.group_id || g.groupId || g;
                        try {
                            await sock.sendMessage(chatId, { text });
                        } catch (err) {
                            logger.warn(`Expiry alert post failed for ${chatId}: ${err.message}`);
                        }
                    }
                    logger.info(`📅 Expiry ${slot} alerts posted to ${groups.length} group(s)`);
                },
            });

            // Grade yesterday's alerts against what price actually did, then let
            // the graded results move the confidence gates. Without this every
            // alert stays PENDING forever and the win rate is unknowable.
            this.outcomeResolverScheduler = startOutcomeResolverScheduler({
                mongoDb: this.mongoDb,
                config,
            });

            // IPO close-day + listing-day auto-alerts
            this.ipoAlertScheduler = startIpoAlertScheduler({
                config,
                groupManager: this.groupManager,
                mongoDb,
                getSock: () => this.whatsappService?.getSock?.() || null,
            });

            // Liquidity sweep alerts for NIFTY and SENSEX. Reuses the scalp
            // group list so both trading alerts land in the same places.
            sweepAlertService.start({
                getGroups: () => this.groupManager.getScalpGroups(),
                sendMessage: async (chatId, msg) => {
                    const sock = this.whatsappService?.getSock?.();
                    if (sock) await sock.sendMessage(chatId, msg);
                },
            });

            // Auto-trigger scalp alerts when 75%+ confidence setups appear
            scalpAlertService.start({
                sock: this.whatsappService?.getSock?.() || null,
                // Grades every fired scalp against the live premium of the strike
                // it quoted. Without this /scalp has no measured win rate at all.
                mongoDb: this.mongoDb,
                getGroups: () => this.groupManager.getScalpGroups(),
                sendMessage: async (chatId, msg) => {
                    const sock = this.whatsappService?.getSock?.();
                    if (sock) await sock.sendMessage(chatId, msg);
                },
            });

            this.checkInterval = setInterval(async () => {
                try {
                    await this.courseController.checkAndPostCourses(
                        this.whatsappService.getSock(),
                        botState
                    );
                } catch (error) {
                    logger.error('Error in course check interval:', error.message);
                }
            }, config.CHECK_INTERVAL * 1000);

        } catch (error) {
            logger.error('Error starting bot:', error.message);
            throw error;
        }
    }

    /** Hit our own public URL so free-tier hosts (Koyeb/Render) never scale-to-zero us. */
    _startSelfPing() {
        const url = config.SELF_PING_URL;
        if (!url) {
            logger.info('⏭️ Self-ping disabled — no SELF_PING_URL set');
            return;
        }
        this._stopSelfPing();
        const ping = async () => {
            try {
                const res = await fetch(url, {
                    method: 'GET',
                    headers: { 'User-Agent': 'bot-self-ping' },
                    signal: AbortSignal.timeout(10_000),
                });
                if (res.ok) {
                    logger.info(`🏓 Self-ping OK (${url})`);
                } else {
                    logger.warn(`🏓 Self-ping HTTP ${res.status} (${url})`);
                }
            } catch (err) {
                logger.warn(`🏓 Self-ping failed (${url}): ${err?.message || err}`);
            }
        };
        void ping();
        this._selfPingTimer = setInterval(() => {
            void ping();
        }, config.SELF_PING_INTERVAL_MS);
        logger.info(`🏓 Self-ping armed every ${Math.round(config.SELF_PING_INTERVAL_MS / 60_000)} min → ${url}`);
    }

    _stopSelfPing() {
        if (this._selfPingTimer) {
            clearInterval(this._selfPingTimer);
            this._selfPingTimer = null;
        }
    }

    async shutdown(reason = 'Shutdown signal') {
        if (this._isShuttingDown) return;
        this._isShuttingDown = true;

        logger.info(`👋 Shutting down (${reason})...`);

        if (this.checkInterval) {
            clearInterval(this.checkInterval);
            this.checkInterval = null;
        }
        this._stopSelfPing();
        if (this.newsScheduler) {
            this.newsScheduler.stop();
        }
        if (this.epicScheduler) {
            this.epicScheduler.stop();
        }
        if (this.skillsScheduler) {
            this.skillsScheduler.stop();
        }
        if (this.githubScheduler) {
            this.githubScheduler.stop();
        }
        if (this.aiUpdatesScheduler) {
            this.aiUpdatesScheduler.stop();
        }
        if (this.awesomeScheduler) {
            this.awesomeScheduler.stop();
        }
        if (this.interviewQScheduler) {
            this.interviewQScheduler.stop();
        }
        if (this.birthdayService) {
            this.birthdayService.stop();
        }
        if (this.groupSummaryScheduler) {
            this.groupSummaryScheduler.stop();
        }
        if (this.autoChatScheduler) {
            this.autoChatScheduler.stop();
        }
        if (this.tradeAlertScheduler) {
            this.tradeAlertScheduler.stop();
        }
        if (this.outcomeResolverScheduler) {
            this.outcomeResolverScheduler.stop();
        }
        if (this.ipoAlertScheduler) {
            this.ipoAlertScheduler.stop();
        }
        if (this.expiryAlertScheduler) {
            this.expiryAlertScheduler.stop();
        }
        if (this.svmkrScheduler) {
            this.svmkrScheduler.stop();
        }
        if (this.tradeNowScheduler) {
            this.tradeNowScheduler.stop();
        }
        if (this.jobRuntime?.stop) {
            await Promise.resolve(this.jobRuntime.stop()).catch(() => {});
            this.jobRuntime = null;
        }
        if (this.jobQueue?.close) {
            await this.jobQueue.close().catch(() => {});
        }
        if (this.groupChatLogService) {
            this.groupChatLogService.stop();
        }
        if (this.logManager) {
            this.logManager.stop();
        }
        if (this.whatsappService) {
            await this.whatsappService.disconnect();
        }
        if (this.instanceLock) {
            await this.instanceLock.release();
        }
        if (this.database) {
            this.database.close();
        }
        if (this.newsDatabase) {
            this.newsDatabase.close();
        }
        if (this.epicDatabase) {
            this.epicDatabase.close();
        }
        if (this.groupManager) {
            this.groupManager.close();
        }
        if (this.authDatabase) {
            this.authDatabase.close();
        }
        await closeMongo();
        process.exit(0);
    }
}

// ─── Start Bot ────────────────────────────────────────────────────────────────
const bot = new WhatsAppCourseBot();

// Bind Render PORT on 0.0.0.0 immediately
const PORT = process.env.PORT || 3000;
bot.adminPanel = new AdminPanel(PORT);
bot.adminPanel.start();

// ─── Crash guards ───────────────────────────────────────────────────────────
// Without these, ONE unhandled rejection or synchronous throw anywhere in this
// process — a scheduler tick, a stray library call, a message shape nobody
// tested — kills the entire Node process. Koyeb then restarts the whole
// container: a full re-auth/reconnect cycle, far heavier than the socket-level
// reconnect WhatsAppService already does on its own for ordinary disconnects.
// This does not make failures stop happening — network drops, WhatsApp API
// quirks, and Mongo timeouts are still going to occur — it means one of them
// no longer takes the whole bot down with it; it gets logged (logger.error
// already writes to bot.log, which LogManager already ships to the owner) and
// whatever actually failed can retry on its own next tick/message.
//
// Node's own docs note that resuming "normal operation" after an
// uncaughtException is not guaranteed safe — a handler mid-write to a file or
// holding a lock could leave real state inconsistent. In this app almost all
// state lives in Mongo (transactional per-write, not in-process), so the
// realistic risk is low and outweighed by not bouncing the whole bot over a
// single bad message. If restarts show up as data corruption rather than a
// stray error log, that would be the signal to make specific code paths
// safer instead of leaning on this net.
let _lastCrashNotifyAt = 0;
function handleFatalError(kind, err) {
    logger.error(`🛑 ${kind} (process kept alive): ${err?.stack || err?.message || err}`);

    // Best-effort owner ping, hard-throttled so a repeating error can't spam —
    // and wrapped so a failure HERE can never itself become another
    // unhandled rejection feeding back into this same handler.
    const now = Date.now();
    if (now - _lastCrashNotifyAt < 5 * 60_000) return;
    _lastCrashNotifyAt = now;
    try {
        const sock = bot?.whatsappService?.getSock?.();
        const ownerNumber = config.OWNER_NUMBERS?.[0];
        if (sock && ownerNumber) {
            void sock
                .sendMessage(`${ownerNumber}@s.whatsapp.net`, {
                    text: `⚠️ *${kind}* — bot kept running.\n${String(err?.message || err).slice(0, 300)}`,
                })
                .catch(() => {});
        }
    } catch {}
}

process.on('unhandledRejection', (reason) => handleFatalError('Unhandled rejection', reason));
process.on('uncaughtException', (err) => handleFatalError('Uncaught exception', err));

async function boot() {
    process.on('SIGINT', () => {
        void bot.shutdown('SIGINT');
    });
    process.on('SIGTERM', () => {
        void bot.shutdown('SIGTERM');
    });

    await bot.start();
}

// A failure INSIDE boot() (Mongo unreachable, auth store broken, etc.) is a
// genuine startup failure, not a steady-state hiccup — exiting here is
// correct so Koyeb retries with its normal backoff. The crash guards above
// only cover errors AFTER the bot is already up and running.
boot().catch((err) => {
    logger.error('Fatal error:', err);
    process.exit(1);
});
