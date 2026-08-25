const { EmbedBuilder, AttachmentBuilder } = require('discord.js');
const { getGuildConfig, getGuildBucket, persist } = require('../core/config');
const { getLevelFromXp, applyRoleRewards } = require('./xpEngine');
const { findXpImageFile } = require('./xpImage');
const cooldowns = new Map();
function registerXpHandler(client) {
    client.on('messageCreate', async message => {
        try {
            if (!message.guild || message.author.bot) return;
            const cfg = getGuildConfig(message.guild.id);
            if (!cfg.xp_enabled) return;
            if ((cfg.xp_ignored_channels || []).includes(message.channel.id)) return;
            const key = `${message.guild.id}-${message.author.id}`;
            const cooldown = (cfg.xp_cooldown ?? 60) * 1000;
            const now = Date.now();
            if (cooldowns.has(key) && now - cooldowns.get(key) < cooldown) return;
            cooldowns.set(key, now);
            const min = cfg.xp_min ?? 15;
            const max = cfg.xp_max ?? 25;
            const gained = Math.floor(Math.random() * (max - min + 1)) + min;
            const bucket = getGuildBucket(message.guild.id, 'xpData', {});
            const uid = String(message.author.id);
            const before = bucket[uid] || 0;
            const after = before + gained;
            bucket[uid] = after;
            persist('xpData');
            const beforeLevel = getLevelFromXp(before).level;
            const afterLevel = getLevelFromXp(after).level;
            if (afterLevel > beforeLevel) {
                await applyRoleRewards(message.member, cfg, afterLevel);
                const channel = cfg.xp_level_channel_id
                    ? message.guild.channels.cache.get(String(cfg.xp_level_channel_id))
                    : null;
                if (channel?.isTextBased?.()) {
                    const embed = new EmbedBuilder()
                        .setColor('#FC964B')
                        .setTitle('🎉 Niveau supérieur !')
                        .setDescription(`${message.member} vient d'atteindre le **niveau ${afterLevel}** !`)
                        .addFields(
                            { name: '📊 Niveau', value: `${afterLevel}`, inline: true },
                            { name: '✨ XP total', value: `${after}`, inline: true },
                            { name: '⚡ XP gagné', value: `+${gained}`, inline: true }
                        )
                        .setThumbnail(message.author.displayAvatarURL({ dynamic: true }))
                        .setTimestamp();

                    const foundImage = findXpImageFile(message.guild.id);
                    let files = [];
                    if (foundImage) {
                        const fileName = `xp.${foundImage.ext}`;
                        files = [new AttachmentBuilder(foundImage.filePath, { name: fileName })];
                        embed.setImage(`attachment://${fileName}`);
                    }

                    try {
                        await channel.send({ embeds: [embed], files });
                    } catch (sendError) {
                        if (foundImage) {
                            console.error('Erreur d\'envoi avec image XP (probablement trop lourde), envoi sans image :', sendError.message);
                            embed.setImage(null);
                            await channel.send({ embeds: [embed] }).catch(() => {});
                        }
                    }
                }
            }
        } catch (e) {
            console.error('Erreur du système XP :', e.message);
        }
    });
    console.log('✅ Système XP initialisé.');
}
module.exports = { registerXpHandler };