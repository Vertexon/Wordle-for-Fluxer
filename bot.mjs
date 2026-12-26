import { Client, GatewayDispatchEvents } from '@discordjs/core';
import { REST } from '@discordjs/rest';
import { WebSocketManager } from '@discordjs/ws';
import { createCanvas } from 'canvas';
import { promises as fs } from 'fs';
import path from 'path';

const token = process.env['FLUXER_BOT_TOKEN'];

if (!token) {
    throw new Error('Missing FLUXER_BOT_TOKEN environment variable!');
}

const DATA_DIR = path.resolve('./data');
const STATE_FILE = path.join(DATA_DIR, 'wordle_state.json');
const WORDLIST_FILE = path.join(DATA_DIR, 'valid-wordle-words.txt');
const STATS_FILE = path.resolve('./bot_stats.json');

// Official NYT Wordle 14,855-word valid-guess list mirrors
const WORDLIST_SOURCES = [
    'https://gist.githubusercontent.com/dracos/dd0668f281e685bad51479e5acaadb93/raw/valid-wordle-words.txt',
    'https://gist.githubusercontent.com/sdushantha/fe8d12ffd61a9a22816493401639de5a/raw/wordle-full-list.txt',
    'https://raw.githubusercontent.com/tabatkins/wordle-list/main/words'
];

// Fallback answers if NYT API is temporarily unreachable (never permanently cached)
const FALLBACK_WORDS = ['PLANT', 'CRANE', 'SLATE', 'AUDIO', 'ROAST', 'BRICK', 'SHINE'];

const COLOURS = {
    GREEN: '#538d4e',
    YELLOW: '#b59f3b',
    GREY: '#3a3a3c',
    EMPTY: '#121213',
    SURFACE: '#1a1a1c',
    OUTLINE: '#3a3a3c',
    KEY_AVAIL: '#818384',
    TEXT: '#ffffff',
    MUTED: '#9a9a9e',
    ACCENT: '#f59e0b'
};

const rest = new REST({ api: 'https://api.fluxer.app', version: '1' }).setToken(token);
const gateway = new WebSocketManager({ intents: 0, rest, token, version: '1' });
const client = new Client({ rest, gateway });

const activeGames = new Map();       // userId -> { word, dateString, puzzleNumber, guesses, originChannelId, originGuildId }
const processingUsers = new Set();   // Per-user lock to prevent concurrent guess race conditions
const activeCommunities = new Set();

let validWords = new Set();
let dailyWordCache = { dateString: '', word: '', puzzleNumber: 0 };
let dailyWordPromise = null;
let saveQueue = Promise.resolve();

let state = {
    users: {},   // userId -> { username, played, won, currentStreak, bestStreak, lastPlayedDate, lastWonDate, distribution: [0..0] }
    guilds: {},  // guildId -> { currentStreak, bestStreak, lastActiveDate, lastChannelId, memberIds: [] }
    daily: {
        dateString: '',
        completedUsers: {}, // userId -> { username, isWin, guessesCount, gridColours }
        leaderboards: {}    // guildId -> [{ userId, username, isWin, guessesCount, streak, gridColours }]
    }
};

// ---------------------------------------------------------------------------
// Date & Puzzle Helpers (UTC-based, DST-safe)
// ---------------------------------------------------------------------------

function getTodayUTC() {
    return new Date().toISOString().split('T')[0];
}

function getPreviousDateUTC(dateString) {
    const [year, month, day] = dateString.split('-').map(Number);
    const prev = new Date(Date.UTC(year, month - 1, day - 1));
    return prev.toISOString().split('T')[0];
}

function calculatePuzzleNumber(dateString) {
    const [year, month, day] = dateString.split('-').map(Number);
    const current = Date.UTC(year, month - 1, day);
    const launch = Date.UTC(2021, 5, 19); // Wordle #0: June 19, 2021
    return Math.max(0, Math.round((current - launch) / 86_400_000));
}

function getFallbackWord(dateString) {
    const num = calculatePuzzleNumber(dateString);
    return FALLBACK_WORDS[num % FALLBACK_WORDS.length];
}

async function fetchWithTimeout(url, timeoutMs = 10_000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetch(url, { signal: controller.signal });
    } finally {
        clearTimeout(timer);
    }
}

// ---------------------------------------------------------------------------
// Persistence (Atomic JSON Writes + Serialized Queue)
// ---------------------------------------------------------------------------

async function ensureDataDir() {
    await fs.mkdir(DATA_DIR, { recursive: true });
}

async function loadState() {
    await ensureDataDir();
    try {
        const raw = await fs.readFile(STATE_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        state = {
            users: parsed.users ?? {},
            guilds: parsed.guilds ?? {},
            daily: {
                dateString: parsed.daily?.dateString ?? '',
                completedUsers: parsed.daily?.completedUsers ?? {},
                leaderboards: parsed.daily?.leaderboards ?? {}
            }
        };
        console.log(
            `Loaded state: ${Object.keys(state.users).length} user(s), ` +
            `${Object.keys(state.guilds).length} server(s).`
        );
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.error('Failed to read state file; starting with fresh state:', err);
        }
    }
    syncDailyState(getTodayUTC());
}

function saveState() {
    const payload = JSON.stringify(state, null, 2);
    saveQueue = saveQueue
        .then(async () => {
            await ensureDataDir();
            const tmpPath = `${STATE_FILE}.tmp`;
            await fs.writeFile(tmpPath, payload, 'utf8');
            await fs.rename(tmpPath, STATE_FILE);
        })
        .catch((err) => {
            console.error('Failed to save state file:', err);
        });
    return saveQueue;
}

function syncDailyState(today) {
    if (state.daily.dateString !== today) {
        state.daily = {
            dateString: today,
            completedUsers: {},
            leaderboards: {}
        };
        saveState();
    }
}

/**
 * Writes the current community count to a local JSON file.
 */
async function updateStatsFile() {
    try {
        const stats = {
            communityCount: activeCommunities.size,
            lastUpdated: new Date().toISOString()
        };
        await fs.writeFile(STATS_FILE, JSON.stringify(stats, null, 2));
    } catch (err) {
        console.error('Failed to update the stats file:', err);
    }
}

// ---------------------------------------------------------------------------
// Official Wordle Dictionary Loader (14,855 NYT Words, Local Cache)
// ---------------------------------------------------------------------------

function parseWordList(rawText) {
    const words = new Set();
    for (const line of rawText.split(/\r?\n/)) {
        const cleaned = line.trim().toUpperCase();
        if (/^[A-Z]{5}$/.test(cleaned)) {
            words.add(cleaned);
        }
    }
    return words;
}

async function loadDictionary() {
    await ensureDataDir();

    // 1. Try local cached wordlist first
    try {
        const cached = await fs.readFile(WORDLIST_FILE, 'utf8');
        const parsed = parseWordList(cached);
        if (parsed.size >= 10_000) {
            validWords = parsed;
            console.log(`Loaded ${validWords.size} official Wordle words from local cache.`);
            return;
        }
    } catch (err) {
        if (err.code !== 'ENOENT') {
            console.warn('Could not read local Wordle dictionary cache:', err.message);
        }
    }

    // 2. Download official NYT Wordle valid-guesses list and cache locally
    for (const url of WORDLIST_SOURCES) {
        try {
            const response = await fetchWithTimeout(url, 15_000);
            if (!response.ok) continue;

            const text = await response.text();
            const parsed = parseWordList(text);
            if (parsed.size >= 10_000) {
                validWords = parsed;
                await fs.writeFile(WORDLIST_FILE, [...parsed].sort().join('\n') + '\n', 'utf8');
                console.log(`Downloaded and cached ${validWords.size} official Wordle words.`);
                return;
            }
        } catch (err) {
            console.warn(`Wordle dictionary fetch failed (${url}):`, err.message);
        }
    }

    console.error(
        'WARNING: Could not load official Wordle dictionary from local cache or remote mirrors. ' +
        'Falling back to online dictionary API until restart.'
    );
}

async function isValidWord(word, secretWord) {
    // Always allow the day's official solution even if NYT adds a brand-new word
    if (word === secretWord) return true;

    if (validWords.size > 0) {
        return validWords.has(word);
    }

    // Last-resort emergency fallback if dictionary failed to load at startup
    try {
        const response = await fetchWithTimeout(
            `https://api.dictionaryapi.dev/api/v2/entries/en/${word.toLowerCase()}`,
            5_000
        );
        return response.ok;
    } catch (error) {
        console.error('Emergency dictionary API failed; allowing guess.', error);
        return true;
    }
}

// ---------------------------------------------------------------------------
// Daily NYT Wordle Solution Fetcher (Deduplicated)
// ---------------------------------------------------------------------------

async function getDailyWord() {
    const today = getTodayUTC();
    syncDailyState(today);

    if (dailyWordCache.dateString === today && dailyWordCache.word) {
        return dailyWordCache;
    }

    if (dailyWordPromise) {
        return dailyWordPromise;
    }

    dailyWordPromise = (async () => {
        try {
            const response = await fetchWithTimeout(`https://www.nytimes.com/svc/wordle/v2/${today}.json`);
            if (!response.ok) throw new Error(`HTTP error! status: ${response.status}`);
            const data = await response.json();

            const secretWord = data.solution.toUpperCase();
            const puzzleNumber = typeof data.days_since_launch === 'number'
                ? data.days_since_launch
                : calculatePuzzleNumber(today);

            dailyWordCache = { dateString: today, word: secretWord, puzzleNumber };
            return dailyWordCache;
        } catch (error) {
            console.error('Failed to fetch daily NYT word:', error);
            return {
                dateString: today,
                word: getFallbackWord(today),
                puzzleNumber: calculatePuzzleNumber(today)
            };
        } finally {
            dailyWordPromise = null;
        }
    })();

    return dailyWordPromise;
}

// ---------------------------------------------------------------------------
// Streak & Stats Logic (Personal + Server/Group Streaks)
// ---------------------------------------------------------------------------

function getOrCreateUser(userId, username) {
    if (!state.users[userId]) {
        state.users[userId] = {
            username,
            played: 0,
            won: 0,
            currentStreak: 0,
            bestStreak: 0,
            lastPlayedDate: null,
            lastWonDate: null,
            distribution: [0, 0, 0, 0, 0, 0]
        };
    } else if (username) {
        state.users[userId].username = username;
    }
    return state.users[userId];
}

function getOrCreateGuild(guildId) {
    if (!state.guilds[guildId]) {
        state.guilds[guildId] = {
            currentStreak: 0,
            bestStreak: 0,
            lastActiveDate: null,
            lastChannelId: null,
            memberIds: []
        };
    }
    return state.guilds[guildId];
}

function getEffectiveUserStreak(user, today = getTodayUTC()) {
    if (!user || !user.lastWonDate) return 0;
    const yesterday = getPreviousDateUTC(today);
    return (user.lastWonDate === today || user.lastWonDate === yesterday) ? user.currentStreak : 0;
}

function getEffectiveGuildStreak(guild, today = getTodayUTC()) {
    if (!guild || !guild.lastActiveDate) return 0;
    const yesterday = getPreviousDateUTC(today);
    return (guild.lastActiveDate === today || guild.lastActiveDate === yesterday) ? guild.currentStreak : 0;
}

function recordUserResult(userId, username, dateString, isWin, guessesCount) {
    const user = getOrCreateUser(userId, username);

    // Prevent double-counting the same day or regressing past an already-recorded newer date
    if (user.lastPlayedDate && dateString <= user.lastPlayedDate) {
        return user;
    }

    const yesterday = getPreviousDateUTC(dateString);
    user.played += 1;
    user.lastPlayedDate = dateString;

    if (isWin) {
        user.won += 1;
        if (guessesCount >= 1 && guessesCount <= 6) {
            user.distribution[guessesCount - 1] += 1;
        }
        user.currentStreak = user.lastWonDate === yesterday ? user.currentStreak + 1 : 1;
        user.lastWonDate = dateString;
        user.bestStreak = Math.max(user.bestStreak, user.currentStreak);
    } else {
        user.currentStreak = 0;
    }

    return user;
}

function recordGuildActivity(guildId, channelId, userId, dateString) {
    const guild = getOrCreateGuild(guildId);
    guild.lastChannelId = channelId;

    if (!guild.memberIds.includes(userId)) {
        guild.memberIds.push(userId);
    }

    // Never regress the server streak if a previous day's game finishes after a newer day was already recorded
    if (guild.lastActiveDate && dateString <= guild.lastActiveDate) {
        return { guild, extendedToday: false };
    }

    const yesterday = getPreviousDateUTC(dateString);
    const wasContinuing = guild.lastActiveDate === yesterday;
    guild.currentStreak = wasContinuing ? guild.currentStreak + 1 : 1;
    guild.lastActiveDate = dateString;
    guild.bestStreak = Math.max(guild.bestStreak, guild.currentStreak);

    return { guild, extendedToday: true };
}

function formatWinRate(user) {
    if (!user.played) return '0%';
    return `${Math.round((user.won / user.played) * 100)}%`;
}

function formatDistributionChart(distribution) {
    const maxVal = Math.max(1, ...distribution);
    return distribution
        .map((count, idx) => {
            const barLength = count > 0 ? Math.max(1, Math.round((count / maxVal) * 10)) : 0;
            const bar = barLength > 0 ? '🟩'.repeat(barLength) : '⬛';
            return `\`${idx + 1}\` ${bar} **${count}**`;
        })
        .join('\n');
}

function buildUserStatsEmbed(userId, username) {
    const today = getTodayUTC();
    const user = state.users[userId];

    if (!user || user.played === 0) {
        return {
            title: `Wordle Stats — ${username}`,
            description: 'You have not completed any Wordle games yet. Type `!wordle` in a server channel to play!',
            color: 0x3a3a3c
        };
    }

    const activeStreak = getEffectiveUserStreak(user, today);
    return {
        title: `📊 Wordle Stats — ${user.username}`,
        description:
            `**Played:** ${user.played}  •  **Win %:** ${formatWinRate(user)}\n` +
            `**Current Streak:** 🔥 ${activeStreak}  •  **Best Streak:** 🏆 ${user.bestStreak}\n\n` +
            `**Guess Distribution**\n${formatDistributionChart(user.distribution)}`,
        color: activeStreak > 0 ? 0x538d4e : 0x3a3a3c
    };
}

function buildGuildStreakEmbed(guildId) {
    const today = getTodayUTC();
    const guild = state.guilds[guildId];

    if (!guild || guild.memberIds.length === 0) {
        return {
            title: '🔥 Server Wordle Streaks',
            description: 'No one in this server has completed a Wordle yet! Type `!wordle` to start the server streak.',
            color: 0x3a3a3c
        };
    }

    const activeGuildStreak = getEffectiveGuildStreak(guild, today);
    const playedToday = guild.lastActiveDate === today;

    const topPlayers = guild.memberIds
        .map((id) => state.users[id])
        .filter(Boolean)
        .map((u) => ({
            username: u.username,
            activeStreak: getEffectiveUserStreak(u, today),
            bestStreak: u.bestStreak,
            winRate: formatWinRate(u),
            played: u.played
        }))
        .sort((a, b) =>
            b.activeStreak - a.activeStreak ||
            b.bestStreak - a.bestStreak ||
            b.played - a.played
        )
        .slice(0, 10);

    const statusLine = activeGuildStreak > 0
        ? (playedToday
            ? `🔥 **Server Streak:** **${activeGuildStreak} day${activeGuildStreak === 1 ? '' : 's'}** (safe for today!)`
            : `⏳ **Server Streak:** **${activeGuildStreak} day${activeGuildStreak === 1 ? '' : 's'}** — someone needs to play today to keep it alive!`)
        : '💤 **Server Streak:** **0 days** — complete today\'s `!wordle` to start a new streak!';

    const leaderboardLines = topPlayers.map((p, i) => {
        const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `\`${i + 1}.\``;
        return `${medal} **${p.username}** — 🔥 ${p.activeStreak} (Best: ${p.bestStreak}, ${p.winRate} win)`;
    });

    return {
        title: '🔥 Server Wordle Streaks',
        description:
            `${statusLine}\n` +
            `🏆 **Best Server Streak:** ${guild.bestStreak} day${guild.bestStreak === 1 ? '' : 's'}\n\n` +
            `**Top Player Streaks**\n${leaderboardLines.join('\n')}`,
        color: activeGuildStreak > 0 ? 0xf59e0b : 0x3a3a3c
    };
}

// ---------------------------------------------------------------------------
// Posting Server Summary & Game Finalization
// ---------------------------------------------------------------------------

async function postGuildSummary(api, guildId, channelId, { username, isWin, guessesCount, userStreak, puzzleNumber, dateString, guild, extendedToday }) {
    const serverBoard = state.daily.leaderboards[guildId] ?? [];
    const activeGuildStreak = getEffectiveGuildStreak(guild, dateString);
    const scoreLabel = isWin ? `${guessesCount}/6` : 'X/6';

    const summaryBuffer = await generateMultiplayerImage(serverBoard, {
        puzzleNumber,
        serverStreak: activeGuildStreak
    });

    const streakHeadline = extendedToday && activeGuildStreak > 1
        ? `🔥 Server streak extended to **${activeGuildStreak} days**!`
        : `🔥 Server Streak: **${activeGuildStreak} day${activeGuildStreak === 1 ? '' : 's'}** (Best: ${guild.bestStreak})`;

    const personalStreakLine = userStreak > 0
        ? `Personal Streak: 🔥 **${userStreak}**`
        : 'Personal Streak: 0';

    try {
        await api.channels.createMessage(channelId, {
            embeds: [{
                title: `Wordle #${puzzleNumber} (${dateString})`,
                description:
                    `**${username}** finished with **${scoreLabel}**! (${personalStreakLine})\n` +
                    `${streakHeadline}\n` +
                    `👥 ${serverBoard.length} player${serverBoard.length === 1 ? '' : 's'} finished today`,
                color: isWin ? 0x538d4e : 0x3a3a3c
            }],
            files: [{ name: 'summary.png', data: summaryBuffer }]
        });
    } catch (err) {
        console.error('Failed to post result to server:', err);
    }
}

async function finalizeGame(api, dmChannelId, userId, username, game, { isWin, forfeited }) {
    const gridColours = calculateGridColours(game.guesses, game.word);
    const user = recordUserResult(userId, username, game.dateString, isWin, game.guesses.length);
    const userStreak = getEffectiveUserStreak(user, game.dateString);

    const today = getTodayUTC();
    syncDailyState(today);

    let guildResult = null;
    if (game.dateString === today) {
        state.daily.completedUsers[userId] = {
            username,
            isWin,
            guessesCount: game.guesses.length,
            gridColours
        };
        guildResult = recordGuildActivity(game.originGuildId, game.originChannelId, userId, game.dateString);

        if (!state.daily.leaderboards[game.originGuildId]) {
            state.daily.leaderboards[game.originGuildId] = [];
        }
        state.daily.leaderboards[game.originGuildId].push({
            userId,
            username,
            isWin,
            guessesCount: game.guesses.length,
            streak: userStreak,
            gridColours
        });
    } else {
        // Finished yesterday's game just after UTC midnight: credit yesterday's server streak without blocking today
        recordGuildActivity(game.originGuildId, game.originChannelId, userId, game.dateString);
    }

    await saveState();

    const imageBuffer = await generateDMImage(game.guesses, game.word, game.puzzleNumber);
    let resultText;
    if (forfeited) {
        resultText =
            `🏳️ You forfeited Wordle #${game.puzzleNumber}. The word was **${game.word}**.\n` +
            `Streak reset to **0**  •  🏆 Best: **${user.bestStreak}**  •  Win Rate: **${formatWinRate(user)}**`;
    } else if (isWin) {
        resultText =
            `🎉 Spot on in **${game.guesses.length}/6**! The word was **${game.word}**.\n` +
            `🔥 Streak: **${userStreak}**  •  🏆 Best: **${user.bestStreak}**  •  Win Rate: **${formatWinRate(user)}**`;
    } else {
        resultText =
            `💀 Hard luck! The word was **${game.word}**.\n` +
            `Streak reset to **0**  •  🏆 Best: **${user.bestStreak}**  •  Win Rate: **${formatWinRate(user)}**`;
    }

    await api.channels.createMessage(dmChannelId, {
        content: resultText,
        files: [{ name: 'wordle.png', data: imageBuffer }]
    });

    if (guildResult) {
        await postGuildSummary(api, game.originGuildId, game.originChannelId, {
            username,
            isWin,
            guessesCount: game.guesses.length,
            userStreak,
            puzzleNumber: game.puzzleNumber,
            dateString: game.dateString,
            guild: guildResult.guild,
            extendedToday: guildResult.extendedToday
        });
    }
}

// ---------------------------------------------------------------------------
// Message Handler
// ---------------------------------------------------------------------------

client.on(GatewayDispatchEvents.MessageCreate, async ({ api, data }) => {
    try {
        if (data.author?.bot) return;

        const rawContent = data.content?.trim();
        if (!rawContent) return;

        const content = rawContent.toUpperCase();
        const userId = data.author.id;
        const username = data.author.username;

        // -------------------------------------------------------------------
        // A. COMMANDS (Server or DM)
        // -------------------------------------------------------------------
        if (content === '!WORDLE HELP' || (!data.guild_id && content === '!HELP')) {
            await api.channels.createMessage(data.channel_id, {
                embeds: [{
                    title: '🟩 Wordle Bot Commands',
                    description:
                        '`!wordle` — Start today\'s official NYT Wordle in your DMs\n' +
                        '`!wordle stats` — View your personal stats, streak & guess distribution\n' +
                        '`!wordle streak` — View the server group streak & top player streaks\n' +
                        '`!wordle board` — Show today\'s server leaderboard\n' +
                        '`!wordle share` — Share your completed result to another server\n' +
                        '`!quit` *(in DMs)* — Cancel or forfeit your active game',
                    color: 0x538d4e
                }],
                ...(data.guild_id ? { message_reference: { message_id: data.id } } : {})
            });
            return;
        }

        if (content === '!WORDLE STATS' || content === '!STATS') {
            await api.channels.createMessage(data.channel_id, {
                embeds: [buildUserStatsEmbed(userId, username)],
                ...(data.guild_id ? { message_reference: { message_id: data.id } } : {})
            });
            return;
        }

        if (data.guild_id && (content === '!WORDLE STREAK' || content === '!STREAK' || content === '!WORDLE STREAKS')) {
            await api.channels.createMessage(data.channel_id, {
                embeds: [buildGuildStreakEmbed(data.guild_id)],
                message_reference: { message_id: data.id }
            });
            return;
        }

        if (data.guild_id && (content === '!WORDLE BOARD' || content === '!WORDLE TODAY')) {
            const daily = await getDailyWord();
            const serverBoard = state.daily.leaderboards[data.guild_id] ?? [];

            if (serverBoard.length === 0) {
                await api.channels.createMessage(data.channel_id, {
                    content: `No one has completed Wordle #${daily.puzzleNumber} in this server yet! Type \`!wordle\` to be the first.`,
                    message_reference: { message_id: data.id }
                });
                return;
            }

            const guild = getOrCreateGuild(data.guild_id);
            const activeGuildStreak = getEffectiveGuildStreak(guild, daily.dateString);
            const summaryBuffer = await generateMultiplayerImage(serverBoard, {
                puzzleNumber: daily.puzzleNumber,
                serverStreak: activeGuildStreak
            });

            await api.channels.createMessage(data.channel_id, {
                embeds: [{
                    title: `Wordle #${daily.puzzleNumber} — Today's Board`,
                    description:
                        `🔥 Server Streak: **${activeGuildStreak} day${activeGuildStreak === 1 ? '' : 's'}** (Best: ${guild.bestStreak})\n` +
                        `👥 ${serverBoard.length} player${serverBoard.length === 1 ? '' : 's'} finished today`,
                    color: 0x538d4e
                }],
                files: [{ name: 'summary.png', data: summaryBuffer }],
                message_reference: { message_id: data.id }
            });
            return;
        }

        if (data.guild_id && content === '!WORDLE SHARE') {
            const daily = await getDailyWord();
            const completed = state.daily.completedUsers[userId];

            if (!completed) {
                await api.channels.createMessage(data.channel_id, {
                    content: "You haven't completed today's Wordle yet! Type `!wordle` to play.",
                    message_reference: { message_id: data.id }
                });
                return;
            }

            if (!state.daily.leaderboards[data.guild_id]) {
                state.daily.leaderboards[data.guild_id] = [];
            }

            const serverBoard = state.daily.leaderboards[data.guild_id];
            if (serverBoard.some((p) => p.userId === userId)) {
                await api.channels.createMessage(data.channel_id, {
                    content: "Your result is already on this server's board for today! Use `!wordle board` to view it.",
                    message_reference: { message_id: data.id }
                });
                return;
            }

            const user = getOrCreateUser(userId, username);
            const userStreak = getEffectiveUserStreak(user, daily.dateString);
            const { guild, extendedToday } = recordGuildActivity(data.guild_id, data.channel_id, userId, daily.dateString);

            serverBoard.push({
                userId,
                username,
                isWin: completed.isWin,
                guessesCount: completed.guessesCount,
                streak: userStreak,
                gridColours: completed.gridColours
            });
            await saveState();

            await postGuildSummary(api, data.guild_id, data.channel_id, {
                username,
                isWin: completed.isWin,
                guessesCount: completed.guessesCount,
                userStreak,
                puzzleNumber: daily.puzzleNumber,
                dateString: daily.dateString,
                guild,
                extendedToday
            });
            return;
        }

        if (content === '!WORDLE' && !data.guild_id) {
            await api.channels.createMessage(data.channel_id, {
                content: "Start today's game from a server channel with `!wordle` so your score counts toward your server's board and streak!"
            });
            return;
        }

        // -------------------------------------------------------------------
        // B. START GAME (!wordle in a server channel)
        // -------------------------------------------------------------------
        if (content === '!WORDLE' && data.guild_id) {
            const daily = await getDailyWord();

            if (activeGames.has(userId)) {
                const current = activeGames.get(userId);
                await api.channels.createMessage(data.channel_id, {
                    content: `You already have Wordle #${current.puzzleNumber} in progress in your DMs (${current.guesses.length}/6 guesses used)!`,
                    message_reference: { message_id: data.id }
                });
                return;
            }

            if (state.daily.completedUsers[userId]) {
                const alreadyInGuild = (state.daily.leaderboards[data.guild_id] ?? []).some((p) => p.userId === userId);
                const hint = alreadyInGuild
                    ? 'Come back tomorrow! (Use `!wordle stats` or `!wordle streak` to check your streaks.)'
                    : 'Use `!wordle share` if you want to post your spoiler-free score to this server!';

                await api.channels.createMessage(data.channel_id, {
                    content: `You have already completed today's Wordle #${daily.puzzleNumber}! ${hint}`,
                    message_reference: { message_id: data.id }
                });
                return;
            }

            activeGames.set(userId, {
                word: daily.word,
                dateString: daily.dateString,
                puzzleNumber: daily.puzzleNumber,
                guesses: [],
                originChannelId: data.channel_id,
                originGuildId: data.guild_id
            });

            try {
                const dmChannel = await api.users.createDM(userId);
                await api.channels.createMessage(dmChannel.id, {
                    content:
                        `🟩 **Wordle #${daily.puzzleNumber} Started!**\n` +
                        `Reply here with your first 5-letter guess. (Type \`!quit\` to cancel/forfeit.)`
                });

                await api.channels.createMessage(data.channel_id, {
                    content: `I've sent you a DM to start today's official Wordle #${daily.puzzleNumber}!`,
                    message_reference: { message_id: data.id }
                });
            } catch (err) {
                activeGames.delete(userId);
                await api.channels.createMessage(data.channel_id, {
                    content: "I couldn't DM you. Please check your privacy settings.",
                    message_reference: { message_id: data.id }
                });
            }
            return;
        }

        // -------------------------------------------------------------------
        // C. DM GAMEPLAY
        // -------------------------------------------------------------------
        if (!data.guild_id && activeGames.has(userId)) {
            if (processingUsers.has(userId)) return;
            processingUsers.add(userId);

            try {
                const game = activeGames.get(userId);
                if (!game) return;

                // Handle !quit / !forfeit
                if (content === '!QUIT' || content === '!FORFEIT') {
                    activeGames.delete(userId);

                    if (game.guesses.length === 0) {
                        await api.channels.createMessage(data.channel_id, {
                            content: "Game cancelled. You haven't used any guesses, so you can restart with `!wordle` anytime today."
                        });
                        return;
                    }

                    // Forfeiting mid-game counts as a loss so players can't restart after peeking clues
                    await finalizeGame(api, data.channel_id, userId, username, game, {
                        isWin: false,
                        forfeited: true
                    });
                    return;
                }

                // Ignore unrelated bang commands in DMs
                if (content.startsWith('!')) return;

                if (content.length !== 5 || !/^[A-Z]{5}$/.test(content)) {
                    await api.channels.createMessage(data.channel_id, {
                        content: 'Please guess a valid **5-letter** word (A–Z only).'
                    });
                    return;
                }

                if (game.guesses.includes(content)) {
                    await api.channels.createMessage(data.channel_id, {
                        content: `You already guessed **${content}**! Try a different word.`
                    });
                    return;
                }

                const isRealWord = await isValidWord(content, game.word);
                if (!isRealWord) {
                    await api.channels.createMessage(data.channel_id, {
                        content: `**${content}** is not in the official Wordle word list. Please try another word.`
                    });
                    return;
                }

                if (game.guesses.length >= 6) return;
                game.guesses.push(content);

                const isWin = content === game.word;
                const isGameOver = isWin || game.guesses.length >= 6;

                if (isGameOver) {
                    activeGames.delete(userId);
                    await finalizeGame(api, data.channel_id, userId, username, game, {
                        isWin,
                        forfeited: false
                    });
                } else {
                    const imageBuffer = await generateDMImage(game.guesses, game.word, game.puzzleNumber);
                    await api.channels.createMessage(data.channel_id, {
                        content: `Guess ${game.guesses.length}/6:`,
                        files: [{ name: 'wordle.png', data: imageBuffer }]
                    });
                }
            } finally {
                processingUsers.delete(userId);
            }
        }
    } catch (err) {
        console.error('Error handling MessageCreate event:', err);
    }
});

client.on(GatewayDispatchEvents.GuildCreate, ({ data }) => {
    activeCommunities.add(data.id);
    updateStatsFile();
});

client.on(GatewayDispatchEvents.GuildDelete, ({ data }) => {
    activeCommunities.delete(data.id);
    updateStatsFile();
});

client.on(GatewayDispatchEvents.Ready, ({ data }) => {
    console.log(`Wordle bot is online as @${data.user.username}`);
});

// ---------------------------------------------------------------------------
// Wordle Evaluation & Canvas Rendering
// ---------------------------------------------------------------------------

function calculateGridColours(guesses, secretWord) {
    const grid = [];
    for (let row = 0; row < 6; row++) {
        const guess = guesses[row];
        if (!guess) {
            grid.push(Array(5).fill('EMPTY'));
            continue;
        }

        const colours = Array(5).fill('GREY');
        const guessArr = guess.split('');
        const secretArr = secretWord.split('');

        for (let i = 0; i < 5; i++) {
            if (guessArr[i] === secretArr[i]) {
                colours[i] = 'GREEN';
                secretArr[i] = null;
                guessArr[i] = null;
            }
        }
        for (let i = 0; i < 5; i++) {
            if (guessArr[i]) {
                const idx = secretArr.indexOf(guessArr[i]);
                if (idx !== -1) {
                    colours[i] = 'YELLOW';
                    secretArr[idx] = null;
                }
            }
        }
        grid.push(colours);
    }
    return grid;
}

// Compatible across both node-canvas v2 and v3
function drawRoundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
}

async function generateDMImage(guesses, secretWord, puzzleNumber) {
    const width = 360;
    const headerHeight = 40;
    const height = 605 + headerHeight;
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = COLOURS.EMPTY;
    ctx.fillRect(0, 0, width, height);

    // Header
    ctx.fillStyle = COLOURS.TEXT;
    ctx.font = 'bold 18px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`WORDLE #${puzzleNumber}`, width / 2, 22);

    ctx.strokeStyle = COLOURS.OUTLINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(16, headerHeight);
    ctx.lineTo(width - 16, headerHeight);
    ctx.stroke();

    const gridColours = calculateGridColours(guesses, secretWord);
    const boxSize = 62;
    const gap = 8;
    const startX = (width - (5 * boxSize + 4 * gap)) / 2;
    const startY = headerHeight + 14;

    ctx.font = 'bold 34px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let row = 0; row < 6; row++) {
        for (let col = 0; col < 5; col++) {
            const x = startX + col * (boxSize + gap);
            const y = startY + row * (boxSize + gap);
            const status = gridColours[row][col];

            drawRoundedRect(ctx, x, y, boxSize, boxSize, 4);
            if (status === 'EMPTY') {
                ctx.strokeStyle = COLOURS.OUTLINE;
                ctx.lineWidth = 2;
                ctx.stroke();
            } else {
                ctx.fillStyle = COLOURS[status];
                ctx.fill();
                ctx.fillStyle = COLOURS.TEXT;
                ctx.fillText(guesses[row][col], x + boxSize / 2, y + boxSize / 2 + 2);
            }
        }
    }

    const keyStatus = new Map();
    for (let row = 0; row < guesses.length; row++) {
        const guess = guesses[row];
        for (let col = 0; col < 5; col++) {
            const letter = guess[col];
            const status = gridColours[row][col];
            const current = keyStatus.get(letter);

            if (status === 'GREEN') keyStatus.set(letter, 'GREEN');
            else if (status === 'YELLOW' && current !== 'GREEN') keyStatus.set(letter, 'YELLOW');
            else if (status === 'GREY' && current !== 'GREEN' && current !== 'YELLOW') keyStatus.set(letter, 'GREY');
        }
    }

    const rows = ['QWERTYUIOP', 'ASDFGHJKL', 'ZXCVBNM'];
    const keyW = 28;
    const keyH = 40;
    const keyGap = 6;
    let keyY = startY + 6 * (boxSize + gap) + 18;

    ctx.font = 'bold 16px sans-serif';

    for (const rowStr of rows) {
        let keyX = (width - (rowStr.length * (keyW + keyGap) - keyGap)) / 2;
        for (const char of rowStr) {
            const status = keyStatus.get(char);
            ctx.fillStyle = status ? COLOURS[status] : COLOURS.KEY_AVAIL;

            drawRoundedRect(ctx, keyX, keyY, keyW, keyH, 4);
            ctx.fill();

            ctx.fillStyle = COLOURS.TEXT;
            ctx.fillText(char, keyX + keyW / 2, keyY + keyH / 2 + 1);

            keyX += keyW + keyGap;
        }
        keyY += keyH + keyGap;
    }

    return canvas.toBuffer('image/png');
}

async function generateMultiplayerImage(players, { puzzleNumber, serverStreak = 0 } = {}) {
    // Sort: wins in fewest guesses first, losses last
    const sortedPlayers = [...players].sort((a, b) => {
        const scoreA = a.isWin ? a.guessesCount : 7;
        const scoreB = b.isWin ? b.guessesCount : 7;
        return scoreA - scoreB;
    });

    const boxSize = 20;
    const gap = 4;
    const gridW = 5 * boxSize + 4 * gap; // 116px
    const gridH = 6 * boxSize + 5 * gap; // 140px
    const cardPadX = 16;
    const cardW = gridW + cardPadX * 2;  // 148px
    const cardH = gridH + 58;            // 198px
    const cardGap = 14;
    const outerPad = 18;
    const headerH = 46;

    const maxCols = 4;
    const cols = Math.min(maxCols, Math.max(1, sortedPlayers.length));
    const rows = Math.max(1, Math.ceil(sortedPlayers.length / maxCols));

    const width = Math.max(360, outerPad * 2 + cols * cardW + (cols - 1) * cardGap);
    const height = headerH + outerPad + rows * cardH + (rows - 1) * cardGap + outerPad;

    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = COLOURS.EMPTY;
    ctx.fillRect(0, 0, width, height);

    // Header bar (ASCII text avoids missing emoji glyphs on headless Linux servers)
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = COLOURS.TEXT;
    ctx.font = 'bold 16px sans-serif';
    const headerText = serverStreak > 0
        ? `WORDLE #${puzzleNumber}  |  SERVER STREAK: ${serverStreak}D`
        : `WORDLE #${puzzleNumber}`;
    ctx.fillText(headerText, width / 2, headerH / 2 + 2);

    ctx.strokeStyle = COLOURS.OUTLINE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(outerPad, headerH);
    ctx.lineTo(width - outerPad, headerH);
    ctx.stroke();

    const gridRowOffsetX = (width - (cols * cardW + (cols - 1) * cardGap)) / 2;

    sortedPlayers.forEach((player, index) => {
        const colIndex = index % maxCols;
        const rowIndex = Math.floor(index / maxCols);
        const cardX = gridRowOffsetX + colIndex * (cardW + cardGap);
        const cardY = headerH + outerPad + rowIndex * (cardH + cardGap);
        const centerX = cardX + cardW / 2;

        // Subtle card background
        drawRoundedRect(ctx, cardX, cardY, cardW, cardH, 8);
        ctx.fillStyle = COLOURS.SURFACE;
        ctx.fill();

        // Player name
        ctx.fillStyle = COLOURS.TEXT;
        ctx.font = 'bold 14px sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const displayName = player.username.length > 12
            ? `${player.username.substring(0, 10)}..`
            : player.username;
        ctx.fillText(displayName, centerX, cardY + 18);

        // Score & personal streak subtitle
        const scoreStr = player.isWin ? `${player.guessesCount}/6` : 'X/6';
        const streakStr = player.streak > 0 ? `  |  ${player.streak}d` : '';
        ctx.fillStyle = player.isWin ? COLOURS.GREEN : COLOURS.MUTED;
        ctx.font = 'bold 12px sans-serif';
        ctx.fillText(`${scoreStr}${streakStr}`, centerX, cardY + 36);

        // Mini spoiler-free grid
        const gridStartX = cardX + cardPadX;
        const gridStartY = cardY + 48;

        for (let row = 0; row < 6; row++) {
            for (let col = 0; col < 5; col++) {
                const x = gridStartX + col * (boxSize + gap);
                const y = gridStartY + row * (boxSize + gap);
                const status = player.gridColours[row][col];

                drawRoundedRect(ctx, x, y, boxSize, boxSize, 3);
                if (status === 'EMPTY') {
                    ctx.strokeStyle = COLOURS.OUTLINE;
                    ctx.lineWidth = 1.5;
                    ctx.stroke();
                } else {
                    ctx.fillStyle = COLOURS[status];
                    ctx.fill();
                }
            }
        }
    });

    return canvas.toBuffer('image/png');
}

// ---------------------------------------------------------------------------
// Startup & Graceful Shutdown
// ---------------------------------------------------------------------------

async function shutdown(signal) {
    console.log(`Received ${signal}, flushing state and shutting down...`);
    await saveQueue;
    process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function start() {
    await loadState();
    await loadDictionary();
    await getDailyWord();
    await gateway.connect();
}

start().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
});
