const { EmbedBuilder } = require('discord.js');
const { store, persist } = require('../core/data');

let cachedToken = null;
let tokenExpiresAt = 0;

async function getAppAccessToken() {
  if (cachedToken && Date.now() < tokenExpiresAt) return cachedToken;

  const clientId = process.env.TWITCH_CLIENT_ID;
  const clientSecret = process.env.TWITCH_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error('[Twitch] TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET manquants dans les variables d\'environnement.');
    return null;
  }

  try {
    const res = await fetch(`https://id.twitch.tv/oauth2/token?client_id=${clientId}&client_secret=${clientSecret}&grant_type=client_credentials`, {
      method: 'POST',
    });
    const data = await res.json();

    if (!data.access_token) {
      console.error('[Twitch] Impossible d\'obtenir un token :', data);
      return null;
    }

    cachedToken = data.access_token;
    tokenExpiresAt = Date.now() + (data.expires_in - 60) * 1000; // marge de 60s
    return cachedToken;
  } catch (e) {
    console.error('[Twitch] Erreur lors de la récupération du token :', e.message);
    return null;
  }
}

// Retourne un Map<username_lowercase, streamData|null>
async function getLiveStatuses(usernames) {
  const result = new Map();
  if (!usernames.length) return result;

  const token = await getAppAccessToken();
  const clientId = process.env.TWITCH_CLIENT_ID;
  if (!token || !clientId) return result;

  // Helix accepte jusqu'à 100 user_login par requête
  const chunks = [];
  for (let i = 0; i < usernames.length; i += 100) chunks.push(usernames.slice(i, i + 100));

  for (const chunk of chunks) {
    const params = chunk.map(u => `user_login=${encodeURIComponent(u)}`).join('&');
    try {
      const res = await fetch(`https://api.twitch.tv/helix/streams?${params}`, {
        headers: {
          'Client-ID': clientId,
          'Authorization': `Bearer ${token}`,
        },
      });
      const data = await res.json();

      for (const u of chunk) result.set(u.toLowerCase(), null);
      for (const stream of data.data || []) {
        result.set(stream.user_login.toLowerCase(), stream);
      }
    } catch (e) {
      console.error('[Twitch] Erreur lors de la vérification des lives :', e.message);
    }
  }

  return result;
}

async function checkTwitchNotifications(client) {
  const guildBuckets = store.twitchNotifs || {};
  const guildIds = Object.keys(guildBuckets);
  if (!guildIds.length) return;

  // Récupère tous les pseudos uniques suivis, tous serveurs confondus
  const allUsernames = new Set();
  for (const guildId of guildIds) {
    for (const entry of guildBuckets[guildId] || []) {
      if (entry.twitchName) allUsernames.add(entry.twitchName.toLowerCase());
    }
  }
  if (!allUsernames.size) return;

  const statuses = await getLiveStatuses([...allUsernames]);
  let changed = false;

  for (const guildId of guildIds) {
    const entries = guildBuckets[guildId] || [];

    for (const entry of entries) {
      if (!entry.twitchName) continue;
      const stream = statuses.get(entry.twitchName.toLowerCase());
      const isLive = !!stream;

      // Passage OFFLINE -> LIVE : on notifie
      if (isLive && !entry.wasLive) {
        entry.wasLive = true;
        changed = true;

        try {
          const channel = await client.channels.fetch(entry.channelId);
          if (channel?.send) {
            const embed = new EmbedBuilder()
              .setTitle(`🔴 ${stream.user_name} est en live !`)
              .setDescription(stream.title || 'Aucun titre')
              .addFields(
                { name: 'Jeu', value: stream.game_name || 'Inconnu', inline: true },
                { name: 'Viewers', value: String(stream.viewer_count ?? 0), inline: true },
              )
              .setURL(`https://twitch.tv/${entry.twitchName}`)
              .setImage(stream.thumbnail_url ? stream.thumbnail_url.replace('{width}', '640').replace('{height}', '360') : null)
              .setColor(0x9146FF)
              .setTimestamp();

            await channel.send({ content: `🔴 **${stream.user_name}** est en live sur Twitch !`, embeds: [embed] });
          }
        } catch (e) {
          console.error(`[Twitch] Impossible d'envoyer la notif pour ${entry.twitchName} :`, e.message);
        }
      }
      // Passage LIVE -> OFFLINE : on remet le flag à false pour la prochaine détection
      else if (!isLive && entry.wasLive) {
        entry.wasLive = false;
        changed = true;
      }
    }
  }

  if (changed) persist('twitchNotifs');
}

function startTwitchPolling(client, intervalMs = 60000) {
  checkTwitchNotifications(client).catch(e => console.error('[Twitch] Erreur de polling :', e.message));
  setInterval(() => {
    checkTwitchNotifications(client).catch(e => console.error('[Twitch] Erreur de polling :', e.message));
  }, intervalMs);
  console.log(`[Twitch] Polling démarré (toutes les ${intervalMs / 1000}s).`);
}

module.exports = { startTwitchPolling, checkTwitchNotifications, getLiveStatuses };
