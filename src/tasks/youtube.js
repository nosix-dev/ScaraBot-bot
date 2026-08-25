const { EmbedBuilder } = require('discord.js');
const fs = require('fs');
const path = require('path');
const { store, persist } = require('../core/data');

// ────────────────────────────────────────────────
// Verrou mono-instance
// Empêche deux process Node (ex: ancien + nouveau après
// un restart mal terminé côté hébergeur) de faire tourner
// le checker YouTube en parallèle, ce qui provoque des
// notifications en double.
// ────────────────────────────────────────────────
const LOCK_PATH = path.join(__dirname, '..', 'data', 'youtube_checker.lock');
const LOCK_STALE_MS = 5 * 60 * 1000; // un verrou plus vieux que 5 min est considéré abandonné
let heartbeatInterval = null;

function pidEstVivant(pid) {
    try {
        process.kill(pid, 0); // n'envoie rien, teste juste l'existence du process
        return true;
    } catch (e) {
        return e.code === 'EPERM'; // existe mais pas les droits → considéré vivant
    }
}

function acquireYoutubeLock() {
    try {
        if (fs.existsSync(LOCK_PATH)) {
            const raw = fs.readFileSync(LOCK_PATH, 'utf8');
            const data = JSON.parse(raw || '{}');
            const age = Date.now() - (data.updatedAt || 0);
            const autreVivant = data.pid && data.pid !== process.pid && pidEstVivant(data.pid);

            if (autreVivant && age < LOCK_STALE_MS) {
                console.warn(`[YouTube] Un autre process (PID ${data.pid}) semble déjà gérer le checker YouTube. Démarrage annulé pour éviter les doublons.`);
                return false;
            }
            if (autreVivant) {
                console.warn(`[YouTube] Verrou détenu par PID ${data.pid} mais périmé (>${LOCK_STALE_MS / 60000} min) — reprise du verrou.`);
            }
        }
    } catch (e) {
        console.error('[YouTube] Erreur lecture du verrou, on continue quand même :', e.message);
    }

    try {
        fs.mkdirSync(path.dirname(LOCK_PATH), { recursive: true });
        fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, updatedAt: Date.now() }), 'utf8');
    } catch (e) {
        console.error('[YouTube] Impossible d\'écrire le verrou :', e.message);
    }

    // Heartbeat : rafraîchit le verrou pour qu'il ne soit jamais vu comme périmé
    // tant que ce process est vivant.
    heartbeatInterval = setInterval(() => {
        try {
            fs.writeFileSync(LOCK_PATH, JSON.stringify({ pid: process.pid, updatedAt: Date.now() }), 'utf8');
        } catch (e) {
            console.error('[YouTube] Erreur heartbeat verrou :', e.message);
        }
    }, 60000);
    if (heartbeatInterval.unref) heartbeatInterval.unref();

    const liberer = () => {
        try {
            const raw = fs.readFileSync(LOCK_PATH, 'utf8');
            const data = JSON.parse(raw || '{}');
            if (data.pid === process.pid) fs.unlinkSync(LOCK_PATH);
        } catch {}
    };
    process.on('exit', liberer);
    process.on('SIGINT', () => { liberer(); process.exit(); });
    process.on('SIGTERM', () => { liberer(); process.exit(); });

    return true;
}

// ────────────────────────────────────────────────
// Résolution de l'ID de chaîne YouTube depuis une URL
// (channel/UC..., @handle, /c/, /user/, watch?v=, /shorts/, youtu.be)
// ────────────────────────────────────────────────
async function resolveYtChannelId(rawUrl) {
    let url = rawUrl.trim();

    const shortMatch = url.match(/(?:https?:\/\/)?(?:www\.)?youtu\.be\/([a-zA-Z0-9_-]{11})/i);
    if (shortMatch) url = `https://www.youtube.com/watch?v=${shortMatch[1]}`;

    const watchMatch = url.match(/(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})/i);
    if (watchMatch) url = `https://www.youtube.com/watch?v=${watchMatch[1]}`;

    const shortsMatch = url.match(/(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/i);
    if (shortsMatch) url = `https://www.youtube.com/watch?v=${shortsMatch[1]}`;

    const channelMatch = url.match(/(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/channel\/(UC[a-zA-Z0-9_-]{22})/i);
    if (channelMatch) return channelMatch[1];

    const handleMatch = url.match(/(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/@([a-zA-Z0-9_.-]+)/i);
    const userMatch = url.match(/(?:https?:\/\/)?(?:www\.|m\.)?youtube\.com\/(?:c|user)\/([a-zA-Z0-9_.-]+)/i);
    const handle = handleMatch ? handleMatch[1] : (userMatch ? userMatch[1] : null);
    if (handle) url = `https://www.youtube.com/@${handle}`;

    if (!url.startsWith('http')) url = `https://${url}`;

    const attempts = [url, `${url}?pbj=1`];
    for (const attemptUrl of attempts) {
        try {
            const res = await fetch(attemptUrl, {
                headers: {
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
                    'Accept-Language': 'fr-FR,fr;q=0.9',
                    'x-youtube-client-name': '1',
                    'x-youtube-client-version': '2.20201021.03.00',
                },
            });
            if (!res.ok) continue;
            const text = await res.text();

            if (attemptUrl.endsWith('?pbj=1')) {
                const m1 = text.match(/"browse_id":"(UC[a-zA-Z0-9_-]{22})"/) || text.match(/"browseId":"(UC[a-zA-Z0-9_-]{22})"/);
                if (m1) return m1[1];
            }
            const m2 = text.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/) || text.match(/"externalId":"(UC[a-zA-Z0-9_-]{22})"/);
            if (m2) return m2[1];
        } catch (e) {
            console.error('Erreur scrape YT:', e.message);
        }
    }
    return null;
}

// ────────────────────────────────────────────────
// Récupération de la dernière vidéo via le flux RSS
// ────────────────────────────────────────────────
async function fetchLatestVideo(channelId) {
    const feedUrl = `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`;
    try {
        const res = await fetch(feedUrl, { signal: AbortSignal.timeout(18000) });
        if (!res.ok) return null;
        const xml = await res.text();

        const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/);
        if (!entryMatch) return null;
        const entry = entryMatch[1];

        const videoId = (entry.match(/<yt:videoId>(.*?)<\/yt:videoId>/) || [])[1] || '';
        const title = (entry.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || 'Sans titre';
        const link = (entry.match(/<link rel="alternate" href="(.*?)"/) || [])[1] || `https://www.youtube.com/watch?v=${videoId}`;
        const author = (entry.match(/<name>([\s\S]*?)<\/name>/) || [])[1] || 'Chaîne inconnue';
        const published = (entry.match(/<published>(.*?)<\/published>/) || [])[1] || null;

        return {
            id: videoId,
            title: title.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'),
            url: link,
            author: author.replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"'),
            thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
            publishedAt: published ? Date.parse(published) : null,
        };
    } catch (e) {
        console.error(`Erreur fetch RSS YouTube (${channelId}):`, e.message);
        return null;
    }
}

// ────────────────────────────────────────────────
// Détection d'un live en cours sur la chaîne
// Scrape https://www.youtube.com/channel/{id}/live
// Retourne { id, title, url, author, thumbnail } si la chaîne est en direct,
// null sinon (stream planifié non commencé inclus, ou faux positif détecté → on ignore).
//
// IMPORTANT : on ne se fie plus à un simple "isLive":true trouvé n'importe où
// dans le HTML, car la page /live contient aussi des vidéos/lives RECOMMANDÉS
// d'autres chaînes (sidebar, "vous pourriez aimer") qui matchent ce pattern.
// On extrait le bloc "videoDetails" (spécifique à la vidéo actuellement
// affichée sur la page) et on vérifie que son channelId correspond bien
// à la chaîne demandée avant de considérer que c'est un vrai live.
// ────────────────────────────────────────────────
async function fetchCurrentLive(channelId) {
    const liveUrl = `https://www.youtube.com/channel/${channelId}/live`;
    try {
        const res = await fetch(liveUrl, {
            redirect: 'follow',
            signal: AbortSignal.timeout(20000),
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
                'Accept-Language': 'fr-FR,fr;q=0.9',
            },
        });
        if (!res.ok) return null;
        const html = await res.text();

        // Extrait le bloc videoDetails, propre à la vidéo réellement affichée
        // sur cette page (contient videoId, channelId, isLive, author, title).
        const videoDetailsMatch = html.match(/"videoDetails":\{[^}]*\}/);
        if (!videoDetailsMatch) return null;
        const vd = videoDetailsMatch[0];

        // Vérifie que le channelId de la vidéo correspond bien à la chaîne demandée.
        // Sans cette vérification, on peut remonter un live recommandé d'une
        // chaîne totalement différente.
        const vdChannelIdMatch = vd.match(/"channelId":"(UC[a-zA-Z0-9_-]{22})"/);
        if (!vdChannelIdMatch || vdChannelIdMatch[1] !== channelId) return null;

        // Vérifie que cette vidéo est bien EN DIRECT actuellement.
        const isLiveMatch = vd.match(/"isLive":(true|false)/);
        if (!isLiveMatch || isLiveMatch[1] !== 'true') return null;

        const videoIdMatch = vd.match(/"videoId":"([a-zA-Z0-9_-]{11})"/);
        const videoId = videoIdMatch ? videoIdMatch[1] : null;
        if (!videoId) return null;

        const titleMatch = vd.match(/"title":"((?:[^"\\]|\\.)*)"/);
        const rawTitle = titleMatch ? titleMatch[1] : 'Live en cours';
        const title = rawTitle
            .replace(/\\u0026/g, '&')
            .replace(/\\"/g, '"')
            .replace(/\\'/g, "'")
            .trim();

        const authorMatch = vd.match(/"author":"((?:[^"\\]|\\.)*)"/);
        const author = authorMatch
            ? authorMatch[1].replace(/\\u0026/g, '&').replace(/\\"/g, '"').replace(/\\'/g, "'")
            : 'Chaîne inconnue';

        return {
            id: videoId,
            title,
            url: `https://www.youtube.com/watch?v=${videoId}`,
            author,
            thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
            isLive: true,
        };
    } catch (e) {
        console.error(`Erreur fetch live YouTube (${channelId}):`, e.message);
        return null;
    }
}

// Cache mémoire anti-doublon (en plus de la sauvegarde JSON)
const sentIds = new Set();

// Verrou anti-chevauchement : évite que deux exécutions se marchent dessus
let isChecking = false;

// Verrou anti-démarrage multiple : évite que startYoutubeChecker() soit lancé
// plusieurs fois (ex: client.on('ready') qui se redéclenche après reconnexion)
let intervalStarted = false;

// Combien d'IDs vidéo récents on garde en historique par notif,
// pour ne pas dépendre d'un seul lastVideoId (plus robuste en cas
// d'écriture concurrente entre deux process).
const HISTORIQUE_MAX = 5;

function marquerVideoEnvoyee(notif, videoId) {
    if (!Array.isArray(notif.recentVideoIds)) {
        notif.recentVideoIds = notif.lastVideoId ? [notif.lastVideoId] : [];
    }
    if (!notif.recentVideoIds.includes(videoId)) {
        notif.recentVideoIds.push(videoId);
        if (notif.recentVideoIds.length > HISTORIQUE_MAX) {
            notif.recentVideoIds = notif.recentVideoIds.slice(-HISTORIQUE_MAX);
        }
    }
    notif.lastVideoId = videoId; // conservé pour compat/affichage
}

function videoDejaEnvoyee(notif, videoId) {
    if (Array.isArray(notif.recentVideoIds) && notif.recentVideoIds.includes(videoId)) return true;
    return notif.lastVideoId === videoId;
}

// ────────────────────────────────────────────────
// Nettoyage des doublons dans store.ytNotifs
// (plusieurs entrées avec le même channelId Discord + même ytChannelId)
// ────────────────────────────────────────────────
function dedupeYtNotifs() {
    let changed = false;

    for (const [guildId, notifs] of Object.entries(store.ytNotifs || {})) {
        if (!Array.isArray(notifs)) continue;

        const seen = new Set();
        const cleaned = [];

        for (const notif of notifs) {
            const dupKey = `${notif.ytChannelId || notif.url}_${notif.channelId}`;
            if (seen.has(dupKey)) {
                changed = true;
                continue; // entrée en double, on la retire
            }
            seen.add(dupKey);
            cleaned.push(notif);
        }

        if (cleaned.length !== notifs.length) {
            store.ytNotifs[guildId] = cleaned;
        }
    }

    if (changed) {
        persist('ytNotifs');
        console.log('[YouTube] Doublons supprimés de store.ytNotifs');
    }
}

// ────────────────────────────────────────────────
// Vérification et envoi des notifications
// ────────────────────────────────────────────────
async function checkYoutubeNotifications(client) {
    if (isChecking) return; // un check est déjà en cours → on skip celui-ci
    isChecking = true;
    try {
        await runCheck(client);
    } finally {
        isChecking = false;
    }
}

async function runCheck(client) {
    dedupeYtNotifs();

    for (const [guildId, notifs] of Object.entries(store.ytNotifs)) {
        if (!Array.isArray(notifs)) continue;
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        let modified = false;

        const seen = new Set();
        for (const notif of notifs) {
            const dupKey = `${notif.ytChannelId}_${notif.channelId}`;
            if (seen.has(dupKey)) continue;
            seen.add(dupKey);

            try {
                if (!notif.ytChannelId) continue; // ancienne entrée pas encore résolue

                const discordCh = guild.channels.cache.get(notif.channelId);
                if (!discordCh) continue;

                // ── 1. Vérification des LIVES en cours ──────────────────
                const live = await fetchCurrentLive(notif.ytChannelId);
                if (live && live.id) {
                    const liveCacheKey = `live_${guildId}_${notif.ytChannelId}_${live.id}`;
                    const alreadySentLive = sentIds.has(liveCacheKey) || notif.lastLiveId === live.id;

                    if (!alreadySentLive) {
                        sentIds.add(liveCacheKey);
                        notif.lastLiveId = live.id;
                        modified = true;
                        persist('ytNotifs');

                        const liveEmbed = new EmbedBuilder()
                            .setTitle(`🔴 ${live.title}`)
                            .setURL(live.url)
                            .setColor(0xFF4949)
                            .setDescription(`**${live.author}** est en direct maintenant !`)
                            .setImage(live.thumbnail)
                            .setFooter({ text: 'YouTube • Live en cours' })
                            .setTimestamp();

                        await discordCh.send({
                            content: `🔴 **${live.author} est en LIVE !**`,
                            embeds: [liveEmbed],
                        });
                    }
                }

                // ── 2. Vérification des VIDÉOS (RSS) ────────────────────
                // On relit toujours l'état le plus frais depuis le disque
                // juste avant de décider d'envoyer, pour limiter la fenêtre
                // de race condition si un autre process a écrit entre-temps.
                const notifFrais = (store.ytNotifs[guildId] || []).find(
                    n => n.ytChannelId === notif.ytChannelId && n.channelId === notif.channelId
                ) || notif;

                const latest = await fetchLatestVideo(notif.ytChannelId);
                if (!latest || !latest.id) continue;

                const cacheKey = `${guildId}_${notif.ytChannelId}_${latest.id}`;
                if (videoDejaEnvoyee(notifFrais, latest.id) || sentIds.has(cacheKey)) continue;

                // On marque comme envoyé et on persiste AVANT le send,
                // pour qu'un check concurrent (autre process) ne double-poste pas.
                sentIds.add(cacheKey);
                marquerVideoEnvoyee(notif, latest.id);
                modified = true;
                persist('ytNotifs');

                const embed = new EmbedBuilder()
                    .setTitle(latest.title)
                    .setURL(latest.url)
                    .setColor(0xFC964B)
                    .setDescription(`**${latest.author}** vient de publier une nouvelle vidéo !`)
                    .setImage(latest.thumbnail)
                    .setFooter({ text: 'YouTube • Nouvelle vidéo' })
                    .setTimestamp();

                await discordCh.send({
                    content: `🔔 **Nouvelle vidéo de ${latest.author} !**`,
                    embeds: [embed],
                });
            } catch (e) {
                console.error(`Erreur YT notif (${notif.ytChannelId}):`, e.message);
            }
        }

        if (modified) persist('ytNotifs');
    }
}

// ────────────────────────────────────────────────
// Démarrage protégé : à appeler UNE SEULE FOIS au boot du bot
// (ex: dans un client.once('ready', ...), pas client.on)
// ────────────────────────────────────────────────
function startYoutubeChecker(client, intervalMs = 60000) {
    if (intervalStarted) {
        console.warn('[YouTube] startYoutubeChecker() déjà appelé, appel ignoré.');
        return;
    }

    if (!acquireYoutubeLock()) {
        // Un autre process gère déjà le checker : on ne démarre pas de
        // deuxième boucle pour éviter les notifications en double.
        return;
    }

    intervalStarted = true;

    dedupeYtNotifs();

    setInterval(() => {
        if (!client.isReady()) return;
        checkYoutubeNotifications(client).catch(e => console.error('[YouTube] Erreur boucle:', e.message));
    }, intervalMs);
}

module.exports = { resolveYtChannelId, fetchLatestVideo, fetchCurrentLive, checkYoutubeNotifications, startYoutubeChecker, dedupeYtNotifs };