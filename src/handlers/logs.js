const {
    EmbedBuilder,
    AuditLogEvent,
    PermissionFlagsBits,
    ChannelType,
} = require('discord.js');
const { getGuildConfig } = require('../core/config');

const COLOR = 0xFC964B;

// ────────────────────────────────────────────────
// UTILITAIRE : tronquer un texte long
// ────────────────────────────────────────────────
function truncate(text, maxLength = 1000) {
    if (text == null) return '';
    text = String(text);
    return text.length > maxLength ? `${text.slice(0, maxLength - 3)}...` : text;
}

// ────────────────────────────────────────────────
// ENVOI VERS LE SALON DE LOGS CONFIGURÉ
// ────────────────────────────────────────────────
async function sendLog(guild, embed) {
    if (!guild) return;
    try {
        const cfg = getGuildConfig(guild.id);
        const logId = cfg?.log_channel_id;
        if (!logId) return;
        const channel = guild.channels.cache.get(String(logId));
        if (!channel) return;
        const me = guild.members.me;
        if (!me || !channel.permissionsFor(me)?.has(PermissionFlagsBits.SendMessages)) return;
        await channel.send({ embeds: [embed] });
    } catch (e) {
        console.error('Erreur de log :', e.message);
    }
}

// ────────────────────────────────────────────────
// AIDE : récupère l'auteur depuis le journal d'audit
// ────────────────────────────────────────────────
async function getAuditActor(guild, actionType, targetId = null, limit = 5) {
    try {
        const logs = await guild.fetchAuditLogs({ type: actionType, limit });
        for (const entry of logs.entries.values()) {
            if (targetId === null || String(entry.target?.id) === String(targetId)) {
                return entry.executor;
            }
        }
    } catch {
        // permissions manquantes ou autre — ignoré
    }
    return null;
}

// ════════════════════════════════════════════════
// ENREGISTREMENT DE TOUS LES HANDLERS DE LOGS
// ════════════════════════════════════════════════
function registerLogHandlers(client) {
    // ── 🗑️ Message supprimé ──────────────────────────────────────
    client.on('messageDelete', async message => {
        try {
            if (!message.guild || message.author?.bot) return;
            const actor = await getAuditActor(message.guild, AuditLogEvent.MessageDelete, message.author?.id);

            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Message supprimé' })
                .setThumbnail(message.author?.displayAvatarURL() ?? null)
                .addFields(
                    { name: '👤 Auteur', value: `**${message.author?.displayName ?? message.author?.username ?? 'Inconnu'}**\n\`${message.author?.tag ?? '?'}\`\nID: \`${message.author?.id ?? '?'}\``, inline: true },
                    { name: '📍 Salon', value: `${message.channel}\n\`#${message.channel.name}\`\nID: \`${message.channel.id}\``, inline: true },
                );

            if (actor && actor.id !== message.author?.id) {
                embed.addFields({ name: '🛡️ Supprimé par', value: `**${actor.displayName ?? actor.username}**\n\`${actor.tag}\`\nID: \`${actor.id}\``, inline: true });
            }

            embed.addFields({ name: '📝 Contenu complet', value: `\`\`\`${truncate(message.content || '*(vide)*', 900)}\`\`\``, inline: false });

            const createdTs = Math.floor(message.createdTimestamp / 1000);
            embed.addFields(
                { name: '📅 Envoyé le', value: `<t:${createdTs}:F>`, inline: true },
                { name: '⏱️ Âge du message', value: `<t:${createdTs}:R>`, inline: true },
                { name: '🔢 ID du message', value: `\`${message.id}\``, inline: true },
            );

            if (message.attachments?.size) {
                const lines = message.attachments.map(a => `• [${a.name}](${a.url}) (${Math.round(a.size / 1024 * 10) / 10} KB)`).join('\n');
                embed.addFields({ name: `📎 Attachments (${message.attachments.size})`, value: truncate(lines, 1024), inline: false });
            }

            if (message.mentions?.users?.size) {
                embed.addFields({ name: '👥 Mentions', value: truncate([...message.mentions.users.values()].map(u => u.toString()).join(', '), 512), inline: false });
            }

            embed.setFooter({ text: `ID du message : ${message.id}  •  Serveur : ${message.guild.name}` });
            await sendLog(message.guild, embed);
        } catch (e) {
            console.error('Erreur log messageDelete :', e);
        }
    });

    // ── 🗑️ Suppression en masse ──────────────────────────────────────
    client.on('messageDeleteBulk', async messages => {
        try {
            const first = messages.first();
            if (!first?.guild) return;
            const guild = first.guild;
            const channel = first.channel;

            const authors = [...new Set(messages.filter(m => !m.author?.bot).map(m => m.author?.displayName ?? m.author?.username).filter(Boolean))];
            const preview = messages
                .filter(m => m.content)
                .first(5)
                .map(m => `• **${m.author?.displayName ?? '?'}**: ${truncate(m.content, 80)}`)
                .join('\n');

            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Suppression en masse' })
                .addFields(
                    { name: '🔢 Nombre', value: `**${messages.size}** messages`, inline: true },
                    { name: '📍 Salon', value: `${channel}\n\`#${channel.name}\``, inline: true },
                );
            if (authors.length) embed.addFields({ name: '👥 Auteurs concernés', value: truncate(authors.slice(0, 10).join(', '), 512), inline: false });
            if (preview) embed.addFields({ name: '📝 Aperçu (5 premiers)', value: truncate(preview, 1024), inline: false });
            embed.setFooter({ text: `Serveur : ${guild.name}` });
            await sendLog(guild, embed);
        } catch (e) {
            console.error('Erreur log messageDeleteBulk :', e);
        }
    });

    // ── ✏️ Message modifié ────────────────────────────────────────
    client.on('messageUpdate', async (before, after) => {
        try {
            if (!before.guild || before.author?.bot) return;
            if (before.content === after.content) return;

            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '✏️ Message modifié', iconURL: before.author?.displayAvatarURL() ?? undefined })
                .setThumbnail(before.author?.displayAvatarURL() ?? null)
                .addFields(
                    { name: '👤 Auteur', value: `**${before.author?.displayName ?? '?'}**\n\`${before.author?.tag ?? '?'}\`\nID: \`${before.author?.id ?? '?'}\``, inline: true },
                    { name: '📍 Salon', value: `${before.channel}\n\`#${before.channel.name}\``, inline: true },
                    { name: '🔗 Lien', value: `[Go to message](${after.url})`, inline: true },
                    { name: '❌ Avant', value: `\`\`\`${truncate(before.content || 'Vide', 400)}\`\`\``, inline: false },
                    { name: '✅ Après', value: `\`\`\`${truncate(after.content || 'Vide', 400)}\`\`\``, inline: false },
                );

            const diff = (after.content?.length ?? 0) - (before.content?.length ?? 0);
            const diffStr = diff > 0 ? `+${diff}` : String(diff);
            const createdTs = Math.floor(before.createdTimestamp / 1000);
            embed.addFields(
                { name: '📊 Différence', value: `\`${diffStr}\` caractères`, inline: true },
                { name: '🔢 ID du message', value: `\`${before.id}\``, inline: true },
                { name: '📅 Message envoyé', value: `<t:${createdTs}:R>`, inline: true },
            );

            embed.setFooter({ text: `ID du message : ${before.id}  •  ID auteur : ${before.author?.id ?? '?'}` });
            await sendLog(before.guild, embed);
        } catch (e) {
            console.error('Erreur log messageUpdate :', e);
        }
    });

    // ── 📥 Nouveau membre ─────────────────────────────────────────
    client.on('guildMemberAdd', async member => {
        try {
            const accountAgeDays = Math.floor((Date.now() - member.user.createdTimestamp) / 86400000);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '📥 Nouveau membre' })
                .setThumbnail(member.user.displayAvatarURL())
                .addFields(
                    { name: '👤 Membre', value: `**${member.user.displayName ?? member.user.username}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                    { name: '📅 Compte créé', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:F>\n(<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>)`, inline: true },
                    { name: '🕐 Âge du compte', value: `\`${accountAgeDays} days\``, inline: true },
                    { name: '👥 Total des membres', value: `**${member.guild.memberCount}**`, inline: true },
                    { name: '🖼️ Avatar', value: `[Voir](${member.user.displayAvatarURL()})`, inline: true },
                );
            if (accountAgeDays < 7) {
                embed.addFields({ name: '⚠️ Alerte', value: 'Compte récent (moins de 7 jours)', inline: false });
            }
            embed.setFooter({ text: `ID : ${member.id}  •  Serveur : ${member.guild.name}` });
            await sendLog(member.guild, embed);
        } catch (e) {
            console.error('Erreur log guildMemberAdd :', e);
        }
    });

    // ── 📤 Membre parti ───────────────────────────────────────────
    client.on('guildMemberRemove', async member => {
        try {
            if (member.id === member.client.user.id) return; // le bot lui-même
            if (member.user.bot) return;

            const joinedTs = member.joinedTimestamp;
            const stayedDays = joinedTs ? Math.floor((Date.now() - joinedTs) / 86400000) : '?';
            const roles = member.roles?.cache
                ? [...member.roles.cache.values()].filter(r => r.id !== member.guild.id)
                : [];

            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '📤 Membre parti' })
                .setThumbnail(member.user.displayAvatarURL())
                .addFields(
                    { name: '👤 Membre', value: `**${member.user.displayName ?? member.user.username}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                    { name: '📅 Arrivé le', value: joinedTs ? `<t:${Math.floor(joinedTs / 1000)}:F>` : 'Inconnu', inline: true },
                    { name: '⏱️ Temps sur le serveur', value: `\`${stayedDays} days\``, inline: true },
                    { name: '👥 Membres restants', value: `**${member.guild.memberCount}**`, inline: true },
                    { name: '🕐 Compte créé', value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`, inline: true },
                );
            if (roles.length) {
                embed.addFields({ name: `🎭 Roles (${roles.length})`, value: truncate(roles.map(r => r.name).join(', '), 512), inline: false });
            }
            embed.setFooter({ text: `ID : ${member.id}  •  Serveur : ${member.guild.name}` });
            await sendLog(member.guild, embed);
        } catch (e) {
            console.error('Erreur log guildMemberRemove :', e);
        }
    });

    // ── 🎭 Rôles / ✏️ Pseudo / ⏳ Timeout modifiés ─────────────────
    client.on('guildMemberUpdate', async (before, after) => {
        try {
            const guild = before.guild;
            let embed = null;

            const added = after.roles.cache.filter(r => !before.roles.cache.has(r.id));
            const removed = before.roles.cache.filter(r => !after.roles.cache.has(r.id));

            if (added.size || removed.size) {
                const actor = await getAuditActor(guild, AuditLogEvent.MemberRoleUpdate, after.id);
                embed = new EmbedBuilder()
                    .setColor(COLOR)
                    .setTimestamp()
                    .setAuthor({ name: '🎭 Rôles modifiés' })
                    .setThumbnail(after.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${after.displayName}**\n\`${after.user.tag}\`\nID: \`${after.id}\``, inline: true },
                        { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                    );
                if (added.size) embed.addFields({ name: `✅ Roles added (${added.size})`, value: added.map(r => `\`${r.name}\``).join(', '), inline: false });
                if (removed.size) embed.addFields({ name: `❌ Roles removed (${removed.size})`, value: removed.map(r => `\`${r.name}\``).join(', '), inline: false });
                const current = after.roles.cache.filter(r => r.id !== guild.id).map(r => `\`${r.name}\``).join(', ') || 'Aucune';
                embed.addFields({ name: '🎭 Rôles actuels', value: truncate(current, 512), inline: false });
            } else if (before.nickname !== after.nickname) {
                const actor = await getAuditActor(guild, AuditLogEvent.MemberUpdate, after.id);
                embed = new EmbedBuilder()
                    .setColor(COLOR)
                    .setTimestamp()
                    .setAuthor({ name: '✏️ Pseudo modifié' })
                    .setThumbnail(after.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${after.displayName}**\n\`${after.user.tag}\`\nID: \`${after.id}\``, inline: true },
                        { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Auto`', inline: true },
                        { name: '❌ Avant', value: `\`${before.nickname || 'Aucun pseudo'}\``, inline: true },
                        { name: '✅ Après', value: `\`${after.nickname || 'Aucun pseudo'}\``, inline: true },
                    );
            } else if (before.communicationDisabledUntilTimestamp !== after.communicationDisabledUntilTimestamp) {
                const actor = await getAuditActor(guild, AuditLogEvent.MemberUpdate, after.id);
                if (after.communicationDisabledUntilTimestamp) {
                    embed = new EmbedBuilder()
                        .setColor(COLOR)
                        .setTimestamp()
                        .setAuthor({ name: '⏳ Timeout appliqué' })
                        .setThumbnail(after.user.displayAvatarURL())
                        .addFields(
                            { name: '👤 Membre', value: `**${after.displayName}**\n\`${after.user.tag}\`\nID: \`${after.id}\``, inline: true },
                            { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                            { name: '⏰ Expire', value: `<t:${Math.floor(after.communicationDisabledUntilTimestamp / 1000)}:F>\n(<t:${Math.floor(after.communicationDisabledUntilTimestamp / 1000)}:R>)`, inline: true },
                        );
                } else {
                    embed = new EmbedBuilder()
                        .setColor(COLOR)
                        .setTimestamp()
                        .setAuthor({ name: '✅ Timeout retiré' })
                        .setThumbnail(after.user.displayAvatarURL())
                        .addFields(
                            { name: '👤 Membre', value: `**${after.displayName}**\n\`${after.user.tag}\`\nID: \`${after.id}\``, inline: true },
                            { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                        );
                }
            }

            if (embed) {
                embed.setFooter({ text: `ID : ${after.id}  •  Serveur : ${guild.name}` });
                await sendLog(guild, embed);
            }
        } catch (e) {
            console.error('Erreur log guildMemberUpdate :', e);
        }
    });

    // ── ✨ Rôle créé ───────────────────────────────────────────
    client.on('roleCreate', async role => {
        try {
            const actor = await getAuditActor(role.guild, AuditLogEvent.RoleCreate, role.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '✨ Rôle créé' })
                .addFields(
                    { name: '🎭 Rôle', value: `${role}\n\`${role.name}\``, inline: true },
                    { name: '🎨 Couleur', value: role.hexColor, inline: true },
                    { name: '📌 Mentionnable', value: role.mentionable ? '✅ Oui' : '❌ Non', inline: true },
                    { name: '🔒 Affiché séparément', value: role.hoist ? '✅ Oui' : '❌ Non', inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID du rôle : ${role.id}  •  Serveur : ${role.guild.name}` });
            await sendLog(role.guild, embed);
        } catch (e) {
            console.error('Erreur log roleCreate :', e);
        }
    });

    // ── 🗑️ Rôle supprimé ─────────────────────────────────────────
    client.on('roleDelete', async role => {
        try {
            const actor = await getAuditActor(role.guild, AuditLogEvent.RoleDelete);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Rôle supprimé' })
                .addFields(
                    { name: '🎭 Rôle', value: `\`${role.name}\``, inline: true },
                    { name: '🎨 Couleur', value: role.hexColor, inline: true },
                    { name: '👥 Membres qui l\'avaient', value: `\`${role.members.size}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID du rôle : ${role.id}  •  Serveur : ${role.guild.name}` });
            await sendLog(role.guild, embed);
        } catch (e) {
            console.error('Erreur log roleDelete :', e);
        }
    });

    // ── 📁 Salon créé ─────────────────────────────────────────
    client.on('channelCreate', async channel => {
        try {
            if (!channel.guild) return;
            const actor = await getAuditActor(channel.guild, AuditLogEvent.ChannelCreate, channel.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '📁 Salon créé' })
                .addFields(
                    { name: '📍 Salon', value: `${channel}\n\`${channel.name}\`\nID: \`${channel.id}\``, inline: true },
                    { name: '📂 Catégorie', value: channel.parent ? `\`${channel.parent.name}\`` : 'Aucune', inline: true },
                    { name: '📝 Type', value: `\`${ChannelType[channel.type] ?? channel.type}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${channel.id}  •  Serveur : ${channel.guild.name}` });
            await sendLog(channel.guild, embed);
        } catch (e) {
            console.error('Erreur log channelCreate :', e);
        }
    });

    // ── 🗑️ Salon supprimé ────────────────────────────────────────
    client.on('channelDelete', async channel => {
        try {
            if (!channel.guild) return;
            const actor = await getAuditActor(channel.guild, AuditLogEvent.ChannelDelete);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Salon supprimé' })
                .addFields(
                    { name: '📍 Salon', value: `\`#${channel.name}\`\nID: \`${channel.id}\``, inline: true },
                    { name: '📂 Catégorie', value: channel.parent ? `\`${channel.parent.name}\`` : 'Aucune', inline: true },
                    { name: '📝 Type', value: `\`${ChannelType[channel.type] ?? channel.type}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${channel.id}  •  Serveur : ${channel.guild.name}` });
            await sendLog(channel.guild, embed);
        } catch (e) {
            console.error('Erreur log channelDelete :', e);
        }
    });

    // ── 🌐 Serveur mis à jour ────────────────────────────────────
    client.on('guildUpdate', async (before, after) => {
        try {
            const changes = [];
            if (before.name !== after.name) changes.push(`**Nom :** \`${before.name}\` → \`${after.name}\``);
            if (before.premiumTier !== after.premiumTier) changes.push(`**Niveau de boost :** ${before.premiumTier} → ${after.premiumTier}`);
            if (before.description !== after.description) changes.push('**Description modifiée**');
            if (before.icon !== after.icon) changes.push('**Icône modifiée**');
            if (before.banner !== after.banner) changes.push('**Bannière modifiée**');
            if (!changes.length) return;

            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🌐 Serveur mis à jour' })
                .addFields(
                    { name: '📝 Changements', value: changes.join('\n'), inline: false },
                    { name: '👥 Membres', value: `\`${after.memberCount}\``, inline: true },
                    { name: '🚀 Boosts', value: `\`${after.premiumSubscriptionCount ?? 0}\``, inline: true },
                );
            if (after.iconURL()) embed.setThumbnail(after.iconURL());
            embed.setFooter({ text: `ID du serveur : ${after.id}` });
            await sendLog(after, embed);
        } catch (e) {
            console.error('Erreur log guildUpdate :', e);
        }
    });

    // ── 🔗 Invitation créée ──────────────────────────────────────
    client.on('inviteCreate', async invite => {
        try {
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🔗 Invitation créée' })
                .addFields(
                    { name: '🎟️ Code', value: `\`${invite.code}\`\nhttps://discord.gg/${invite.code}`, inline: true },
                    { name: '👤 Créée par', value: invite.inviter ? `**${invite.inviter.username}**\n\`${invite.inviter.tag}\`` : '`Inconnu`', inline: true },
                    { name: '📍 Salon', value: invite.channel ? `${invite.channel}` : 'Inconnu', inline: true },
                    { name: '⏳ Expire', value: invite.expiresTimestamp ? `<t:${Math.floor(invite.expiresTimestamp / 1000)}:R>` : 'Jamais', inline: true },
                    { name: '🔢 Utilisations max', value: invite.maxUses ? String(invite.maxUses) : 'Illimité', inline: true },
                    { name: '⏱️ Durée max', value: invite.maxAge ? `\`${invite.maxAge}s\`` : 'Permanente', inline: true },
                )
                .setFooter({ text: `Serveur : ${invite.guild?.name ?? '?'}` });
            if (invite.guild) await sendLog(invite.guild, embed);
        } catch (e) {
            console.error('Erreur log inviteCreate :', e);
        }
    });

    // ── 🧵 Fil créé ───────────────────────────────────────────
    client.on('threadCreate', async thread => {
        try {
            let owner = null;
            try { owner = await thread.fetchOwner(); } catch {}
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🧵 Fil créé' })
                .addFields(
                    { name: '📍 Fil', value: `${thread}\n\`${thread.name}\`\nID: \`${thread.id}\``, inline: true },
                    { name: '👤 Créée par', value: owner?.user ? `**${owner.user.username}**\n\`${owner.user.tag}\`` : '`Inconnu`', inline: true },
                    { name: '📂 Salon parent', value: thread.parent ? `${thread.parent}` : '`Inconnu`', inline: true },
                    { name: '🔒 Archivage auto', value: `\`${thread.autoArchiveDuration} min\``, inline: true },
                )
                .setFooter({ text: `ID : ${thread.id}  •  Serveur : ${thread.guild.name}` });
            await sendLog(thread.guild, embed);
        } catch (e) {
            console.error('Erreur log threadCreate :', e);
        }
    });

    // ── 🔊 Connexion / déconnexion vocale ────────────────────────
    client.on('voiceStateUpdate', async (before, after) => {
        try {
            const member = after.member ?? before.member;
            if (!member) return;
            const guild = member.guild;
            let embed = null;

            if (!before.channel && after.channel) {
                embed = new EmbedBuilder()
                    .setColor(COLOR).setTimestamp()
                    .setAuthor({ name: '🟢 Connecté en vocal' })
                    .setThumbnail(member.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${member.displayName}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                        { name: '🔊 Salon rejoint', value: `**${after.channel.name}**\nID: \`${after.channel.id}\``, inline: true },
                        { name: '👥 Membres présents', value: `\`${after.channel.members.size}\``, inline: true },
                        { name: '🔇 Micro', value: after.selfMute ? '🔴 Muet' : '🟢 Actif', inline: true },
                        { name: '🎧 Casque', value: after.selfDeaf ? '🔴 Sourdine' : '🟢 Actif', inline: true },
                    );
            } else if (before.channel && !after.channel) {
                embed = new EmbedBuilder()
                    .setColor(COLOR).setTimestamp()
                    .setAuthor({ name: '🔴 Déconnecté du vocal' })
                    .setThumbnail(member.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${member.displayName}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                        { name: '🔇 Salon quitté', value: `**${before.channel.name}**\nID: \`${before.channel.id}\``, inline: true },
                    );
            } else if (before.channel?.id !== after.channel?.id) {
                embed = new EmbedBuilder()
                    .setColor(COLOR).setTimestamp()
                    .setAuthor({ name: '🔀 Changement de salon vocal' })
                    .setThumbnail(member.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${member.displayName}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                        { name: '📤 Quitté', value: `**${before.channel.name}**\nID: \`${before.channel.id}\``, inline: true },
                        { name: '📥 Rejoint', value: `**${after.channel.name}**\nID: \`${after.channel.id}\``, inline: true },
                        { name: '👥 Membres dans le nouveau salon', value: `\`${after.channel.members.size}\``, inline: true },
                    );
            } else if (before.serverMute !== after.serverMute) {
                const actor = await getAuditActor(guild, AuditLogEvent.MemberUpdate, member.id);
                embed = new EmbedBuilder()
                    .setColor(COLOR).setTimestamp()
                    .setAuthor({ name: after.serverMute ? '🔇 Muté par le serveur' : '🔊 Démuté par le serveur' })
                    .setThumbnail(member.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${member.displayName}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                        { name: '📍 Salon', value: before.channel ? `**${before.channel.name}**` : 'Inconnu', inline: true },
                    );
                if (actor) embed.addFields({ name: '🛡️ Par', value: `**${actor.username}**\n\`${actor.tag}\``, inline: true });
            } else if (before.serverDeaf !== after.serverDeaf) {
                embed = new EmbedBuilder()
                    .setColor(COLOR).setTimestamp()
                    .setAuthor({ name: after.serverDeaf ? '🚫 Sourdine serveur activée' : '✅ Sourdine serveur retirée' })
                    .setThumbnail(member.user.displayAvatarURL())
                    .addFields(
                        { name: '👤 Membre', value: `**${member.displayName}**\n\`${member.user.tag}\`\nID: \`${member.id}\``, inline: true },
                        { name: '📍 Salon', value: before.channel ? `**${before.channel.name}**` : 'Inconnu', inline: true },
                    );
            }

            if (embed) {
                embed.setFooter({ text: `ID du membre : ${member.id}  •  Serveur : ${guild.name}` });
                await sendLog(guild, embed);
            }
        } catch (e) {
            console.error('Erreur log voiceStateUpdate :', e);
        }
    });

    // ── 💬 Message envoyé (log de CHAQUE message) ──────────────────
    // ⚠️ Très verbeux : envoie un log pour CHAQUE message du serveur.
    client.on('messageCreate', async message => {
        try {
            if (!message.guild || message.author?.bot) return;
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: message.author.displayName ?? message.author.username, iconURL: message.author.displayAvatarURL() })
                .addFields(
                    { name: 'Auteur', value: message.author.displayName ?? message.author.username, inline: true },
                    { name: 'Salon', value: `${message.channel}`, inline: true },
                    { name: 'Lien', value: `[Voir](${message.url})`, inline: true },
                );
            if (message.content) {
                embed.addFields({ name: 'Contenu', value: truncate(message.content), inline: false });
            }
            embed.setTitle('💬 Message envoyé');
            await sendLog(message.guild, embed);
        } catch (e) {
            console.error('Erreur log messageCreate :', e);
        }
    });

    // ── 🔨 Membre banni ───────────────────────────────────────────
    client.on('guildBanAdd', async ban => {
        try {
            const actor = await getAuditActor(ban.guild, AuditLogEvent.MemberBanAdd, ban.user.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🔨 Membre banni' })
                .setThumbnail(ban.user.displayAvatarURL())
                .addFields(
                    { name: '👤 Membre', value: `**${ban.user.username}**\n\`${ban.user.tag}\`\nID: \`${ban.user.id}\``, inline: true },
                    { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                );
            if (ban.reason) embed.addFields({ name: '📝 Raison', value: truncate(ban.reason, 512), inline: false });
            embed.setFooter({ text: `ID : ${ban.user.id}  •  Serveur : ${ban.guild.name}` });
            await sendLog(ban.guild, embed);
        } catch (e) {
            console.error('Erreur log guildBanAdd :', e);
        }
    });

    // ── ✅ Bannissement levé ────────────────────────────────────────────────
    client.on('guildBanRemove', async ban => {
        try {
            const actor = await getAuditActor(ban.guild, AuditLogEvent.MemberBanRemove, ban.user.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '✅ Bannissement levé' })
                .setThumbnail(ban.user.displayAvatarURL())
                .addFields(
                    { name: '👤 Membre', value: `**${ban.user.username}**\n\`${ban.user.tag}\`\nID: \`${ban.user.id}\``, inline: true },
                    { name: '🛡️ Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${ban.user.id}  •  Serveur : ${ban.guild.name}` });
            await sendLog(ban.guild, embed);
        } catch (e) {
            console.error('Erreur log guildBanRemove :', e);
        }
    });

    // ── 😀 Emoji ajouté / supprimé ──────────────────────────────────
    client.on('emojiCreate', async emoji => {
        try {
            const actor = await getAuditActor(emoji.guild, AuditLogEvent.EmojiCreate, emoji.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '😀 Emoji ajouté' })
                .setThumbnail(emoji.imageURL())
                .addFields(
                    { name: '🖼️ Emoji', value: `\`:${emoji.name}:\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${emoji.id}  •  Serveur : ${emoji.guild.name}` });
            await sendLog(emoji.guild, embed);
        } catch (e) {
            console.error('Erreur log emojiCreate :', e);
        }
    });

    client.on('emojiDelete', async emoji => {
        try {
            const actor = await getAuditActor(emoji.guild, AuditLogEvent.EmojiDelete);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Emoji supprimé' })
                .addFields(
                    { name: '🖼️ Emoji', value: `\`:${emoji.name}:\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${emoji.id}  •  Serveur : ${emoji.guild.name}` });
            await sendLog(emoji.guild, embed);
        } catch (e) {
            console.error('Erreur log emojiDelete :', e);
        }
    });

    // ── 🏷️ Sticker ajouté / supprimé ────────────────────────────────
    client.on('stickerCreate', async sticker => {
        try {
            if (!sticker.guild) return;
            const actor = await getAuditActor(sticker.guild, AuditLogEvent.StickerCreate, sticker.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🏷️ Sticker ajouté' })
                .setThumbnail(sticker.url)
                .addFields(
                    { name: '🏷️ Sticker', value: `\`${sticker.name}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${sticker.id}  •  Serveur : ${sticker.guild.name}` });
            await sendLog(sticker.guild, embed);
        } catch (e) {
            console.error('Erreur log stickerCreate :', e);
        }
    });

    client.on('stickerDelete', async sticker => {
        try {
            if (!sticker.guild) return;
            const actor = await getAuditActor(sticker.guild, AuditLogEvent.StickerDelete);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🗑️ Sticker supprimé' })
                .addFields(
                    { name: '🏷️ Sticker', value: `\`${sticker.name}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                )
                .setFooter({ text: `ID : ${sticker.id}  •  Serveur : ${sticker.guild.name}` });
            await sendLog(sticker.guild, embed);
        } catch (e) {
            console.error('Erreur log stickerDelete :', e);
        }
    });

    // ── ✏️ Salon modifié (nom, sujet, nsfw, slowmode) ──────────────────
    client.on('channelUpdate', async (before, after) => {
        try {
            if (!after.guild) return;
            const changes = [];
            if (before.name !== after.name) changes.push(`**Nom :** \`${before.name}\` → \`${after.name}\``);
            if (before.topic !== after.topic) changes.push(`**Sujet modifié**`);
            if (before.nsfw !== after.nsfw) changes.push(`**NSFW :** ${before.nsfw} → ${after.nsfw}`);
            if (before.rateLimitPerUser !== after.rateLimitPerUser) changes.push(`**Slowmode :** ${before.rateLimitPerUser}s → ${after.rateLimitPerUser}s`);
            if (!changes.length) return;

            const actor = await getAuditActor(after.guild, AuditLogEvent.ChannelUpdate, after.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '✏️ Salon modifié' })
                .addFields(
                    { name: '📍 Salon', value: `${after}\n\`${after.name}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                    { name: '📝 Changements', value: changes.join('\n'), inline: false },
                )
                .setFooter({ text: `ID : ${after.id}  •  Serveur : ${after.guild.name}` });
            await sendLog(after.guild, embed);
        } catch (e) {
            console.error('Erreur log channelUpdate :', e);
        }
    });

// ── 🎭 Rôle modifié (nom, couleur, permissions) ───────────────
    client.on('roleUpdate', async (before, after) => {
        try {
            const changes = [];
            if (before.name !== after.name) changes.push(`**Nom :** \`${before.name}\` → \`${after.name}\``);
            if (before.hexColor !== after.hexColor) changes.push(`**Couleur :** \`${before.hexColor}\` → \`${after.hexColor}\``);
            if (before.hoist !== after.hoist) changes.push(`**Affiché séparément :** ${before.hoist} → ${after.hoist}`);
            if (before.mentionable !== after.mentionable) changes.push(`**Mentionnable :** ${before.mentionable} → ${after.mentionable}`);
            if (before.permissions.bitfield !== after.permissions.bitfield) changes.push(`**Permissions modifiées**`);
            if (!changes.length) return;

            const actor = await getAuditActor(after.guild, AuditLogEvent.RoleUpdate, after.id);
            const embed = new EmbedBuilder()
                .setColor(COLOR)
                .setTimestamp()
                .setAuthor({ name: '🎭 Rôle modifié' })
                .addFields(
                    { name: '🎭 Rôle', value: `${after}\n\`${after.name}\``, inline: true },
                    { name: '👤 Par', value: actor ? `**${actor.username}**\n\`${actor.tag}\`` : '`Inconnu`', inline: true },
                    { name: '📝 Changements', value: changes.join('\n'), inline: false },
                )
                .setFooter({ text: `ID du rôle : ${after.id}  •  Serveur : ${after.guild.name}` });
            await sendLog(after.guild, embed);
        } catch (e) {
            console.error('Erreur log roleUpdate :', e);
        }
    });

    // ── ➕ Bot ajouté à un serveur ──────────────────────────────
    client.on('guildCreate', async guild => {
        try {
            const OWNER_ID = '1252736157285093397';

            let inviter = null;
            try {
                const auditLogs = await guild.fetchAuditLogs({ type: AuditLogEvent.BotAdd, limit: 5 });
                const entry = auditLogs.entries.find(e => e.target?.id === client.user.id);
                inviter = entry?.executor ?? null;
            } catch (e) {
                console.warn(`Impossible de lire le journal d'audit pour ${guild.name} (permissions manquantes) :`, e.message);
            }

            const owner = await guild.fetchOwner().catch(() => null);

            const embed = new EmbedBuilder()
                .setColor(0x57F287)
                .setTimestamp()
                .setAuthor({ name: '➕ Bot ajouté à un serveur' })
                .setThumbnail(guild.iconURL() ?? null)
                .addFields(
                    { name: '🏷️ Serveur', value: `**${guild.name}**\nID: \`${guild.id}\``, inline: true },
                    { name: '👥 Membres', value: `\`${guild.memberCount}\``, inline: true },
                    { name: '👑 Propriétaire', value: owner ? `**${owner.user.tag}**\nID: \`${owner.id}\`` : 'Inconnu', inline: true },
                );

            if (inviter) {
                embed.addFields({ name: '🙋 Ajouté par', value: `**${inviter.tag}**\nID: \`${inviter.id}\``, inline: true });
            } else {
                embed.addFields({ name: '🙋 Ajouté par', value: "`Inconnu (permissions du journal d'audit manquantes ou logs expirés)`", inline: true });
            }

            embed.addFields(
                { name: '📅 Serveur créé le', value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`, inline: true },
                { name: '🌍 Total de serveurs du bot', value: `\`${client.guilds.cache.size}\``, inline: true },
            );

            embed.setFooter({ text: `ID du serveur : ${guild.id}` });

            const ownerUser = await client.users.fetch(OWNER_ID).catch(() => null);
            if (ownerUser) {
                await ownerUser.send({ embeds: [embed] }).catch(e => {
                    console.error("Impossible d'envoyer le DM guildCreate (DMs fermés ?) :", e.message);
                });
            } else {
                console.error(`Impossible de récupérer l'utilisateur propriétaire (${OWNER_ID}) pour le DM guildCreate.`);
            }
        } catch (e) {
            console.error('Erreur log guildCreate :', e);
        }
    });

    // ── ➖ Bot retiré d'un serveur ──────────────────────────────
    client.on('guildDelete', async guild => {
        try {
            const OWNER_ID = '1252736157285093397';

            const embed = new EmbedBuilder()
                .setColor(0xED4245)
                .setTimestamp()
                .setAuthor({ name: "➖ Bot retiré d'un serveur" })
                .setThumbnail(guild.iconURL() ?? null)
                .addFields(
                    { name: '🏷️ Serveur', value: `**${guild.name}**\nID: \`${guild.id}\``, inline: true },
                    { name: '👥 Membres (avant de partir)', value: `\`${guild.memberCount}\``, inline: true },
                    { name: '🌍 Total de serveurs du bot', value: `\`${client.guilds.cache.size}\``, inline: true },
                )
                .setFooter({ text: `ID du serveur : ${guild.id}` });

            const ownerUser = await client.users.fetch(OWNER_ID).catch(() => null);
            if (ownerUser) {
                await ownerUser.send({ embeds: [embed] }).catch(e => {
                    console.error("Impossible d'envoyer le DM guildDelete (DMs fermés ?) :", e.message);
                });
            }
        } catch (e) {
            console.error('Erreur log guildDelete :', e);
        }
    });

    console.log('✅ Système de logs détaillé initialisé.');
}

module.exports = { registerLogHandlers, sendLog, getAuditActor, truncate };