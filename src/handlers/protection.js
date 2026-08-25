const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
    RoleSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    LabelBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    MessageFlags,
    PermissionFlagsBits,
    GuildVerificationLevel,
} = require('discord.js');
const { getGuildConfig, persist } = require('../core/config');
const { logInfraction } = require('../core/infractionLogger');

// ────────────────────────────────────────────────
// Suivi en mémoire (reset si le bot redémarre — comportement attendu,
// comme la plupart des bots de protection : pas besoin de persister
// des timestamps de spam/join).
// ────────────────────────────────────────────────
const joinTimestamps = new Map();   // guildId -> [timestamps]
const spamTracker = new Map();      // "guildId_userId" -> [timestamps]
const lockdowns = new Map();        // guildId -> { until, previousLevel }

const SPAM_MAX_MESSAGES = 6;
const SPAM_WINDOW_MS = 7000;
const SPAM_TIMEOUT_MS = 5 * 60 * 1000;

async function sendProtectionLog(guild, embed) {
    const cfg = getGuildConfig(guild.id);
    const channelId = cfg.protection_log_channel_id || cfg.log_channel_id;
    if (channelId) {
        const channel = guild.channels.cache.get(String(channelId));
        if (channel?.isTextBased?.()) {
            await channel.send({ embeds: [embed] }).catch(() => {});
        }
    }
    if (cfg.transparence_enabled && cfg.transparence_channel_id) {
        const publicChannel = guild.channels.cache.get(String(cfg.transparence_channel_id));
        if (publicChannel?.isTextBased?.()) {
            await publicChannel.send({ embeds: [embed] }).catch(() => {});
        }
    }
}

// ────────────────────────────────────────────────
// Âge minimum du compte
// ────────────────────────────────────────────────
async function checkAccountAge(member) {
    const cfg = getGuildConfig(member.guild.id);
    const minDays = Number(cfg.min_account_age_days) || 0;
    if (!minDays) return false;

    const ageDays = (Date.now() - member.user.createdTimestamp) / 86400000;
    if (ageDays >= minDays) return false;

    try {
        await member.kick(`Âge minimum du compte non atteint (${Math.floor(ageDays)}j < ${minDays}j requis)`);
    } catch (e) {
        console.error('Erreur kick âge minimum :', e.message);
        return false;
    }

    const embed = new EmbedBuilder()
        .setTitle('⏳ Âge minimum non respecté')
        .setDescription(`${member.user.tag} (\`${member.id}\`) a été expulsé — compte créé il y a **${Math.floor(ageDays)} jour(s)** (minimum requis : **${minDays}j**).`)
        .setColor(0xffa500)
        .setTimestamp();
    await sendProtectionLog(member.guild, embed);
    return true;
}

// ────────────────────────────────────────────────
// Auto RaidMode (anti-raid)
// ────────────────────────────────────────────────
async function checkRaidMode(member) {
    const cfg = getGuildConfig(member.guild.id);
    if (!cfg.raidmode_enabled) return false;

    const gid = String(member.guild.id);
    const now = Date.now();
    const windowMs = (cfg.raidmode_window_seconds || 30) * 1000;
    const list = (joinTimestamps.get(gid) || []).filter(t => now - t < windowMs);
    list.push(now);
    joinTimestamps.set(gid, list);

    const alreadyLocked = lockdowns.get(gid);
    if (alreadyLocked && alreadyLocked.until > now) {
        // Lockdown déjà actif : on sanctionne aussi ce nouvel arrivant
        await applyRaidAction(member, cfg);
        return true;
    }

    if (list.length < (cfg.raidmode_threshold || 10)) return false;

    // Seuil dépassé → activation du lockdown
    let previousLevel = null;
    try {
        previousLevel = member.guild.verificationLevel;
        if (cfg.raidmode_action === 'lockdown') {
            await member.guild.setVerificationLevel(GuildVerificationLevel.VeryHigh, 'Auto RaidMode — vague de connexions suspecte');
        }
    } catch (e) {
        console.error('Erreur activation lockdown RaidMode :', e.message);
    }

    const durationMs = (cfg.raidmode_duration_minutes || 15) * 60000;
    lockdowns.set(gid, { until: now + durationMs, previousLevel });

    setTimeout(async () => {
        const l = lockdowns.get(gid);
        if (!l) return;
        lockdowns.delete(gid);
        try {
            if (cfg.raidmode_action === 'lockdown' && l.previousLevel !== null) {
                await member.guild.setVerificationLevel(l.previousLevel, 'Fin du lockdown Auto RaidMode');
            }
        } catch (e) {
            console.error('Erreur fin de lockdown :', e.message);
        }
        const embed = new EmbedBuilder()
            .setTitle('🛡️ Auto RaidMode — fin du lockdown')
            .setDescription('Le lockdown automatique a été levé.')
            .setColor(0x8FC3C8)
            .setTimestamp();
        sendProtectionLog(member.guild, embed).catch(() => {});
    }, durationMs);

    const embed = new EmbedBuilder()
        .setTitle('🚨 Auto RaidMode déclenché')
        .setDescription(
            `**${list.length}** arrivées détectées en moins de **${cfg.raidmode_window_seconds}s**.\n` +
            `Action : **${cfg.raidmode_action}** • Durée du lockdown : **${cfg.raidmode_duration_minutes} min**`
        )
        .setColor(0xff0000)
        .setTimestamp();
    await sendProtectionLog(member.guild, embed);

    await applyRaidAction(member, cfg);
    return true;
}

async function applyRaidAction(member, cfg) {
    try {
        if (cfg.raidmode_action === 'kick') {
            await member.kick('Auto RaidMode — vague de connexions suspecte');
        } else if (cfg.raidmode_action === 'ban') {
            await member.ban({ reason: 'Auto RaidMode — vague de connexions suspecte' });
        }
        // action 'lockdown' : on ne sanctionne pas le membre, on relève juste le niveau de vérification du serveur
    } catch (e) {
        console.error('Erreur action RaidMode :', e.message);
    }
}

// ────────────────────────────────────────────────
// Captcha de vérification
// ────────────────────────────────────────────────
async function assignCaptcha(member) {
    const cfg = getGuildConfig(member.guild.id);
    if (!cfg.captcha_enabled || !cfg.captcha_role_id) return;

    const role = member.guild.roles.cache.get(String(cfg.captcha_role_id));
    if (!role) return;

    try {
        await member.roles.add(role, 'Captcha — en attente de vérification');
    } catch (e) {
        console.error('Erreur attribution rôle captcha :', e.message);
        return;
    }

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`protect_captcha_verify_${member.guild.id}`).setLabel('✅ Je ne suis pas un robot').setStyle(ButtonStyle.Success),
    );
    const embed = new EmbedBuilder()
        .setTitle('🔒 Vérification requise')
        .setDescription(`Bienvenue sur **${member.guild.name}** !\n\nClique sur le bouton ci-dessous pour prouver que tu es humain et accéder au serveur.`)
        .setColor(0x8FC3C8);

    try {
        await member.send({ embeds: [embed], components: [row] });
    } catch {
        const alert = new EmbedBuilder()
            .setTitle('⚠️ Captcha non envoyé')
            .setDescription(`Impossible d'envoyer le captcha en MP à ${member} (\`${member.id}\`) — ses messages privés sont fermés. Vérifie-le manuellement.`)
            .setColor(0xffa500)
            .setTimestamp();
        await sendProtectionLog(member.guild, alert);
    }
}

async function handleCaptchaVerify(interaction) {
    const guildId = interaction.customId.replace('protect_captcha_verify_', '');
    const guild = interaction.client.guilds.cache.get(guildId);
    if (!guild) {
        return interaction.reply({ content: '❌ Serveur introuvable (le bot ne s\'y trouve peut-être plus).', flags: MessageFlags.Ephemeral });
    }

    const member = await guild.members.fetch(interaction.user.id).catch(() => null);
    if (!member) {
        return interaction.reply({ content: '❌ Tu ne sembles plus être membre de ce serveur.', flags: MessageFlags.Ephemeral });
    }

    const cfg = getGuildConfig(guild.id);
    const role = cfg.captcha_role_id ? guild.roles.cache.get(String(cfg.captcha_role_id)) : null;
    if (role && member.roles.cache.has(role.id)) {
        try {
            await member.roles.remove(role, 'Captcha validé');
        } catch (e) {
            console.error('Erreur retrait rôle captcha :', e.message);
            return interaction.reply({ content: '❌ Impossible de te vérifier automatiquement (permissions du bot). Contacte un modérateur.', flags: MessageFlags.Ephemeral });
        }
    }

    await interaction.reply({ content: `✅ Vérifié ! Tu as maintenant accès à **${guild.name}**.`, flags: MessageFlags.Ephemeral });

    const embed = new EmbedBuilder()
        .setTitle('✅ Captcha validé')
        .setDescription(`${member} (\`${member.id}\`) a validé le captcha.`)
        .setColor(0x57F287)
        .setTimestamp();
    await sendProtectionLog(guild, embed);
}

// ────────────────────────────────────────────────
// Rôle de Tag (tag de serveur Discord)
// Fonctionnalité dépendante de l'exposition du champ "primaryGuild" par
// discord.js — best-effort : si le champ n'existe pas encore dans la
// version installée, cette vérification ne fait simplement rien.
// ────────────────────────────────────────────────
function getPrimaryGuildId(user) {
    const pg = user?.primaryGuild;
    if (!pg) return null;
    return pg.identityGuildId ?? pg.identity_guild_id ?? null;
}

async function checkTagRole(member) {
    const cfg = getGuildConfig(member.guild.id);
    if (!cfg.tag_role_enabled || !cfg.tag_role_id) return;

    const role = member.guild.roles.cache.get(String(cfg.tag_role_id));
    if (!role) return;

    const hasTag = getPrimaryGuildId(member.user) === member.guild.id;
    const hasRole = member.roles.cache.has(role.id);

    try {
        if (hasTag && !hasRole) await member.roles.add(role, 'Tag de serveur détecté');
        else if (!hasTag && hasRole) await member.roles.remove(role, 'Tag de serveur retiré');
    } catch (e) {
        console.error('Erreur rôle de tag :', e.message);
    }
}

// ────────────────────────────────────────────────
// Anti-spam (fréquence de messages)
// ────────────────────────────────────────────────
async function checkAntiSpam(message) {
    const cfg = getGuildConfig(message.guild.id);
    if (!cfg.antispam) return false;

    const key = `${message.guild.id}_${message.author.id}`;
    const now = Date.now();
    const list = (spamTracker.get(key) || []).filter(t => now - t < SPAM_WINDOW_MS);
    list.push(now);
    spamTracker.set(key, list);

    if (list.length < SPAM_MAX_MESSAGES) return false;
    spamTracker.set(key, []); // évite de re-sanctionner en boucle

    try {
        if (message.member?.moderatable) {
            await message.member.timeout(SPAM_TIMEOUT_MS, 'Anti-spam — envoi massif de messages');
        }
    } catch (e) {
        console.error('Erreur sanction anti-spam :', e.message);
    }

    const embed = new EmbedBuilder()
        .setTitle('🚫 Anti-spam déclenché')
        .setDescription(`${message.author} (\`${message.author.id}\`) a envoyé **${list.length}** messages en moins de **${SPAM_WINDOW_MS / 1000}s**.\nSanction : timeout 5 minutes.`)
        .setColor(0xff0000)
        .setTimestamp();
    await sendProtectionLog(message.guild, embed);
    return true;
}

// ────────────────────────────────────────────────
// Anti-@everyone / mention de masse
// ────────────────────────────────────────────────
async function checkAntiEveryone(message) {
    const cfg = getGuildConfig(message.guild.id);
    if (!cfg.antieveryone) return false;

    const mentionsEveryone = message.mentions.everyone;
    const massUserMentions = message.mentions.users.size >= 5;
    if (!mentionsEveryone && !massUserMentions) return false;

    const me = message.guild.members.me;
    if (message.deletable && me?.permissions.has(PermissionFlagsBits.ManageMessages)) {
        await message.delete().catch(() => {});
    }

    const embed = new EmbedBuilder()
        .setTitle('🔕 Anti-@everyone déclenché')
        .setDescription(`${message.author} (\`${message.author.id}\`) a envoyé un message contenant ${mentionsEveryone ? '**@everyone/@here**' : `**${message.mentions.users.size} mentions**`}.`)
        .setColor(0xff0000)
        .setTimestamp();
    await sendProtectionLog(message.guild, embed);
    return true;
}

// ────────────────────────────────────────────────
// HoneyPot (salon piège)
// ────────────────────────────────────────────────
async function checkHoneypot(message) {
    const cfg = getGuildConfig(message.guild.id);
    if (!cfg.honeypot_enabled || !cfg.honeypot_channel_id) return false;
    if (message.channel.id !== String(cfg.honeypot_channel_id)) return false;

    const member = message.member;
    if (member?.permissions?.has(PermissionFlagsBits.Administrator)) return false; // on épargne le staff

    if (message.deletable) await message.delete().catch(() => {});

    // Détermine l'action à appliquer selon la configuration
    const action = cfg.infraction_default_action || 'ban';
    const reason = 'HoneyPot — message envoyé dans le salon piège';
    let actionLabel = 'sanction appliquée';
    try {
        if (action === 'ban') {
            if (member?.bannable) await member.ban({ reason });
            actionLabel = 'a été banni';
        } else if (action === 'kick') {
            if (member?.kickable) await member.kick(reason);
            actionLabel = 'a été expulsé';
        } else if (action === 'timeout' || action === 'mute') {
            const minutes = Number(cfg.infraction_default_duration_minutes) || 10;
            const ms = minutes * 60 * 1000;
            if (member?.moderatable) await member.timeout(ms, reason);
            actionLabel = `mis en timeout (${minutes} min)`;
        } else if (action === 'warn') {
            // Pas de sanction, juste journaliser
            actionLabel = 'avertissement enregistré';
        } else {
            // fallback : ban
            if (member?.bannable) await member.ban({ reason });
            actionLabel = 'a été banni';
        }
    } catch (e) {
        console.error('Erreur sanction HoneyPot :', e.message);
    }

    // Journalise l'infraction via le logger centralisé
    try {
        await logInfraction(message.guild, {
            type: action === 'timeout' ? 'timeout' : (action || 'ban'),
            target: member?.user || message.author,
            moderator: message.client.user,
            reason: reason,
            duration: action === 'timeout' ? (cfg.infraction_default_duration_minutes ? `${cfg.infraction_default_duration_minutes} minute(s)` : null) : null,
        });
    } catch (e) {
        // ne bloque pas l'exécution si le logger échoue
        console.error('Erreur journalisation infraction HoneyPot :', e.message);
    }

    const embed = new EmbedBuilder()
        .setTitle('🍯 HoneyPot déclenché')
        .setDescription(`${message.author} (\`${message.author.id}\`) a écrit dans le salon piège et ${actionLabel}.`)
        .setColor(0xff0000)
        .setTimestamp();
    await sendProtectionLog(message.guild, embed);
    return true;
}

// ────────────────────────────────────────────────
// Cadenas sur les salons verrouillés (lockdown manuel)
// ────────────────────────────────────────────────
async function lockAllChannels(guild) {
    const cfg = getGuildConfig(guild.id);
    const everyoneId = guild.roles.everyone.id;
    const previousState = {};
    const lockedIds = [];

    const textChannels = guild.channels.cache.filter(c => c.isTextBased?.() && !c.isThread?.());
    for (const channel of textChannels.values()) {
        try {
            const overwrite = channel.permissionOverwrites.cache.get(everyoneId);
            const current = overwrite?.deny?.has(PermissionFlagsBits.SendMessages)
                ? 'deny'
                : (overwrite?.allow?.has(PermissionFlagsBits.SendMessages) ? 'allow' : 'neutral');
            previousState[channel.id] = current;
            await channel.permissionOverwrites.edit(everyoneId, { SendMessages: false }, { reason: 'Cadenas — verrouillage manuel du serveur' });
            lockedIds.push(channel.id);
        } catch (e) {
            console.error(`Erreur verrouillage salon ${channel.id} :`, e.message);
        }
    }

    cfg.lockdown_active = true;
    cfg.lockdown_channel_ids = lockedIds;
    cfg.lockdown_previous_state = previousState;
    persist('configuration');
}

async function unlockAllChannels(guild) {
    const cfg = getGuildConfig(guild.id);
    const everyoneId = guild.roles.everyone.id;
    const previousState = cfg.lockdown_previous_state || {};

    for (const channelId of cfg.lockdown_channel_ids || []) {
        const channel = guild.channels.cache.get(channelId);
        if (!channel) continue;
        try {
            const state = previousState[channelId] || 'neutral';
            if (state === 'neutral') {
                await channel.permissionOverwrites.edit(everyoneId, { SendMessages: null }, { reason: 'Cadenas — fin du verrouillage manuel' });
            } else {
                await channel.permissionOverwrites.edit(everyoneId, { SendMessages: state === 'allow' }, { reason: 'Cadenas — fin du verrouillage manuel' });
            }
        } catch (e) {
            console.error(`Erreur déverrouillage salon ${channelId} :`, e.message);
        }
    }

    cfg.lockdown_active = false;
    cfg.lockdown_channel_ids = [];
    cfg.lockdown_previous_state = {};
    persist('configuration');
}

async function toggleLockdown(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    await interaction.deferUpdate();
    if (cfg.lockdown_active) {
        await unlockAllChannels(interaction.guild);
        const embed = new EmbedBuilder().setTitle('🔓 Serveur déverrouillé').setDescription(`${interaction.user} a levé le verrouillage manuel des salons.`).setColor(0x57F287).setTimestamp();
        await sendProtectionLog(interaction.guild, embed);
    } else {
        await lockAllChannels(interaction.guild);
        const embed = new EmbedBuilder().setTitle('🔒 Serveur verrouillé').setDescription(`${interaction.user} a verrouillé manuellement tous les salons textuels.`).setColor(0xff0000).setTimestamp();
        await sendProtectionLog(interaction.guild, embed);
    }
    return interaction.editReply({ embeds: [buildProtectDashboard(interaction.guild)], components: buildProtectRows(interaction.guild) });
}

// ────────────────────────────────────────────────
// Authentification Manager (validation manuelle des nouveaux membres)
// ────────────────────────────────────────────────
async function assignAuthReview(member) {
    const cfg = getGuildConfig(member.guild.id);
    if (!cfg.auth_enabled || !cfg.auth_pending_role_id || !cfg.auth_review_channel_id) return;

    const role = member.guild.roles.cache.get(String(cfg.auth_pending_role_id));
    const channel = member.guild.channels.cache.get(String(cfg.auth_review_channel_id));
    if (!role || !channel?.isTextBased?.()) return;

    try {
        await member.roles.add(role, 'Authentification Manager — en attente de validation manuelle');
    } catch (e) {
        console.error('Erreur attribution rôle en attente (auth) :', e.message);
        return;
    }

    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`protect_auth_accept_${member.guild.id}_${member.id}`).setLabel('✅ Accepter').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`protect_auth_refuse_${member.guild.id}_${member.id}`).setLabel('❌ Refuser').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`protect_auth_double_${member.guild.id}_${member.id}`).setLabel('⚠️ Compte double').setStyle(ButtonStyle.Danger),
    );
        const embed = new EmbedBuilder()
            .setTitle('🪪 Nouveau membre en attente de validation')
            .setDescription(`${member} (\`${member.id}\`) a rejoint le serveur et attend une validation manuelle.`)
            .setThumbnail(member.user.displayAvatarURL())
            .setColor(0xFC964B)
            .setTimestamp();
    await channel.send({ embeds: [embed], components: [row] }).catch((e) => {
        console.error('Erreur envoi message revue Authentification Manager :', e?.message || e);
    });
}

async function resolveAuthReview(interaction, accepted) {
    const [, , , guildId, userId] = interaction.customId.split('_');
    const guild = interaction.client.guilds.cache.get(guildId);
    if (!guild) return interaction.reply({ content: '❌ Serveur introuvable.', flags: MessageFlags.Ephemeral });

    const member = await guild.members.fetch(userId).catch(() => null);
    const cfg = getGuildConfig(guild.id);

    if (!member) {
        return interaction.update({ content: '⚠️ Ce membre a déjà quitté le serveur.', embeds: [], components: [] });
    }

    if (accepted) {
        const role = cfg.auth_pending_role_id ? guild.roles.cache.get(String(cfg.auth_pending_role_id)) : null;
        if (role) await member.roles.remove(role, `Authentification acceptée par ${interaction.user.tag}`).catch(() => {});
        await interaction.update({ content: `✅ ${member} a été validé par ${interaction.user}.`, embeds: [], components: [] });
    } else {
        await member.kick(`Authentification refusée par ${interaction.user.tag}`).catch(() => {});
        await interaction.update({ content: `❌ ${member.user.tag} a été refusé et expulsé par ${interaction.user}.`, embeds: [], components: [] });
    }
}

async function resolveAuthDouble(interaction) {
    const parts = interaction.customId.split('_');
    const guildId = parts[3];
    const userId = parts[4];
    const guild = interaction.client.guilds.cache.get(guildId);
    if (!guild) return interaction.reply({ content: '❌ Serveur introuvable.', flags: MessageFlags.Ephemeral });

    const member = await guild.members.fetch(userId).catch(() => null);
    const cfg = getGuildConfig(guild.id);

    if (!member) {
        return interaction.update({ content: '⚠️ Ce membre a déjà quitté le serveur.', embeds: [], components: [] });
    }

    const reason = 'Compte double / Compromis — action prise par le staff via Auth Manager';
    try {
        await member.ban({ reason });
    } catch (e) {
        console.error('Erreur ban compte double :', e.message);
        return interaction.reply({ content: '❌ Impossible de bannir ce membre (permissions).', flags: MessageFlags.Ephemeral });
    }

    // journalise l'infraction
    try {
        await logInfraction(guild, { type: 'ban', target: member.user, moderator: interaction.user, reason });
    } catch (e) {
        console.error('Erreur journalisation compte double :', e.message);
    }

    return interaction.update({ content: `⚠️ ${member.user.tag} a été banni pour compte double/compromis par ${interaction.user}.`, embeds: [], components: [] });
}

// ────────────────────────────────────────────────
// Enregistrement des events
// ────────────────────────────────────────────────
function registerProtectionHandlers(client) {
    client.on('guildMemberAdd', async member => {
        try {
            if (member.user.bot) return;
            if (await checkRaidMode(member)) return; // membre déjà sanctionné par le raidmode
            if (await checkAccountAge(member)) return;
            await checkTagRole(member);
            await assignAuthReview(member); // mis en attente si l'Authentification Manager est actif
            await assignCaptcha(member);
        } catch (e) {
            console.error('Erreur handler protection (guildMemberAdd) :', e);
        }
    });

    client.on('guildMemberUpdate', async (oldMember, newMember) => {
        try {
            await checkTagRole(newMember);
        } catch (e) {
            console.error('Erreur handler protection (guildMemberUpdate) :', e);
        }
    });

    client.on('messageCreate', async message => {
        try {
            if (message.author.bot || !message.guild) return;
            if (await checkHoneypot(message)) return;
            if (await checkAntiEveryone(message)) return;
            await checkAntiSpam(message);
        } catch (e) {
            console.error('Erreur handler protection (messageCreate) :', e);
        }
    });

    console.log('✅ Système de protection (RaidMode / Captcha / Anti-spam / Rôle de tag) initialisé.');
}

// ────────────────────────────────────────────────
// Dashboard /protect-settings
// ────────────────────────────────────────────────
function buildProtectDashboard(guild) {
    const cfg = getGuildConfig(guild.id);
    const on = v => (v ? '🟢 Activé' : '🔴 Désactivé');
    const chan = id => (id ? `<#${id}>` : '❌ Non configuré');
    const role = id => (id ? `<@&${id}>` : '❌ Non configuré');

    return new EmbedBuilder()
        .setTitle('🛡️ Panneau de protection')
        .setDescription('Configure ici les systèmes de protection du serveur.\nClique sur un bouton pour ouvrir sa configuration.')
        .setColor(0xFC964B)
        .addFields(
            { name: '🚨 Auto RaidMode', value: `${on(cfg.raidmode_enabled)}\nSeuil : **${cfg.raidmode_threshold}** arrivées / **${cfg.raidmode_window_seconds}s**\nAction : **${cfg.raidmode_action}** • Durée : **${cfg.raidmode_duration_minutes} min**`, inline: true },
            { name: '🔒 Captcha', value: `${on(cfg.captcha_enabled)}\nRôle : ${role(cfg.captcha_role_id)}`, inline: true },
            { name: '⏳ Âge minimum', value: cfg.min_account_age_days ? `**${cfg.min_account_age_days}** jour(s)` : '❌ Aucun', inline: true },
            { name: '🚫 Anti-spam', value: on(cfg.antispam), inline: true },
            { name: '🔕 Anti-@everyone', value: on(cfg.antieveryone), inline: true },
            { name: '📋 Logs protection', value: chan(cfg.protection_log_channel_id || cfg.log_channel_id), inline: true },
            { name: '🚩 Signalements', value: `${on(cfg.signalement_enabled)}\nSalon : ${chan(cfg.signalement_channel_id)}`, inline: true },
            { name: '🏷️ Rôle de Tag', value: `${on(cfg.tag_role_enabled)}\nRôle : ${role(cfg.tag_role_id)}`, inline: true },
            { name: '📪 Fermeture des MP', value: on(cfg.dm_lock_enabled), inline: true },
            { name: '🔒 Cadenas (verrouillage manuel)', value: cfg.lockdown_active ? '🔴 Salons verrouillés' : '🟢 Salons déverrouillés', inline: true },
            { name: '🍯 HoneyPot', value: `${on(cfg.honeypot_enabled)}\nSalon : ${chan(cfg.honeypot_channel_id)}`, inline: true },
            { name: '⚠️ Sanctions', value: `Salon : ${chan(cfg.infraction_channel_id)}`, inline: true },
            { name: '📖 Transparence', value: `${on(cfg.transparence_enabled)}\nSalon : ${chan(cfg.transparence_channel_id)}`, inline: true },
            { name: '🪪 Authentification Manager', value: `${on(cfg.auth_enabled)}\nRôle attente : ${role(cfg.auth_pending_role_id)}\nSalon revue : ${chan(cfg.auth_review_channel_id)}\nDétection compte double : ${on(cfg.auth_double_detection_enabled)}`, inline: true },
        )
        .setFooter({ text: 'ScaraBot • Protection' });
}

function buildProtectRows(guild) {
    const cfg = getGuildConfig(guild.id);
    const simpleActive = Boolean(cfg.antispam && cfg.antieveryone && (cfg.raidmode_enabled || cfg.captcha_enabled));
    const row0 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_simple_btn').setLabel('🛡️ Mode Simple').setStyle(simpleActive ? ButtonStyle.Success : ButtonStyle.Secondary),
    );
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_raidmode_btn').setLabel('🚨 Auto RaidMode').setStyle(cfg.raidmode_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_captcha_btn').setLabel('🔒 Captcha').setStyle(cfg.captcha_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_minage_btn').setLabel('⏳ Âge minimum').setStyle(cfg.min_account_age_days ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_antispam_btn').setLabel('🚫 Anti-spam').setStyle(cfg.antispam ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_antieveryone_btn').setLabel('🔕 Anti-@everyone').setStyle(cfg.antieveryone ? ButtonStyle.Success : ButtonStyle.Secondary),
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_logs_btn').setLabel('📋 Logs').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_signalement_btn').setLabel('🚩 Signalements').setStyle(cfg.signalement_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_tagrole_btn').setLabel('🏷️ Rôle de Tag').setStyle(cfg.tag_role_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_dmlock_btn').setLabel('📪 Fermeture des MP').setStyle(cfg.dm_lock_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_lockdown_btn').setLabel('🔒 Cadenas').setStyle(cfg.lockdown_active ? ButtonStyle.Danger : ButtonStyle.Primary),
    );
    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_honeypot_btn').setLabel('🍯 HoneyPot').setStyle(cfg.honeypot_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_sanctions_btn').setLabel('⚠️ Sanctions').setStyle(cfg.infraction_channel_id ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_transparence_btn').setLabel('📖 Transparence').setStyle(cfg.transparence_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_auth_btn').setLabel('🪪 Authentification Manager').setStyle(cfg.auth_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('protect_mark_double_btn').setLabel('⚠️ Compte double').setStyle(cfg.auth_double_detection_enabled ? ButtonStyle.Success : ButtonStyle.Secondary),
    );
    return [row0, row1, row2, row3];
}

async function openMarkDoubleModal(interaction) {
    const modal = new ModalBuilder().setCustomId('protect_mark_double_modal').setTitle('⚠️ Marquer compte double / bannir');
    const idInput = new TextInputBuilder().setCustomId('double_user_id').setLabel('ID du membre').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(32);
    const reasonInput = new TextInputBuilder().setCustomId('double_reason').setLabel('Raison (optionnel)').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500);
    modal.addComponents(new ActionRowBuilder().addComponents(idInput), new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
}

async function submitMarkDoubleModal(interaction) {
    const guild = interaction.guild;
    const cfg = getGuildConfig(guild.id);
    const userId = interaction.fields.getTextInputValue('double_user_id').trim();
    const reason = interaction.fields.getTextInputValue('double_reason').trim() || 'Compte double/compromis (signalé via panneau)';
    if (!/^[0-9]{16,20}$/.test(userId)) {
        return interaction.reply({ content: '❌ ID invalide.', flags: MessageFlags.Ephemeral });
    }
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) return interaction.reply({ content: '❌ Membre introuvable sur ce serveur.', flags: MessageFlags.Ephemeral });
    try {
        await member.ban({ reason });
    } catch (e) {
        console.error('Erreur ban via mark double :', e.message);
        return interaction.reply({ content: '❌ Impossible de bannir ce membre (permissions).', flags: MessageFlags.Ephemeral });
    }
    try {
        await logInfraction(guild, { type: 'ban', target: member.user, moderator: interaction.user, reason });
    } catch (e) {
        console.error('Erreur journalisation mark double :', e.message);
    }
    return interaction.reply({ content: `✅ ${member.user.tag} banni et journalisé.`, flags: MessageFlags.Ephemeral });
}

async function toggleMarkDoubleDetection(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    cfg.auth_double_detection_enabled = !cfg.auth_double_detection_enabled;
    persist('configuration');
    const status = cfg.auth_double_detection_enabled ? '🟢 Activée' : '🔴 Désactivée';
    return interaction.update({ content: `⚠️ Détection compte double ${status}.`, embeds: [buildProtectDashboard(interaction.guild)], components: buildProtectRows(interaction.guild) });
}

async function handleSimpleProtectToggle(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    // Considère le mode simple actif si plusieurs protections de base sont activées
    const simpleActive = Boolean(cfg.antispam && cfg.antieveryone && (cfg.raidmode_enabled || cfg.captcha_enabled));
    if (simpleActive) {
        // Désactive les protections basiques
        cfg.antispam = false;
        cfg.antieveryone = false;
        cfg.raidmode_enabled = false;
        cfg.captcha_enabled = false;
        cfg.min_account_age_days = 0;
        cfg.tag_role_enabled = false;
        cfg.honeypot_enabled = false;
        persist('configuration');
        return interaction.update({ content: '🔴 Mode Simple désactivé : protections basiques désactivées.', embeds: [buildProtectDashboard(interaction.guild)], components: buildProtectRows(interaction.guild) });
    }

    // Active un ensemble de protections basiques avec des valeurs par défaut
    cfg.antispam = true;
    cfg.antieveryone = true;
    cfg.raidmode_enabled = true;
    cfg.raidmode_threshold = cfg.raidmode_threshold || 8;
    cfg.raidmode_window_seconds = cfg.raidmode_window_seconds || 20;
    cfg.raidmode_action = cfg.raidmode_action || 'kick';
    cfg.raidmode_duration_minutes = cfg.raidmode_duration_minutes || 15;
    cfg.min_account_age_days = cfg.min_account_age_days || 3;
    // Ne pas activer automatiquement le captcha ni le honeypot sans configuration (rôle/salon)
    cfg.captcha_enabled = cfg.captcha_role_id ? true : false;
    cfg.honeypot_enabled = cfg.honeypot_channel_id ? true : false;
    persist('configuration');
    return interaction.update({ content: '🟢 Mode Simple activé : protections basiques appliquées (tu peux affiner ensuite).', embeds: [buildProtectDashboard(interaction.guild)], components: buildProtectRows(interaction.guild) });
}

async function refreshDashboard(interaction) {
    return interaction.update({ embeds: [buildProtectDashboard(interaction.guild)], components: buildProtectRows(interaction.guild) });
}

async function toggleAndRefresh(interaction, field) {
    const cfg = getGuildConfig(interaction.guild.id);
    cfg[field] = !cfg[field];
    persist('configuration');
    return refreshDashboard(interaction);
}

// ── Auto RaidMode : modal de configuration ──
function buildRaidmodeModal(cfg) {
    const modal = new ModalBuilder().setCustomId('protect_raidmode_modal').setTitle('🚨 Auto RaidMode');

    const seuilInput = new TextInputBuilder().setCustomId('seuil').setStyle(TextInputStyle.Short)
        .setRequired(true).setMaxLength(3).setValue(String(cfg.raidmode_threshold ?? 10));
    const seuilLabel = new LabelBuilder().setLabel('Nombre d\'arrivées déclenchant le mode').setTextInputComponent(seuilInput);

    const fenetreInput = new TextInputBuilder().setCustomId('fenetre').setStyle(TextInputStyle.Short)
        .setRequired(true).setMaxLength(4).setValue(String(cfg.raidmode_window_seconds ?? 30));
    const fenetreLabel = new LabelBuilder().setLabel('Fenêtre de temps (secondes)').setTextInputComponent(fenetreInput);

    const dureeInput = new TextInputBuilder().setCustomId('duree').setStyle(TextInputStyle.Short)
        .setRequired(true).setMaxLength(4).setValue(String(cfg.raidmode_duration_minutes ?? 15));
    const dureeLabel = new LabelBuilder().setLabel('Durée du lockdown (minutes)').setTextInputComponent(dureeInput);

    const actionSelect = new StringSelectMenuBuilder().setCustomId('action').setRequired(true).setMinValues(1).setMaxValues(1)
        .addOptions(
            new StringSelectMenuOptionBuilder().setLabel('Expulser les nouveaux arrivants').setEmoji('👢').setValue('kick').setDefault(cfg.raidmode_action === 'kick'),
            new StringSelectMenuOptionBuilder().setLabel('Bannir les nouveaux arrivants').setEmoji('🔨').setValue('ban').setDefault(cfg.raidmode_action === 'ban'),
            new StringSelectMenuOptionBuilder().setLabel('Verrouiller le serveur (vérif. max)').setEmoji('🔒').setValue('lockdown').setDefault(cfg.raidmode_action === 'lockdown'),
            new StringSelectMenuOptionBuilder().setLabel('Désactiver le Auto RaidMode').setEmoji('🔴').setValue('off').setDefault(false),
        );
    const actionLabel = new LabelBuilder().setLabel('Action').setDescription('Que faire pendant la vague détectée ? (ou désactiver)').setStringSelectMenuComponent(actionSelect);

    modal.addLabelComponents(seuilLabel, fenetreLabel, dureeLabel, actionLabel);
    return modal;
}

async function openRaidmodeModal(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    return interaction.showModal(buildRaidmodeModal(cfg));
}

async function submitRaidmodeModal(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const seuil = parseInt(interaction.fields.getTextInputValue('seuil'), 10);
    const fenetre = parseInt(interaction.fields.getTextInputValue('fenetre'), 10);
    const duree = parseInt(interaction.fields.getTextInputValue('duree'), 10);
    let action;
    try { action = interaction.fields.getStringSelectValues('action')[0]; } catch { action = undefined; }

    if (action === 'off') {
        cfg.raidmode_enabled = false;
        persist('configuration');
        return interaction.reply({ content: '🔴 Auto RaidMode désactivé.', flags: MessageFlags.Ephemeral });
    }

    if (!Number.isFinite(seuil) || seuil < 2) return interaction.reply({ content: '❌ Le nombre d\'arrivées doit être un nombre ≥ 2.', flags: MessageFlags.Ephemeral });
    if (!Number.isFinite(fenetre) || fenetre < 5) return interaction.reply({ content: '❌ La fenêtre doit être un nombre de secondes ≥ 5.', flags: MessageFlags.Ephemeral });
    if (!Number.isFinite(duree) || duree < 1) return interaction.reply({ content: '❌ La durée doit être un nombre de minutes ≥ 1.', flags: MessageFlags.Ephemeral });

    cfg.raidmode_threshold = seuil;
    cfg.raidmode_window_seconds = fenetre;
    cfg.raidmode_duration_minutes = duree;
    if (action) cfg.raidmode_action = action;
    cfg.raidmode_enabled = true;
    persist('configuration');

    return interaction.reply({
        content: `✅ Auto RaidMode configuré et activé (seuil : **${seuil}** arrivées / **${fenetre}s**, action : **${cfg.raidmode_action}**, durée : **${duree} min**).`,
        flags: MessageFlags.Ephemeral,
    });
}

// ── Âge minimum : modal ──
async function openMinAgeModal(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const modal = new ModalBuilder().setCustomId('protect_minage_modal').setTitle('⏳ Âge minimum du compte');
    const input = new TextInputBuilder().setCustomId('jours').setStyle(TextInputStyle.Short)
        .setRequired(true).setMaxLength(4).setValue(String(cfg.min_account_age_days ?? 0));
    const label = new LabelBuilder().setLabel('Âge minimum en jours (0 = désactivé)').setTextInputComponent(input);
    modal.addLabelComponents(label);
    return interaction.showModal(modal);
}

async function submitMinAgeModal(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const jours = parseInt(interaction.fields.getTextInputValue('jours'), 10);
    if (!Number.isFinite(jours) || jours < 0) {
        return interaction.reply({ content: '❌ Indique un nombre de jours valide (0 pour désactiver).', flags: MessageFlags.Ephemeral });
    }
    cfg.min_account_age_days = jours;
    persist('configuration');
    return interaction.reply({
        content: jours > 0
            ? `✅ Âge minimum fixé à **${jours} jour(s)**. Les nouveaux comptes plus récents seront expulsés automatiquement.`
            : '✅ Âge minimum désactivé.',
        flags: MessageFlags.Ephemeral,
    });
}

// ── Captcha : sélection du rôle ──
async function openCaptchaConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new RoleSelectMenuBuilder().setCustomId('protect_captcha_role_select').setPlaceholder('Choisis le rôle "non vérifié"').setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_captcha_disable').setLabel('🔴 Désactiver le captcha').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `🔒 **Configuration du Captcha**\nChoisis le rôle attribué aux nouveaux membres en attendant leur vérification (ce rôle doit restreindre l'accès aux salons via les permissions).\n\nActuel : ${cfg.captcha_role_id ? `<@&${cfg.captcha_role_id}>` : 'aucun'} — ${cfg.captcha_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveCaptchaRole(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const roleId = interaction.values[0];
    cfg.captcha_role_id = roleId;
    cfg.captcha_enabled = true;
    persist('configuration');
    return interaction.update({ content: `✅ Captcha activé avec le rôle <@&${roleId}>.`, components: [] });
}

// ── Rôle de Tag : sélection du rôle ──
async function openTagRoleConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new RoleSelectMenuBuilder().setCustomId('protect_tagrole_role_select').setPlaceholder('Choisis le rôle à attribuer').setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_tagrole_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `🏷️ **Rôle de Tag**\nAttribue automatiquement un rôle aux membres ayant le tag de ce serveur sur leur profil.\n⚠️ Fonctionnalité dépendante de l'API Discord (peut ne pas fonctionner selon la version de discord.js installée).\n\nActuel : ${cfg.tag_role_id ? `<@&${cfg.tag_role_id}>` : 'aucun'} — ${cfg.tag_role_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveTagRole(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const roleId = interaction.values[0];
    cfg.tag_role_id = roleId;
    cfg.tag_role_enabled = true;
    persist('configuration');
    return interaction.update({ content: `✅ Rôle de Tag activé avec le rôle <@&${roleId}>.`, components: [] });
}

// ── Logs : sélection du salon ──
async function openLogsConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new ChannelSelectMenuBuilder().setCustomId('protect_logs_channel_select').setPlaceholder('Choisis le salon de logs').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_logs_disable').setLabel('🔴 Retirer').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `📋 **Logs de protection**\nChoisis le salon où seront envoyées les alertes (RaidMode, captcha, anti-spam, anti-@everyone...).\n\nActuel : ${cfg.protection_log_channel_id ? `<#${cfg.protection_log_channel_id}>` : (cfg.log_channel_id ? `<#${cfg.log_channel_id}> (log général)` : 'aucun')}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveLogsChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const channelId = interaction.values[0];
    cfg.protection_log_channel_id = channelId;
    persist('configuration');
    return interaction.update({ content: `✅ Logs de protection envoyés dans <#${channelId}>.`, components: [] });
}

// ── Signalements : sélection du salon ──
async function openSignalementConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new ChannelSelectMenuBuilder().setCustomId('protect_signalement_channel_select').setPlaceholder('Choisis le salon des signalements').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_signalement_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `🚩 **Signalements**\nChoisis le salon où arriveront les signalements faits via \`/report\`.\n\nActuel : ${cfg.signalement_channel_id ? `<#${cfg.signalement_channel_id}>` : 'aucun'} — ${cfg.signalement_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveSignalementChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const channelId = interaction.values[0];
    cfg.signalement_channel_id = channelId;
    cfg.signalement_enabled = true;
    persist('configuration');
    return interaction.update({ content: `✅ Signalements activés dans <#${channelId}>.`, components: [] });
}

// ── HoneyPot : sélection du salon piège ──
async function openHoneypotConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new ChannelSelectMenuBuilder().setCustomId('protect_honeypot_channel_select').setPlaceholder('Choisis le salon piège').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_honeypot_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `🍯 **HoneyPot**\nChoisis un salon "piège" invisible pour les membres normaux (masqué via les permissions). Tout message écrit dedans par quelqu'un hors staff entraîne un bannissement immédiat.\n\nActuel : ${cfg.honeypot_channel_id ? `<#${cfg.honeypot_channel_id}>` : 'aucun'} — ${cfg.honeypot_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveHoneypotChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const channelId = interaction.values[0];
    cfg.honeypot_channel_id = channelId;
    cfg.honeypot_enabled = true;
    persist('configuration');
    return interaction.update({ content: `✅ HoneyPot activé sur <#${channelId}>. Pense à masquer ce salon aux membres normaux dans ses permissions.`, components: [] });
}

// ── Sanctions : sélection du salon de journalisation des infractions ──
async function openSanctionsConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    // Propose à la fois : choisir le salon de logs ET définir l'action par défaut (Warn / Timeout / Kick / Ban / Mute)
    const actionSelect = new StringSelectMenuBuilder().setCustomId('protect_sanctions_action_select').setPlaceholder('Choisis l\'action par défaut pour les sanctions').setMinValues(1).setMaxValues(1)
        .addOptions(
            { label: 'Avertir (warn)', value: 'warn', description: 'Ne fait qu\'enregistrer/avertir', default: cfg.infraction_default_action === 'warn' },
            { label: 'Timeout (mute temporaire)', value: 'timeout', description: 'Met en timeout pour une durée définie', default: cfg.infraction_default_action === 'timeout' },
            { label: 'Mute (silence permanent)', value: 'mute', description: 'Mute sans durée', default: cfg.infraction_default_action === 'mute' },
            { label: 'Kick (expulsion)', value: 'kick', description: 'Expulse le membre', default: cfg.infraction_default_action === 'kick' },
            { label: 'Ban (bannissement)', value: 'ban', description: 'Bannit le membre', default: cfg.infraction_default_action === 'ban' },
        );
    const actionRow = new ActionRowBuilder().addComponents(actionSelect);

    const currentActionLabel = cfg.infraction_default_action ? `Action par défaut : **${cfg.infraction_default_action}**${cfg.infraction_default_duration_minutes ? ` — Durée timeout : ${cfg.infraction_default_duration_minutes} min` : ''}` : 'Action par défaut : aucune';

    return interaction.reply({
        content: `⚠️ **Sanctions**\nDéfinis l\'action par défaut pour les sanctions (les logs continueront d\'être envoyés dans le salon configuré dans les paramètres de modération).\n\nSalon de logs actuel : ${cfg.infraction_channel_id ? `<#${cfg.infraction_channel_id}>` : 'aucun'}\n${currentActionLabel}`,
        components: [actionRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveSanctionsAction(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const action = interaction.values[0];
    // Si action = timeout, demander une durée via modal
    if (action === 'timeout') {
        const modal = new ModalBuilder().setCustomId('protect_sanctions_timeout_modal').setTitle('Timeout — durée et raison');
        const durée = new TextInputBuilder().setCustomId('duree_minutes').setLabel('Durée en minutes').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(6).setValue(String(cfg.infraction_default_duration_minutes || 10));
        const raison = new TextInputBuilder().setCustomId('raison').setLabel('Raison par défaut (optionnel)').setStyle(TextInputStyle.Paragraph).setRequired(false).setMaxLength(500).setValue(cfg.infraction_default_reason || '');
        modal.addComponents(new ActionRowBuilder().addComponents(durée), new ActionRowBuilder().addComponents(raison));
        return interaction.showModal(modal);
    }

    cfg.infraction_default_action = action;
    // nettoie durée si non timeout
    if (action !== 'timeout') {
        cfg.infraction_default_duration_minutes = null;
        cfg.infraction_default_reason = null;
    }
    persist('configuration');
    return interaction.update({ content: `✅ Action par défaut enregistrée : **${action}**.`, components: [] });
}

async function submitSanctionsTimeoutModal(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const minutes = parseInt(interaction.fields.getTextInputValue('duree_minutes'), 10);
    const raison = interaction.fields.getTextInputValue('raison').trim() || null;
    if (!Number.isFinite(minutes) || minutes <= 0) return interaction.reply({ content: '❌ Durée invalide (minutes).', flags: MessageFlags.Ephemeral });
    cfg.infraction_default_action = 'timeout';
    cfg.infraction_default_duration_minutes = minutes;
    cfg.infraction_default_reason = raison;
    persist('configuration');
    return interaction.reply({ content: `✅ Timeout par défaut défini : ${minutes} minute(s).`, flags: MessageFlags.Ephemeral });
}

async function saveSanctionsChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const channelId = interaction.values[0];
    cfg.infraction_channel_id = channelId;
    persist('configuration');
    return interaction.update({ content: `✅ Sanctions journalisées dans <#${channelId}>.`, components: [] });
}

// ── Transparence : salon public des actions de protection ──
async function openTransparenceConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const select = new ChannelSelectMenuBuilder().setCustomId('protect_transparence_channel_select').setPlaceholder('Choisis le salon public de transparence').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const row = new ActionRowBuilder().addComponents(select);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_transparence_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `📖 **Transparence**\nChoisis un salon visible par les membres où seront republiées toutes les alertes de protection (RaidMode, HoneyPot, sanctions automatiques...), en plus du salon de logs staff.\n\nActuel : ${cfg.transparence_channel_id ? `<#${cfg.transparence_channel_id}>` : 'aucun'} — ${cfg.transparence_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [row, disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

async function saveTransparenceChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const channelId = interaction.values[0];
    cfg.transparence_channel_id = channelId;
    cfg.transparence_enabled = true;
    persist('configuration');
    return interaction.update({ content: `✅ Transparence activée : les alertes de protection seront aussi publiées dans <#${channelId}>.`, components: [] });
}

// ── Authentification Manager : rôle d'attente + salon de revue ──
async function openAuthConfig(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    const roleSelect = new RoleSelectMenuBuilder().setCustomId('protect_auth_role_select').setPlaceholder('Rôle attribué en attendant la validation').setMinValues(1).setMaxValues(1);
    const channelSelect = new ChannelSelectMenuBuilder().setCustomId('protect_auth_channel_select').setPlaceholder('Salon de revue pour le staff').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_auth_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    return interaction.reply({
        content: `🪪 **Authentification Manager**\nChaque nouveau membre reçoit un rôle "en attente" (qui doit restreindre l'accès via les permissions) jusqu'à validation manuelle par le staff dans le salon de revue.\n\nRôle d'attente : ${cfg.auth_pending_role_id ? `<@&${cfg.auth_pending_role_id}>` : 'aucun'}\nSalon de revue : ${cfg.auth_review_channel_id ? `<#${cfg.auth_review_channel_id}>` : 'aucun'}\nStatut : ${cfg.auth_enabled ? '🟢 Activé' : '🔴 Désactivé'}`,
        components: [new ActionRowBuilder().addComponents(roleSelect), new ActionRowBuilder().addComponents(channelSelect), disableRow],
        flags: MessageFlags.Ephemeral,
    });
}

function maybeEnableAuth(cfg) {
    if (cfg.auth_pending_role_id && cfg.auth_review_channel_id) cfg.auth_enabled = true;
}

async function saveAuthRole(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    cfg.auth_pending_role_id = interaction.values[0];
    maybeEnableAuth(cfg);
    persist('configuration');
    // Rebuild the config UI so the components remain available after saving
    const roleSelect = new RoleSelectMenuBuilder().setCustomId('protect_auth_role_select').setPlaceholder('Rôle attribué en attendant la validation').setMinValues(1).setMaxValues(1);
    const channelSelect = new ChannelSelectMenuBuilder().setCustomId('protect_auth_channel_select').setPlaceholder('Salon de revue pour le staff').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_auth_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    const content = cfg.auth_enabled
        ? `🪪 **Authentification Manager**\nChaque nouveau membre reçoit un rôle "en attente" (qui doit restreindre l'accès via les permissions).\n\nRôle d'attente : ${cfg.auth_pending_role_id ? `<@&${cfg.auth_pending_role_id}>` : 'aucun'}\nSalon de revue : ${cfg.auth_review_channel_id ? `<#${cfg.auth_review_channel_id}>` : 'aucun'}\nStatut : ${cfg.auth_enabled ? '🟢 Activé' : '🔴 Désactivé'}`
        : `✅ Rôle d'attente enregistré (<@&${cfg.auth_pending_role_id}>). Choisis aussi un salon de revue pour activer la fonctionnalité.`;
    return interaction.update({ content, components: [new ActionRowBuilder().addComponents(roleSelect), new ActionRowBuilder().addComponents(channelSelect), disableRow] });
}

async function saveAuthChannel(interaction) {
    const cfg = getGuildConfig(interaction.guild.id);
    cfg.auth_review_channel_id = interaction.values[0];
    maybeEnableAuth(cfg);
    persist('configuration');
    // Rebuild the config UI so the components remain available after saving
    const roleSelect = new RoleSelectMenuBuilder().setCustomId('protect_auth_role_select').setPlaceholder('Rôle attribué en attendant la validation').setMinValues(1).setMaxValues(1);
    const channelSelect = new ChannelSelectMenuBuilder().setCustomId('protect_auth_channel_select').setPlaceholder('Salon de revue pour le staff').setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1);
    const disableRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('protect_auth_disable').setLabel('🔴 Désactiver').setStyle(ButtonStyle.Danger),
    );
    const content = cfg.auth_enabled
        ? `🪪 **Authentification Manager**\nChaque nouveau membre reçoit un rôle "en attente" (qui doit restreindre l'accès via les permissions).\n\nRôle d'attente : ${cfg.auth_pending_role_id ? `<@&${cfg.auth_pending_role_id}>` : 'aucun'}\nSalon de revue : ${cfg.auth_review_channel_id ? `<#${cfg.auth_review_channel_id}>` : 'aucun'}\nStatut : ${cfg.auth_enabled ? '🟢 Activé' : '🔴 Désactivé'}`
        : `✅ Salon de revue enregistré (<#${cfg.auth_review_channel_id}>). Choisis aussi un rôle d'attente pour activer la fonctionnalité.`;
    return interaction.update({ content, components: [new ActionRowBuilder().addComponents(roleSelect), new ActionRowBuilder().addComponents(channelSelect), disableRow] });
}

// ────────────────────────────────────────────────
// Routeur des interactions "protect_*"
// ────────────────────────────────────────────────
async function routeProtectionInteraction(interaction) {
    try {
        const id = interaction.customId || '';
        console.log(`[DEBUG] routeProtectionInteraction called — id=${id} user=${interaction.user?.id} guild=${interaction.guild?.id} type=${interaction.type}`);

        if (interaction.isButton()) {
            if (id === 'protect_simple_btn') return handleSimpleProtectToggle(interaction);
            if (id.startsWith('protect_captcha_verify_')) return handleCaptchaVerify(interaction);
            if (id === 'protect_raidmode_btn') return openRaidmodeModal(interaction);
            if (id === 'protect_captcha_btn') return openCaptchaConfig(interaction);
            if (id === 'protect_minage_btn') return openMinAgeModal(interaction);
            if (id === 'protect_antispam_btn') return toggleAndRefresh(interaction, 'antispam');
            if (id === 'protect_antieveryone_btn') return toggleAndRefresh(interaction, 'antieveryone');
            if (id === 'protect_logs_btn') return openLogsConfig(interaction);
            if (id === 'protect_signalement_btn') return openSignalementConfig(interaction);
            if (id === 'protect_tagrole_btn') return openTagRoleConfig(interaction);
            if (id === 'protect_dmlock_btn') return toggleAndRefresh(interaction, 'dm_lock_enabled');
            if (id === 'protect_lockdown_btn') return toggleLockdown(interaction);
            if (id === 'protect_honeypot_btn') return openHoneypotConfig(interaction);
            if (id === 'protect_sanctions_btn') return openSanctionsConfig(interaction);
            if (id === 'protect_transparence_btn') return openTransparenceConfig(interaction);
            if (id === 'protect_auth_btn') return openAuthConfig(interaction);
            if (id.startsWith('protect_auth_accept_')) return resolveAuthReview(interaction, true);
            if (id.startsWith('protect_auth_refuse_')) return resolveAuthReview(interaction, false);
            if (id.startsWith('protect_auth_double_')) return resolveAuthDouble(interaction);
            if (id === 'protect_mark_double_btn') return toggleMarkDoubleDetection(interaction);

            if (id === 'protect_honeypot_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.honeypot_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 HoneyPot désactivé.', components: [] });
            }
            if (id === 'protect_transparence_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.transparence_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 Transparence désactivée.', components: [] });
            }
            if (id === 'protect_sanctions_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.infraction_channel_id = null;
                persist('configuration');
                return interaction.update({ content: '🔴 Salon des sanctions retiré.', components: [] });
            }
            if (id === 'protect_auth_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.auth_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 Authentification Manager désactivé.', components: [] });
            }

            if (id === 'protect_captcha_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.captcha_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 Captcha désactivé.', components: [] });
            }
            if (id === 'protect_tagrole_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.tag_role_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 Rôle de Tag désactivé.', components: [] });
            }
            if (id === 'protect_logs_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.protection_log_channel_id = null;
                persist('configuration');
                return interaction.update({ content: '🔴 Salon de logs de protection retiré.', components: [] });
            }
            if (id === 'protect_signalement_disable') {
                const cfg = getGuildConfig(interaction.guild.id);
                cfg.signalement_enabled = false;
                persist('configuration');
                return interaction.update({ content: '🔴 Signalements désactivés.', components: [] });
            }
        }

        if (interaction.isRoleSelectMenu()) {
            if (id === 'protect_captcha_role_select') return saveCaptchaRole(interaction);
            if (id === 'protect_tagrole_role_select') return saveTagRole(interaction);
            if (id === 'protect_auth_role_select') return saveAuthRole(interaction);
        }

        if (interaction.isChannelSelectMenu()) {
            if (id === 'protect_logs_channel_select') return saveLogsChannel(interaction);
            if (id === 'protect_signalement_channel_select') return saveSignalementChannel(interaction);
            if (id === 'protect_honeypot_channel_select') return saveHoneypotChannel(interaction);
            if (id === 'protect_sanctions_channel_select') return saveSanctionsChannel(interaction);
            if (id === 'protect_transparence_channel_select') return saveTransparenceChannel(interaction);
            if (id === 'protect_auth_channel_select') return saveAuthChannel(interaction);
        }

        if (interaction.isStringSelectMenu()) {
            if (id === 'protect_sanctions_action_select') return saveSanctionsAction(interaction);
        }

        if (interaction.isModalSubmit()) {
            if (id === 'protect_raidmode_modal') return submitRaidmodeModal(interaction);
            if (id === 'protect_minage_modal') return submitMinAgeModal(interaction);
            if (id === 'protect_sanctions_timeout_modal') return submitSanctionsTimeoutModal(interaction);
            if (id === 'protect_mark_double_modal') return submitMarkDoubleModal(interaction);
        }
    } catch (e) {
        console.error('Erreur routeProtectionInteraction :', e);
        if (!interaction.replied && !interaction.deferred) {
            await interaction.reply({ content: '❌ Une erreur est survenue.', flags: MessageFlags.Ephemeral }).catch(() => {});
        }
    }
}

module.exports = {
    registerProtectionHandlers,
    routeProtectionInteraction,
    buildProtectDashboard,
    buildProtectRows,
};