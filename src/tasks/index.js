const { EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { store, persist } = require('../core/data');
const { getGuildBucket, getGuildConfig } = require('../core/config');
const { startYoutubeChecker } = require('./youtube');
const { startTwitchPolling } = require('./twitch');
const { startMedalChecker } = require('./medal');

const BLOG_CHECK_INTERVAL_MS = 60 * 1000; // 1 minute
const SCHEDULED_CHECK_INTERVAL_MS = 30 * 1000; // 30 secondes
const PURGE_TEMP_CHECK_INTERVAL_MS = 15 * 1000; // 15 secondes (assez fin pour l'unité "Secondes")
const QUATORZE_JOURS_MS = 14 * 24 * 60 * 60 * 1000; // limite Discord pour le bulkDelete

// ════════════════════════════════════════════════
// BLOG (RSS)
// ════════════════════════════════════════════════

function stripCdata(str) {
    if (!str) return str;
    const m = str.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
    return m ? m[1] : str;
}

function decodeHtmlEntities(str) {
    if (!str) return str;
    return str
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

// Essaie de trouver un flux RSS/Atom à partir d'une URL de blog "classique"
async function resolveFeedUrl(url) {
    if (/\/(feed|rss|atom)(\.xml)?\/?$/i.test(url) || url.includes('feed=rss')) return url;
    if (/\/feeds\/posts\//i.test(url)) return url;

    try {
        const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) return url;
        const html = await res.text();

        // Récupère TOUS les liens de flux (Blogger expose posts ET comments)
        const linkTags = html.match(/<link[^>]+type=["'](?:application\/rss\+xml|application\/atom\+xml)["'][^>]*>/gi) || [];
        const hrefs = linkTags
            .map(tag => tag.match(/href=["']([^"']+)["']/i)?.[1])
            .filter(Boolean);

        // Ignore les flux de commentaires, préfère un flux "posts"
        const postsHref = hrefs.find(h => /\/posts\//i.test(h) && !/comments/i.test(h))
            || hrefs.find(h => !/comments/i.test(h))
            || hrefs[0];

        if (postsHref) {
            try {
                return new URL(postsHref, url).toString();
            } catch {
                return postsHref;
            }
        }
    } catch (e) {
        console.error(`[Blog] Erreur résolution flux pour ${url}:`, e.message);
    }

    return url.replace(/\/$/, '') + '/feed';
}

// Extrait une image depuis <enclosure>, <media:content>, ou og:image de la page de l'article
async function extractArticleImage(itemXml, articleUrl) {
    const enclosureMatch = itemXml.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]*>/i);
    if (enclosureMatch) return enclosureMatch[1];

    const mediaMatch = itemXml.match(/<media:content[^>]+url=["']([^"']+)["'][^>]*>/i);
    if (mediaMatch) return mediaMatch[1];

    const imgInDesc = itemXml.match(/<img[^>]+src=["']([^"']+)["']/i);
    if (imgInDesc) return imgInDesc[1];

    if (!articleUrl) return null;
    try {
        const res = await fetch(articleUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        if (!res.ok) return null;
        const html = await res.text();
        const ogMatch = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
            || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
        return ogMatch ? ogMatch[1] : null;
    } catch (e) {
        return null;
    }
}

// Extrait le titre du flux (site) à partir de l'entête XML, avant le premier item/entry
function extractFeedTitle(xml) {
    const itemIndex = xml.search(/<item[\s>]|<entry[\s>]/);
    const header = itemIndex !== -1 ? xml.slice(0, itemIndex) : xml;
    const match = header.match(/<title[^>]*>([\s\S]*?)<\/title>/);
    const title = decodeHtmlEntities(stripCdata(match?.[1]));
    return title ? title.trim() : null;
}

async function fetchLatestArticle(feedUrl) {
    const res = await fetch(feedUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (!res.ok) return null;
    const xml = await res.text();

    const siteName = extractFeedTitle(xml);

    const itemMatch = xml.match(/<item[^>]*>([\s\S]*?)<\/item>/) || xml.match(/<entry[^>]*>([\s\S]*?)<\/entry>/);
    if (!itemMatch) return null;
    const item = itemMatch[1];

    const title = decodeHtmlEntities(stripCdata(item.match(/<title[^>]*>([\s\S]*?)<\/title>/)?.[1])) || 'Nouvel article';

    const linkTagsInItem = item.match(/<link[^>]*\/?>/gi) || [];
    const alternateLinkTag = linkTagsInItem.find(t => /rel=["']alternate["']/i.test(t)) || linkTagsInItem[0];

    let link = item.match(/<link>([\s\S]*?)<\/link>/)?.[1]
        || alternateLinkTag?.match(/href=["']([^"']+)["']/i)?.[1]
        || item.match(/<guid[^>]*>([\s\S]*?)<\/guid>/)?.[1];
    link = decodeHtmlEntities(stripCdata(link));

    const guid = item.match(/<guid[^>]*>([\s\S]*?)<\/guid>/)?.[1] || link;

    let description = decodeHtmlEntities(stripCdata(item.match(/<description[^>]*>([\s\S]*?)<\/description>/)?.[1]
        || item.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)?.[1]
        || item.match(/<content[^>]*>([\s\S]*?)<\/content>/)?.[1]));
    if (description) description = description.replace(/<[^>]+>/g, '').trim();

    const image = await extractArticleImage(item, link);

    return {
        id: guid || link || title,
        title,
        link,
        description: description ? description.slice(0, 300) : null,
        image,
        siteName: siteName || null,
    };
}

function buildArticleEmbed(article) {
    const embed = new EmbedBuilder()
        .setTitle(article.title)
        .setColor(0xFC964B)
        .setTimestamp();
    if (article.link) embed.setURL(article.link);
    if (article.description) embed.setDescription(article.description);
    if (article.image) embed.setThumbnail(article.image);
    return embed;
}

async function checkBlog(client) {
    const blogNotifs = store.blogNotifs || {};

    for (const guildId of Object.keys(blogNotifs)) {
        const bucket = blogNotifs[guildId];
        if (!Array.isArray(bucket) || !bucket.length) continue;

        let changed = false;
        const guild = client.guilds.cache.get(guildId);
        if (!guild) continue;

        for (const entry of bucket) {
            try {
                if (!entry.channelId) continue; // ancienne entrée sans salon, ignorée

                if (!entry.feedUrl) {
                    entry.feedUrl = await resolveFeedUrl(entry.url);
                    changed = true;
                }

                const latest = await fetchLatestArticle(entry.feedUrl);
                if (!latest) continue;

                if (!entry.lastArticleId) {
                    entry.lastArticleId = latest.id;
                    changed = true;
                    continue;
                }

                if (entry.lastArticleId === latest.id) continue;

                entry.lastArticleId = latest.id;
                changed = true;

                const discordChannel = guild.channels.cache.get(entry.channelId);
                if (discordChannel?.isTextBased?.()) {
                    const nomBlog = latest.siteName || entry.nom || 'ce blog';
                    const lignes = [`📰 **Nouvel article sur ${nomBlog} !**`];
                    if (latest.link) lignes.push(latest.link);

                    await discordChannel.send({
                        content: lignes.join('\n'),
                        embeds: [buildArticleEmbed(latest)],
                    });
                }
            } catch (e) {
                console.error(`[Blog] Erreur check pour ${entry.url}:`, e.message);
            }
        }

        if (changed) {
            store.blogNotifs[guildId] = bucket;
            persist('blogNotifs');
        }
    }
}

// ════════════════════════════════════════════════
// MESSAGES PLANIFIÉS
// ════════════════════════════════════════════════
async function checkScheduledMessages(client) {
    const fs = require('fs');
    const path = require('path');

    for (const guild of client.guilds.cache.values()) {
        const scheduled = getGuildBucket(guild.id, 'scheduled', []);
        if (!scheduled.length) continue;

        let changed = false;

        for (const entry of scheduled) {
            if (Date.now() < entry.nextRun) continue;

            try {
                const channel = guild.channels.cache.get(entry.channelId);
                if (channel?.isTextBased?.()) {
                    const payload = {};
                    if (entry.message) payload.content = entry.message;

                    if (entry.imagePath) {
                        if (fs.existsSync(entry.imagePath)) {
                            const buffer = fs.readFileSync(entry.imagePath);
                            const nomFichier = 'image' + (path.extname(entry.imagePath) || '.png');
                            payload.files = [new AttachmentBuilder(buffer, { name: nomFichier })];
                            payload.embeds = [new EmbedBuilder().setImage(`attachment://${nomFichier}`).setColor(0xFC964B)];
                        } else {
                            console.error(`[Planifier] Fichier image introuvable pour ${entry.id}: ${entry.imagePath} (supprimé ou stockage réinitialisé)`);
                        }
                    }

                    if (!payload.content && !payload.files) {
                        console.error(`[Planifier] Rien à envoyer pour ${entry.id} (message vide et image manquante) — envoi ignoré.`);
                    } else {
                        await channel.send(payload);
                    }
                }
            } catch (e) {
                console.error(`[Planifier] Erreur envoi pour ${entry.id}:`, e.message);
            }

            entry.nextRun = Date.now() + entry.intervalMs;
            changed = true;
        }

        if (changed) {
            persist('scheduled');
        }
    }
}

// ════════════════════════════════════════════════
// PURGE TEMPORAIRE (/purge-temp)
// ════════════════════════════════════════════════
async function checkTempPurge(client) {
    for (const guild of client.guilds.cache.values()) {
        const cfg = getGuildConfig(guild.id);
        const purge = cfg?.temp_purge;
        if (!purge || !purge.channelId) continue;

        // Compat avec les configs enregistrées avant l'ajout de l'unité (duration = minutes)
        const UNIT_MS = { second: 1000, minute: 60 * 1000, day: 24 * 60 * 60 * 1000, month: 30 * 24 * 60 * 60 * 1000 };
        const durationMs = purge.durationMs || (purge.duration || 0) * (UNIT_MS[purge.unit] || UNIT_MS.minute);
        if (!durationMs) continue;

        try {
            const channel = guild.channels.cache.get(purge.channelId);
            if (!channel?.isTextBased?.()) continue;

            const seuil = Date.now() - durationMs;
            const messages = await channel.messages.fetch({ limit: 100 });
            const aSupprimer = messages.filter(m => !m.pinned && m.createdTimestamp < seuil);
            if (!aSupprimer.size) continue;

            const recents = aSupprimer.filter(m => Date.now() - m.createdTimestamp < QUATORZE_JOURS_MS);
            const anciens = aSupprimer.filter(m => Date.now() - m.createdTimestamp >= QUATORZE_JOURS_MS);

            if (recents.size === 1) {
                await recents.first().delete().catch(() => {});
            } else if (recents.size > 1) {
                await channel.bulkDelete(recents, true).catch(e => console.error('[PurgeTemp] Erreur bulkDelete:', e.message));
            }

            for (const msg of anciens.values()) {
                await msg.delete().catch(() => {});
            }
        } catch (e) {
            console.error(`[PurgeTemp] Erreur purge salon ${purge.channelId} (guilde ${guild.id}):`, e.message);
        }
    }
}

// ════════════════════════════════════════════════
// DÉMARRAGE DES TÂCHES
// ════════════════════════════════════════════════
function startTasks(client) {
    console.log('Tâches de fond : démarrage (YouTube + Twitch + Medal + Blog RSS + Messages planifiés + Purge temporaire)');

    // YouTube est géré exclusivement par tasks/youtube.js (avec verrou anti-doublon).
    // Ne PAS ré-implémenter de check YouTube ici, sinon double envoi des notifs.
    startYoutubeChecker(client);

    // Twitch est géré exclusivement par tasks/twitch.js (verrou de token + polling groupé).
    startTwitchPolling(client);

    // Medal est géré exclusivement par tasks/medal.js (verrou anti-chevauchement).
    startMedalChecker(client);

    setInterval(() => {
        if (!client.isReady()) return;
        checkBlog(client).catch(e => console.error('[Blog] Erreur boucle:', e.message));
    }, BLOG_CHECK_INTERVAL_MS);
    setInterval(() => {
        if (!client.isReady()) return;
        checkScheduledMessages(client).catch(e => console.error('[Planifier] Erreur boucle:', e.message));
    }, SCHEDULED_CHECK_INTERVAL_MS);
    setInterval(() => {
        if (!client.isReady()) return;
        checkTempPurge(client).catch(e => console.error('[PurgeTemp] Erreur boucle:', e.message));
    }, PURGE_TEMP_CHECK_INTERVAL_MS);
    setTimeout(() => {
        checkBlog(client).catch(e => console.error('[Blog] Erreur check initial:', e.message));
    }, 15000);
}
module.exports = { startTasks, checkBlog, resolveFeedUrl, fetchLatestArticle, checkTempPurge };