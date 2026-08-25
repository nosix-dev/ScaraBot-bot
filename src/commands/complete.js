const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ChannelType, MessageFlags, ButtonStyle, ButtonBuilder, ActionRowBuilder, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { store, persist } = require('../core/data');
const { getGuildConfig } = require('../core/config');
const { resolveYtChannelId, fetchLatestVideo } = require('../tasks/youtube');
const { resolveTwitchUser } = require('../tasks/twitch');
const { requirePremium } = require('../core/premium');

function makeCommand(name, description, builder, execute, perms = null) {
  const data = new SlashCommandBuilder().setName(name).setDescription(description);
  if (builder) builder(data);
  if (perms) data.setDefaultMemberPermissions(perms);
  return { data, execute };
}

function getGuildBucket(guildId, bucket, defaultValue = []) {
  const id = String(guildId);
  if (!store[bucket]) store[bucket] = {};
  if (!store[bucket][id]) store[bucket][id] = defaultValue;
  return store[bucket][id];
}

function setGuildBucket(guildId, bucket, value) {
  const id = String(guildId);
  if (!store[bucket]) store[bucket] = {};
  store[bucket][id] = value;
  persist(bucket);
}

function ensureConfig(guildId) {
  const cfg = getGuildConfig(guildId);
  return cfg;
}


// ────────────────────────────────────────────────
// Stockage local de l'image des messages planifiés
// (une URL d'attachment Discord peut expirer, donc on
// télécharge le fichier sur le disque comme pour les tickets)
// Le dossier n'est créé qu'à la volée (pas au chargement du fichier)
// pour éviter tout blocage au démarrage du bot.
// ────────────────────────────────────────────────
const DOSSIER_IMAGES_PLANIFICATION = path.join(__dirname, '..', 'data', 'scheduled_images');

async function sauvegarderImagePlanificationLocalement(guildId, scheduleId, attachment) {
  if (!fs.existsSync(DOSSIER_IMAGES_PLANIFICATION)) fs.mkdirSync(DOSSIER_IMAGES_PLANIFICATION, { recursive: true });

  // On se base sur le contentType réel détecté par Discord plutôt que sur l'extension
  // du nom de fichier, qui peut être trompeuse (ex. un .bmp renommé en .png).
  const MIME_TO_EXT = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
  };
  const ext = MIME_TO_EXT[attachment.contentType?.toLowerCase()] || (path.extname(attachment.name || '') || '.png').toLowerCase();
  const nomFichier = `${guildId}_${scheduleId}${ext}`;
  const cheminFichier = path.join(DOSSIER_IMAGES_PLANIFICATION, nomFichier);

  const res = await fetch(attachment.url);
  if (!res.ok) throw new Error(`Téléchargement image échoué (${res.status})`);
  const buffer = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(cheminFichier, buffer);
  return cheminFichier; // chemin complet, attendu par src/tasks/index.js (entry.imagePath)
}

function resolveTwitchChannelName(url) {
  const match = url.trim().match(/twitch\.tv\/([a-zA-Z0-9_]+)/i);
  return match ? match[1] : null;
}

function hexToColorInt(hex) {
  if (!hex) return null;
  const clean = String(hex).replace('#', '').trim();
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return parseInt(clean, 16);
}

const commands = [
  makeCommand('premium', 'Découvrez les avantages de ScaraBot Premium 💎', null, async interaction => {
    const embed = new EmbedBuilder()
      .setTitle('⭐ ScaraBot Premium')
      .setDescription('Débloquez des fonctionnalités avancées : sauvegardes, notifications, sondages, réponses automatiques, rôles par réaction et bien plus.')
      .setColor(0xFC964B);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('niveau', '⭐ Premium • Voir votre niveau et votre XP', null, async interaction => {
    const embed = new EmbedBuilder().setTitle('📊 Niveau').setDescription('Système d\'XP prêt à l\'emploi.').setColor(0xFC964B);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('classement', '⭐ Premium • Classement XP du serveur', null, async interaction => {
    const embed = new EmbedBuilder().setTitle('🏆 Classement XP').setDescription('Aucune donnée disponible pour le moment.').setColor(0xFC964B);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('vocal-temp-configurer', '⭐ Premium • Configurer les salons vocaux temporaires', null, async interaction => {
    const cfg = ensureConfig(interaction.guild.id);
    cfg.tempvoice_enabled = true;
    persist('config');
    await interaction.reply({ content: '✅ Salons vocaux temporaires activés.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('rappel', '⭐ Premium • Définir un rappel', data => data.addStringOption(o => o.setName('texte').setDescription('Texte du rappel').setRequired(true)).addStringOption(o => o.setName('temps').setDescription('Temps ex. : 10m').setRequired(true)), async interaction => {
    const text = interaction.options.getString('texte');
    const time = interaction.options.getString('temps');
    const bucket = getGuildBucket(interaction.guild.id, 'reminders', []);
    bucket.push({ id: `${Date.now()}`, text: text, time: time, userId: interaction.user.id });
    setGuildBucket(interaction.guild.id, 'reminders', bucket);
    await interaction.reply({ content: `⏰ Rappel enregistré : ${text}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('rappels', '⭐ Premium • Voir les rappels', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'reminders', []);
    const lines = bucket.length ? bucket.map((r, i) => `\`${i + 1}\` ${r.text} (${r.time})`).join('\n') : 'Aucun rappel';
    await interaction.reply({ content: `⏰ Rappels :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('rappel-retirer', '⭐ Premium • Retirer un rappel', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro du rappel').setRequired(true)), async interaction => {
    const num = interaction.options.getInteger('numero');
    const bucket = getGuildBucket(interaction.guild.id, 'reminders', []);
    if (!bucket[num - 1]) return interaction.reply({ content: '❌ Numéro invalide.', flags: MessageFlags.Ephemeral });
    bucket.splice(num - 1, 1);
    setGuildBucket(interaction.guild.id, 'reminders', bucket);
    await interaction.reply({ content: '🗑️ Rappel retiré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('evenement-creer', '⭐ Premium • Créer un événement', data => data.addStringOption(o => o.setName('nom').setDescription('Nom').setRequired(true)).addStringOption(o => o.setName('date').setDescription('Date').setRequired(true)), async interaction => {
    const events = getGuildBucket(interaction.guild.id, 'events', []);
    events.push({ name: interaction.options.getString('nom'), date: interaction.options.getString('date') });
    setGuildBucket(interaction.guild.id, 'events', events);
    await interaction.reply({ content: '✅ Événement enregistré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('evenements', '⭐ Premium • Voir les événements programmés', null, async interaction => {
    const events = getGuildBucket(interaction.guild.id, 'events', []);
    const lines = events.length ? events.map((e, i) => `\`${i + 1}\` ${e.name} — ${e.date}`).join('\n') : 'Aucun événement';
    await interaction.reply({ content: `📅 Événements :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('evenement-retirer', '⭐ Premium • Retirer un événement', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const events = getGuildBucket(interaction.guild.id, 'events', []);
    if (!events[idx]) return interaction.reply({ content: '❌ Événement introuvable.', flags: MessageFlags.Ephemeral });
    events.splice(idx, 1);
    setGuildBucket(interaction.guild.id, 'events', events);
    await interaction.reply({ content: '🗑️ Événement retiré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

makeCommand('planifier', '⭐ Premium • Planifier un message automatique et récurrent à heure fixe',
  data => data
    .addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true))
    .addIntegerOption(o => o.setName('intervalle').setDescription('Tous les combien (ex. : 1)').setRequired(true).setMinValue(1))
    .addStringOption(o => o.setName('unite').setDescription('Unité de récurrence').setRequired(true)
      .addChoices(
        { name: 'Secondes', value: 'second' },
        { name: 'Jours', value: 'day' },
        { name: 'Semaines', value: 'week' },
        { name: 'Mois', value: 'month' },
      ))
    .addStringOption(o => o.setName('message').setDescription('Message').setRequired(true))
    .addStringOption(o => o.setName('heure').setDescription('Heure de départ (format HH:MM) — ignorée si unité = Secondes').setRequired(false))
    .addAttachmentOption(o => o.setName('image').setDescription('Image à joindre au message (optionnel)').setRequired(false)),
  async interaction => {
    const channel = interaction.options.getChannel('salon');
    const interval = interaction.options.getInteger('intervalle');
    const unit = interaction.options.getString('unite');
    const message = interaction.options.getString('message');
    const timeInputRaw = interaction.options.getString('heure');
    const image = interaction.options.getAttachment('image');

    let hour = null;
    let minute = null;

    if (unit === 'second') {
      // Pas d'heure fixe nécessaire pour une récurrence en secondes : on ignore "heure" si fourni.
    } else if (!timeInputRaw) {
      return interaction.reply({
        content: '❌ Le champ `heure` est requis pour cette unité (uniquement facultatif avec `Secondes`).',
        flags: MessageFlags.Ephemeral,
      });
    } else {
      const match = timeInputRaw.trim().match(/^(\d{1,2})[h:](\d{2})$/i);
      if (!match) {
        return interaction.reply({
          content: '❌ Format d\'heure invalide. Utilisez le format `HH:MM` (ex. : `08:00` ou `20:30`).',
          flags: MessageFlags.Ephemeral,
        });
      }
      hour = parseInt(match[1], 10);
      minute = parseInt(match[2], 10);
      if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        return interaction.reply({
          content: '❌ Heure invalide. Les heures vont de 00 à 23 et les minutes de 00 à 59.',
          flags: MessageFlags.Ephemeral,
        });
      }
    }

    if (image && !image.contentType?.startsWith('image/')) {
      return interaction.reply({
        content: '❌ Le fichier fourni n\'est pas une image valide.',
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const UNIT_MS = {
      second: 1000,
      day: 24 * 60 * 60 * 1000,
      week: 7 * 24 * 60 * 60 * 1000,
      month: 30 * 24 * 60 * 60 * 1000, // approximation : 30 jours
    };
    const intervalMs = interval * UNIT_MS[unit];

    let nextRun;
    if (hour != null) {
      const now = new Date();
      nextRun = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hour, minute, 0, 0).getTime();
      if (nextRun <= Date.now()) nextRun += 24 * 60 * 60 * 1000; // si l'heure est déjà passée aujourd'hui, programmer pour demain
    } else {
      nextRun = Date.now() + intervalMs; // pas d'heure fixe : premier envoi après un intervalle
    }

    const scheduleId = `${Date.now()}`;
    let imagePath = null;
    if (image) {
      try {
        imagePath = await sauvegarderImagePlanificationLocalement(interaction.guild.id, scheduleId, image);
      } catch (e) {
        console.error('[Planifier] Erreur téléchargement image:', e.message);
        return interaction.editReply('❌ Échec du téléchargement de l\'image. Réessayez.');
      }
    }

    const scheduled = getGuildBucket(interaction.guild.id, 'scheduled', []);
    scheduled.push({
      id: scheduleId,
      message,
      channelId: channel.id,
      intervalMs,
      intervalValue: interval,
      intervalUnit: unit,
      hour,
      minute,
      imagePath,
      nextRun,
    });
    setGuildBucket(interaction.guild.id, 'scheduled', scheduled);

    const UNIT_LABEL = { second: 'seconde(s)', day: 'jour(s)', week: 'semaine(s)', month: 'mois' };
    const heureTexte = hour != null ? ` à **${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}**` : '';

    await interaction.editReply({
      content: `✅ Planifié : le message sera envoyé tous les **${interval} ${UNIT_LABEL[unit]}**${heureTexte} dans ${channel}${imagePath ? ' (avec image jointe)' : ''}.`,
    });
  }, PermissionFlagsBits.Administrator),

makeCommand('planification-liste', '⭐ Premium • Voir les messages planifiés', null, async interaction => {
    const scheduled = getGuildBucket(interaction.guild.id, 'scheduled', []);
    const UNIT_LABEL = { second: 'seconde(s)', day: 'jour(s)', week: 'semaine(s)', month: 'mois' };
    const lines = scheduled.length
      ? scheduled.map((s, i) => {
          const heureTexte = s.hour != null ? ` à **${String(s.hour).padStart(2, '0')}:${String(s.minute).padStart(2, '0')}**` : '';
          return `\`${i + 1}\` ${s.message} → <#${s.channelId}> (tous les **${s.intervalValue} ${UNIT_LABEL[s.intervalUnit]}**${heureTexte})${s.imagePath ? ' 📎' : ''}`;
        }).join('\n')
      : 'Aucun message planifié';

    await interaction.reply({ content: `📆 Messages planifiés :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

makeCommand('planification-retirer', '⭐ Premium • Retirer un message planifié', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const scheduled = getGuildBucket(interaction.guild.id, 'scheduled', []);
    if (!scheduled[idx]) return interaction.reply({ content: '❌ Message introuvable.', flags: MessageFlags.Ephemeral });

    const [removed] = scheduled.splice(idx, 1);
    setGuildBucket(interaction.guild.id, 'scheduled', scheduled);

    if (removed?.imagePath && fs.existsSync(removed.imagePath)) {
      try { fs.unlinkSync(removed.imagePath); } catch (e) { console.error('[Planifier] Erreur suppression image:', e.message); }
    }

    await interaction.reply({ content: '🗑️ Message planifié retiré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('purge-temp', '⭐ Premium • Supprimer automatiquement les messages après un délai',
    data => data
      .addIntegerOption(o => o.setName('duree').setDescription('Durée (dans l\'unité choisie)').setRequired(true).setMinValue(1))
      .addStringOption(o => o.setName('unite').setDescription('Unité de la durée').setRequired(true)
        .addChoices(
          { name: 'Secondes', value: 'second' },
          { name: 'Minutes', value: 'minute' },
          { name: 'Jours', value: 'day' },
          { name: 'Mois', value: 'month' },
        ))
      .addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)),
    async interaction => {
    const cfg = ensureConfig(interaction.guild.id);
    const duree = interaction.options.getInteger('duree');
    const unite = interaction.options.getString('unite');
    const UNIT_MS = { second: 1000, minute: 60 * 1000, day: 24 * 60 * 60 * 1000, month: 30 * 24 * 60 * 60 * 1000 }; // mois = approximation 30 jours
    cfg.temp_purge = { duration: duree, unit: unite, durationMs: duree * UNIT_MS[unite], channelId: interaction.options.getChannel('salon').id };
    persist('config');
    await interaction.reply({ content: '✅ Purge automatique configurée.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('purge-temp-liste', '⭐ Premium • Voir les salons avec purge automatique', null, async interaction => {
    const cfg = ensureConfig(interaction.guild.id);
    const UNIT_LABELS = { second: 'sec', minute: 'min', day: 'j', month: 'mois' };
    const info = cfg.temp_purge ? `<#${cfg.temp_purge.channelId}> (${cfg.temp_purge.duration} ${UNIT_LABELS[cfg.temp_purge.unit] || 'min'})` : 'Aucun';
    await interaction.reply({ content: `🧹 Purge automatique : ${info}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('purge-temp-retirer', '⭐ Premium • Désactiver la purge automatique d\'un salon', null, async interaction => {
    const cfg = ensureConfig(interaction.guild.id);
    delete cfg.temp_purge;
    persist('config');
    await interaction.reply({ content: '✅ Purge automatique retirée.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

makeCommand('roles-reaction', 'Gérer les rôles par bouton sur un message',
  data => data
    .addSubcommand(sub => sub.setName('ajouter').setDescription('Ajouter un bouton de rôle à un message')
      .addStringOption(o => o.setName('id-message').setDescription('ID du message cible').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Rôle à attribuer').setRequired(true))
      .addStringOption(o => o.setName('nom-bouton').setDescription('Texte affiché sur le bouton').setRequired(false))
      .addStringOption(o => o.setName('emoji').setDescription('Emoji du bouton').setRequired(false))
      .addStringOption(o => o.setName('couleur').setDescription('Couleur du bouton').setRequired(false)
        .addChoices(
          { name: 'Bleu (Primary)', value: 'Primary' },
          { name: 'Gris (Secondary)', value: 'Secondary' },
          { name: 'Vert (Success)', value: 'Success' },
          { name: 'Rouge (Danger)', value: 'Danger' },
        )))
    .addSubcommand(sub => sub.setName('retirer').setDescription('Retirer un bouton de rôle')
      .addIntegerOption(o => o.setName('numero').setDescription('Numéro (voir /roles-reaction liste)').setRequired(true)))
    .addSubcommand(sub => sub.setName('liste').setDescription('Voir les boutons de rôle configurés')),
  async interaction => {
    const sub = interaction.options.getSubcommand();
    const bucket = getGuildBucket(interaction.guild.id, 'buttonRoles', []);

    // ---------------------------
    // AJOUTER UN BOUTON
    // ---------------------------
    if (sub === 'ajouter') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const messageId = interaction.options.getString('id-message').trim();
      const role = interaction.options.getRole('role');
      const label = interaction.options.getString('nom-bouton') || role.name;
      const emoji = interaction.options.getString('emoji');
      const styleKey = interaction.options.getString('couleur') || 'Primary';

      let targetMessage;
      try {
        targetMessage = await interaction.channel.messages.fetch(messageId);
      } catch (e) {
        return interaction.editReply('❌ Message introuvable dans ce salon. Vérifiez l\'ID et le salon.');
      }

      // Vérification stricte : le bot doit être l'auteur
      if (targetMessage.author.id !== interaction.client.user.id) {
        return interaction.editReply(
          '❌ Ce message n\'a pas été envoyé par ScaraBot. Je ne peux ajouter des boutons qu\'à mes propres messages.'
        );
      }

      // Vérification des permissions
      const perms = interaction.channel.permissionsFor(interaction.client.user);
      if (!perms.has('ManageMessages')) {
        return interaction.editReply('❌ J\'ai besoin de la permission **Gérer les messages** dans ce salon.');
      }

      const entry = {
        id: `${Date.now()}`,
        messageId: targetMessage.id,
        channelId: interaction.channel.id,
        roleId: role.id,
        label,
        emoji: emoji || null,
        style: styleKey,
      };
      bucket.push(entry);
      setGuildBucket(interaction.guild.id, 'buttonRoles', bucket);

      const button = new ButtonBuilder()
        .setCustomId(`rolebtn_${entry.id}`)
        .setLabel(label)
        .setStyle(ButtonStyle[styleKey] || ButtonStyle.Primary);

      if (emoji) button.setEmoji(emoji);

      const existingRows = targetMessage.components.map(row => ActionRowBuilder.from(row));
      let lastRow = existingRows[existingRows.length - 1];

      if (!lastRow || lastRow.components.length >= 5) {
        lastRow = new ActionRowBuilder();
        existingRows.push(lastRow);
      }

      lastRow.addComponents(button);

      if (existingRows.length > 5) {
        return interaction.editReply('❌ Ce message a déjà trop de boutons (5 lignes max).');
      }

      try {
        await targetMessage.edit({ components: existingRows });
      } catch (e) {
        console.error('Erreur lors de la modification du message roles-react :', e.message);
        bucket.pop();
        setGuildBucket(interaction.guild.id, 'buttonRoles', bucket);
        return interaction.editReply('❌ Impossible de modifier ce message (permissions ou message non envoyé par le bot ?).');
      }

      await interaction.editReply(`✅ Bouton **${label}** → ${role} ajouté au message.`);
    }

    // ---------------------------
    // RETIRER UN BOUTON
    // ---------------------------
    else if (sub === 'retirer') {
      const idx = interaction.options.getInteger('numero') - 1;
      if (!bucket[idx]) return interaction.reply({ content: '❌ Entrée introuvable.', flags: MessageFlags.Ephemeral });

      const entry = bucket[idx];

      try {
        const channel = await interaction.guild.channels.fetch(entry.channelId);
        const msg = await channel.messages.fetch(entry.messageId);

        const rows = msg.components
          .map(row => ActionRowBuilder.from(row))
          .map(row => {
            row.components = row.components.filter(c => c.data.custom_id !== `rolebtn_${entry.id}`);
            return row;
          })
          .filter(row => row.components.length > 0);

        await msg.edit({ components: rows });
      } catch (e) {
        console.error('Erreur lors du retrait du bouton roles-react :', e.message);
      }

      bucket.splice(idx, 1);
      setGuildBucket(interaction.guild.id, 'buttonRoles', bucket);

      await interaction.reply({ content: '🗑️ Bouton de rôle retiré.', flags: MessageFlags.Ephemeral });
    }

    // ---------------------------
    // LISTE
    // ---------------------------
    else {
      const lines = bucket.length
        ? bucket.map((e, i) => `\`${i + 1}\` ${e.label} → <@&${e.roleId}> (message \`${e.messageId}\`)`).join('\n')
        : 'Aucun bouton configuré';

      await interaction.reply({ content: `🎭 Boutons de rôle :\n${lines}`, flags: MessageFlags.Ephemeral });
    }
  }, PermissionFlagsBits.Administrator),

makeCommand('notification', '⭐ Premium • Gérer les notifications YouTube, Twitch, Blog et Medal',
  data => data
    .addSubcommand(sub => sub.setName('ajouter').setDescription('⭐ Premium • Suivre une chaîne YouTube, Twitch, un blog ou un profil Medal')
      .addStringOption(o => o.setName('plateforme').setDescription('Plateforme à suivre').setRequired(true)
        .addChoices(
          { name: 'YouTube', value: 'youtube' },
          { name: 'Twitch', value: 'twitch' },
          { name: 'Blog', value: 'blog' },
          { name: 'Medal', value: 'medal' },
        ))
      .addStringOption(o => o.setName('url').setDescription('URL de la chaîne / du blog / du profil').setRequired(true))
      .addChannelOption(o => o.setName('salon').setDescription('Salon où poster les notifications').addChannelTypes(ChannelType.GuildText).setRequired(true)))
    .addSubcommand(sub => sub.setName('liste').setDescription('⭐ Premium • Voir les notifications suivies')
      .addStringOption(o => o.setName('plateforme').setDescription('Plateforme à afficher').setRequired(true)
        .addChoices(
          { name: 'YouTube', value: 'youtube' },
          { name: 'Twitch', value: 'twitch' },
          { name: 'Blog', value: 'blog' },
          { name: 'Medal', value: 'medal' },
        )))
    .addSubcommand(sub => sub.setName('retirer').setDescription('⭐ Premium • Retirer une notification suivie')
      .addStringOption(o => o.setName('plateforme').setDescription('Plateforme concernée').setRequired(true)
        .addChoices(
          { name: 'YouTube', value: 'youtube' },
          { name: 'Twitch', value: 'twitch' },
          { name: 'Blog', value: 'blog' },
          { name: 'Medal', value: 'medal' },
        ))
      .addIntegerOption(o => o.setName('numero').setDescription('Numéro (voir /notification liste)').setRequired(true))),
  async interaction => {
    const sub = interaction.options.getSubcommand();
    const platform = interaction.options.getString('plateforme');
    const bucketKeys = { youtube: 'ytNotifs', twitch: 'twitchNotifs', blog: 'blogNotifs', medal: 'medalNotifs' };
    const bucketKey = bucketKeys[platform];

    // ---------------------------
    // AJOUTER
    // ---------------------------
    if (sub === 'ajouter') {
      const url = interaction.options.getString('url').trim();
      const channel = interaction.options.getChannel('salon');

      if (platform === 'youtube') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (!url.includes('youtube.com') && !url.includes('youtu.be')) {
          return interaction.editReply('❌ URL YouTube invalide.');
        }

        const ytChannelId = await resolveYtChannelId(url);
        if (!ytChannelId) {
          return interaction.editReply(
            '❌ **URL YouTube invalide ou chaîne introuvable.**\n' +
            'Formats acceptés : `https://www.youtube.com/channel/...`, `https://www.youtube.com/@...`, `https://www.youtube.com/c/...`, `https://www.youtube.com/user/...`, `https://www.youtube.com/watch?v=...`, `https://youtu.be/...`, ou `https://www.youtube.com/shorts/...`'
          );
        }

        const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
        if (bucket.some(n => n.ytChannelId === ytChannelId && n.channelId === channel.id)) {
          return interaction.editReply('⚠️ Déjà suivie dans ce salon.');
        }

        const latest = await fetchLatestVideo(ytChannelId);
        const channelName = latest ? latest.author : url;

        bucket.push({
          url,
          channelId: channel.id,
          ytChannelId,
          channelName,
          lastVideoId: latest ? latest.id : '',
        });
        setGuildBucket(interaction.guild.id, bucketKey, bucket);

        return interaction.editReply(`✅ Notifications YouTube activées pour **${channelName}** dans ${channel} !`);
      }

      if (platform === 'twitch') {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const twitchName = resolveTwitchChannelName(url) || url.replace(/^@/, '').trim();
        if (!twitchName) return interaction.editReply('❌ URL Twitch invalide.');

        const user = await resolveTwitchUser(twitchName);
        if (!user) {
          return interaction.editReply(
            '❌ **Chaîne Twitch introuvable.**\n' +
            'Vérifie l\'URL, ou que les variables `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` sont bien configurées (API Twitch Helix officielle, aucun scraping).'
          );
        }

        const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
        if (bucket.some(n => n.twitchName?.toLowerCase() === user.login.toLowerCase() && n.channelId === channel.id)) {
          return interaction.editReply('⚠️ Déjà suivie dans ce salon.');
        }

        bucket.push({ twitchName: user.login, displayName: user.display_name, channelId: channel.id, wasLive: false });
        setGuildBucket(interaction.guild.id, bucketKey, bucket);

        return interaction.editReply(`✅ Notifications Twitch activées pour **${user.display_name}** dans ${channel} !`);
      }

      if (platform === 'blog') {
        const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
        bucket.push({ url, channelId: channel.id });
        setGuildBucket(interaction.guild.id, bucketKey, bucket);
        return interaction.reply({ content: `✅ Blog enregistré, les notifications seront postées dans ${channel}.`, flags: MessageFlags.Ephemeral });
      }

      if (platform === 'medal') {
        const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
        bucket.push({ url, channelId: channel.id });
        setGuildBucket(interaction.guild.id, bucketKey, bucket);
        return interaction.reply({ content: `✅ Profil Medal enregistré, les notifications seront postées dans ${channel}.`, flags: MessageFlags.Ephemeral });
      }
    }

    // ---------------------------
    // LISTE
    // ---------------------------
    else if (sub === 'liste') {
      const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
      const labels = { youtube: '📺 YouTube', twitch: '🟣 Twitch', blog: '📰 Blog', medal: '🎮 Medal' };
      const nameKeys = { youtube: 'channelName', twitch: 'displayName', blog: 'url', medal: 'url' };
      const nameKey = nameKeys[platform];

      const lines = bucket.length
        ? bucket.map((e, i) => `\`${i + 1}\` ${e[nameKey] || e.url} → ${e.channelId ? `<#${e.channelId}>` : '⚠️ aucun salon (entrée héritée)'}`).join('\n')
        : 'Aucune notification suivie';

      return interaction.reply({ content: `${labels[platform]} :\n${lines}`, flags: MessageFlags.Ephemeral });
    }

    // ---------------------------
    // RETIRER
    // ---------------------------
    else if (sub === 'retirer') {
      const idx = interaction.options.getInteger('numero') - 1;
      const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
      if (!bucket[idx]) return interaction.reply({ content: '❌ Entrée introuvable.', flags: MessageFlags.Ephemeral });
      bucket.splice(idx, 1);
      setGuildBucket(interaction.guild.id, bucketKey, bucket);
      return interaction.reply({ content: '🗑️ Notification retirée.', flags: MessageFlags.Ephemeral });
    }
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat', '⭐ Premium • Enregistrer un nouveau partenariat', data => data.addStringOption(o => o.setName('nom').setDescription('Nom').setRequired(true)).addStringOption(o => o.setName('lien').setDescription('Lien').setRequired(true)), async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    bucket.push({ name: interaction.options.getString('nom'), link: interaction.options.getString('lien') });
    setGuildBucket(interaction.guild.id, 'partnerships', bucket);
    await interaction.reply({ content: '✅ Partenariat enregistré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-liste', '⭐ Premium • Voir tous les partenariats enregistrés', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    const lines = bucket.length ? bucket.map((p, i) => `\`${i + 1}\` ${p.name} — ${p.link}`).join('\n') : 'Aucun partenariat';
    await interaction.reply({ content: `🤝 Partenariats :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-statistiques', '⭐ Premium • Voir les statistiques complètes des partenariats', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    await interaction.reply({ content: `📊 Partenariats : ${bucket.length}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-reinitialiser', '⭐ Premium • Réinitialiser les statistiques à zéro', null, async interaction => {
    setGuildBucket(interaction.guild.id, 'partnerships', []);
    await interaction.reply({ content: '✅ Partenariats réinitialisés.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('sondage', '⭐ Premium • Créer un sondage interactif', data => data.addStringOption(o => o.setName('question').setDescription('Question').setRequired(true)), async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'polls', []);
    bucket.push({ question: interaction.options.getString('question'), active: true });
    setGuildBucket(interaction.guild.id, 'polls', bucket);
    await interaction.reply({ content: '✅ Sondage enregistré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('sondage-fermer', '⭐ Premium • Clore un sondage', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const bucket = getGuildBucket(interaction.guild.id, 'polls', []);
    if (!bucket[idx]) return interaction.reply({ content: '❌ Sondage introuvable.', flags: MessageFlags.Ephemeral });
    bucket[idx].active = false;
    setGuildBucket(interaction.guild.id, 'polls', bucket);
    await interaction.reply({ content: '✅ Sondage clos.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('sondage-liste', '⭐ Premium • Voir les sondages actifs', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'polls', []);
    const lines = bucket.length ? bucket.map((p, i) => `\`${i + 1}\` ${p.question} (${p.active ? 'actif' : 'clos'})`).join('\n') : 'Aucun sondage';
    await interaction.reply({ content: `📊 Sondages :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('concours', '⭐ Premium • Lancer un giveaway', data => data.addStringOption(o => o.setName('nom').setDescription('Nom').setRequired(true)).addIntegerOption(o => o.setName('gagnants').setDescription('Nombre de gagnants').setRequired(true)), async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []);
    bucket.push({ name: interaction.options.getString('nom'), winners: interaction.options.getInteger('gagnants'), active: true });
    setGuildBucket(interaction.guild.id, 'giveaways', bucket);
    await interaction.reply({ content: '✅ Giveaway enregistré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('concours-retirage', '⭐ Premium • Retirer au sort un nouveau gagnant', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []);
    if (!bucket[idx]) return interaction.reply({ content: '❌ Giveaway introuvable.', flags: MessageFlags.Ephemeral });
    await interaction.reply({ content: `🎁 Giveaway \`${idx + 1}\` retiré au sort à nouveau.`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('concours-liste', '⭐ Premium • Voir les giveaways actifs', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []);
    const lines = bucket.length ? bucket.map((g, i) => `\`${i + 1}\` ${g.name} (${g.winners} gagnant(s))`).join('\n') : 'Aucun giveaway';
    await interaction.reply({ content: `🎁 Giveaways :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('serveur-statistiques', 'Voir les statistiques du serveur', null, async interaction => {
    const embed = new EmbedBuilder()
      .setTitle(`📊 Statistiques de ${interaction.guild.name}`)
      .addFields(
        { name: 'Membres', value: String(interaction.guild.memberCount), inline: true },
        { name: 'Salons', value: String(interaction.guild.channels.cache.size), inline: true },
        { name: 'Rôles', value: String(interaction.guild.roles.cache.size), inline: true },
      )
      .setColor(0xFC964B);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('membre-statistiques', 'Voir les statistiques d\'un membre', data => data.addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)), async interaction => {
    const member = interaction.options.getMember('membre');
    const embed = new EmbedBuilder()
      .setTitle(`📈 Statistiques de ${member.user.username}`)
      .addFields(
        { name: 'ID', value: String(member.id), inline: true },
        { name: 'Rôles', value: String(member.roles.cache.size), inline: true },
        { name: 'Arrivé le', value: `<t:${Math.floor(member.joinedAt / 1000)}:R>`, inline: true },
      )
      .setColor(0xFC964B);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('verrouiller', '🔒 Verrouiller un salon', data => data.addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)), async interaction => {
    const channel = interaction.options.getChannel('salon');
    await channel.permissionOverwrites.edit(interaction.guild.id, { SendMessages: false });
    await interaction.reply({ content: `🔒 Salon verrouillé : ${channel}.`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('deverrouiller', '🔓 Déverrouiller un salon', data => data.addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)), async interaction => {
    const channel = interaction.options.getChannel('salon');
    await channel.permissionOverwrites.delete(interaction.guild.id);
    await interaction.reply({ content: `🔓 Salon déverrouillé : ${channel}.`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('verrouillage-total', '🚨 Verrouiller TOUS les salons du serveur', null, async interaction => {
    for (const channel of interaction.guild.channels.cache.values()) {
      if (channel.isTextBased?.()) await channel.permissionOverwrites.edit(interaction.guild.id, { SendMessages: false });
    }
    await interaction.reply({ content: '🚨 Lockdown activé sur le serveur.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('deverrouillage-total', '✅ Déverrouiller TOUS les salons', null, async interaction => {
    for (const channel of interaction.guild.channels.cache.values()) {
      if (channel.isTextBased?.()) await channel.permissionOverwrites.delete(interaction.guild.id).catch(() => {});
    }
    await interaction.reply({ content: '✅ Lockdown désactivé.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('role-temporaire', 'Attribuer un rôle temporaire à un membre', data => data.addUserOption(o => o.setName('membre').setDescription('Membre').setRequired(true)).addRoleOption(o => o.setName('role').setDescription('Rôle').setRequired(true)).addIntegerOption(o => o.setName('minutes').setDescription('Durée').setRequired(true)), async interaction => {
    const member = interaction.options.getMember('membre');
    const role = interaction.options.getRole('role');
    const minutes = interaction.options.getInteger('minutes');
    try {
      await member.roles.add(role);
      const bucket = getGuildBucket(interaction.guild.id, 'tempRoles', []);
      bucket.push({ memberId: member.id, roleId: role.id, expiresAt: Date.now() + minutes * 60000 });
      setGuildBucket(interaction.guild.id, 'tempRoles', bucket);
      setTimeout(async () => { try { await member.roles.remove(role); } catch {} }, minutes * 60000);
      await interaction.reply({ content: `✅ Rôle temporaire attribué à ${member}.`, flags: MessageFlags.Ephemeral });
    } catch (e) {
      await interaction.reply({ content: `❌ Impossible d'attribuer le rôle temporaire. Vérifiez les permissions du bot.`, flags: MessageFlags.Ephemeral });
    }
  }, PermissionFlagsBits.Administrator),

  makeCommand('role-temporaire-liste', '📋 Voir les rôles temporaires actifs', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'tempRoles', []);
    const lines = bucket.length ? bucket.map((r, i) => `\`${i + 1}\` <@${r.memberId}> → <@&${r.roleId}>`).join('\n') : 'Aucun rôle temporaire';
    await interaction.reply({ content: `📋 Rôles temporaires :\n${lines}`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('role-temporaire-retirer', '🗑️ Retirer manuellement un rôle temporaire', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const bucket = getGuildBucket(interaction.guild.id, 'tempRoles', []);
    if (!bucket[idx]) return interaction.reply({ content: '❌ Entrée introuvable.', flags: MessageFlags.Ephemeral });
    bucket.splice(idx, 1);
    setGuildBucket(interaction.guild.id, 'tempRoles', bucket);
    await interaction.reply({ content: '🗑️ Rôle temporaire retiré.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

makeCommand('reglement', 'Publier le règlement avec sélection de rôle(s)',
    data => data.addAttachmentOption(o => o.setName('image').setDescription('Image à afficher en bas du règlement').setRequired(false)),
    async interaction => {
    }, PermissionFlagsBits.Administrator),

  makeCommand('config-annonce', 'Définir le salon pour les annonces globales', data => data.addChannelOption(o => o.setName('salon').setDescription('Salon').addChannelTypes(ChannelType.GuildText).setRequired(true)), async interaction => {
    const cfg = ensureConfig(interaction.guild.id);
    cfg.announce_channel_id = interaction.options.getChannel('salon').id;
    persist('config');
    await interaction.reply({ content: '✅ Salon d\'annonces défini.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('suggestion', '⭐ Premium • Soumettre une suggestion au staff 💡', data => data.addStringOption(o => o.setName('suggestion').setDescription('Suggestion').setRequired(true)), async interaction => {
    const suggestion = interaction.options.getString('suggestion');
    const cfg = ensureConfig(interaction.guild.id);
    const channelId = cfg.suggestion_channel_id;
    if (!channelId) return interaction.reply({ content: '❌ Aucun salon de suggestions configuré.', flags: MessageFlags.Ephemeral });
    const channel = interaction.guild.channels.cache.get(String(channelId));
    if (!channel?.send) return interaction.reply({ content: '❌ Salon introuvable.', flags: MessageFlags.Ephemeral });
    await channel.send(`💡 Suggestion de ${interaction.user.tag} : ${suggestion}`);
    await interaction.reply({ content: '✅ Suggestion envoyée.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('texte-vocal', '⭐ Premium • Convertir du texte en message vocal', data => data.addStringOption(o => o.setName('texte').setDescription('Texte').setRequired(true)), async interaction => {
    await interaction.reply({ content: interaction.options.getString('texte'), tts: true });
  }),
];

const prefixCommands = {
  fix_role: async message => {
    await message.reply('🔧 Réparation des rôles disponible depuis la nouvelle version JS.');
  },
  hug: async message => {
    await message.reply('💛 Câlin envoyé !');
  },
  hugs: async message => {
    await message.reply('💛 Câlin envoyé !');
  },
  comfort: async message => {
    await message.reply('🫶 Réconfort disponible.');
  },

  stats: async (message, client) => {
    if (message.guild) return; // MP uniquement
    if (message.author.id !== '1252736157285093397') return;
    const guilds = client.guilds.cache.sort((a, b) => b.memberCount - a.memberCount);
    const totalMembers = guilds.reduce((acc, g) => acc + g.memberCount, 0);
    const lines = guilds.map((g, index) => `\`${index + 1}.\` **${g.name}** — ${g.memberCount} membres | ID : \`${g.id}\``);
    const embed = new EmbedBuilder()
      .setTitle('📊 Statistiques ScaraBot')
      .setDescription(lines.slice(0, 25).join('\n'))
      .addFields(
        { name: '🌍 Serveurs', value: String(guilds.size), inline: true },
        { name: '👥 Total des membres', value: String(totalMembers), inline: true },
      )
      .setColor(0xFC964B);
    await message.channel.send({ embeds: [embed] });
  },

  premium: async message => {
    if (message.guild) return; // MP uniquement
    if (message.author.id !== '1252736157285093397') return;
    const users = store.premium.users || {};
    const lines = Object.entries(users).map(([id, entry]) =>
      `<@${id}> — ${entry.active ? '✅ actif' : '❌ inactif'}${entry.expires_at ? ` (expire <t:${Math.floor(new Date(entry.expires_at).getTime() / 1000)}:R>)` : ''}`
    );
    const embed = new EmbedBuilder()
      .setTitle('⭐ Membres Premium')
      .setDescription(lines.length ? lines.join('\n') : 'Aucun membre premium.')
      .setColor(0xFC964B);
    await message.channel.send({ embeds: [embed] });
  },

message: async message => {
    if (!message.guild) return; // serveur uniquement
    if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
      return message.reply('❌ Vous n\'avez pas la permission.');
    }
    const text = message.content.slice('!message'.length).trim();
    const images = [...message.attachments.values()].filter(a => a.contentType?.startsWith('image/'));

    if (!text && !images.length) {
      return message.reply('❌ Utilisez `!message votre texte` (vous pouvez aussi joindre une image, avec ou sans texte).');
    }

    const payload = {};
    if (text) payload.content = text;
    if (images.length) payload.files = images.map(a => new AttachmentBuilder(a.url, { name: a.name }));

    await message.channel.send(payload);
    try {
      await message.delete();
    } catch (e) {
      console.error('Impossible de supprimer le message !message :', e.message);
    }
  },
};

module.exports = { commands, prefixCommands };