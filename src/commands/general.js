const fs = require('fs');
const path = require('path');
const { SlashCommandBuilder, PermissionFlagsBits, EmbedBuilder, ChannelType, MessageFlags, ButtonStyle, ButtonBuilder, ActionRowBuilder, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } = require('discord.js');
const { store, persist } = require('../core/data');
const { getGuildConfig } = require('../core/config');
const { resolveYtChannelId, fetchLatestVideo } = require('../tasks/youtube');
const { resolveMedalUserId, fetchLatestClip: fetchLatestMedalClip } = require('../tasks/medal');
const { requirePremium } = require('../core/premium');
const { buildFormModal, pendingForms, pendingKey, buildFormManagerRows, normFormMeta, supprimerImageFormulaire } = require('../handlers/ticket');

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

function parseDureeConcours(str) {
  const regex = /(\d+)\s*(j|d|h|m|s)/gi;
  let total = 0, found = false, match;
  const MULT = { j: 86400000, d: 86400000, h: 3600000, m: 60000, s: 1000 };
  while ((match = regex.exec(str)) !== null) {
    found = true;
    total += parseInt(match[1], 10) * MULT[match[2].toLowerCase()];
  }
  return found ? total : null;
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
      .setColor(0x8FC3C8);
    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
  }),

  makeCommand('invite', '🚀 Invite ScaraBot sur ton serveur', null, async interaction => {
    // Bannière gif réutilisée depuis assets/standard.gif (même visuel que le panneau !panel).
    // Remplace ce fichier par un gif dédié si tu veux un visuel différent pour /invite.
    const bannerPath = path.join(__dirname, '..', '..', 'assets', 'standard.gif');
    const bannerDisponible = fs.existsSync(bannerPath);
    const banner = bannerDisponible ? new AttachmentBuilder(bannerPath, { name: 'invite.gif' }) : null;

    const embed = new EmbedBuilder()
      .setTitle('🚀 Invite ScaraBot')
      .setDescription(
        '**ScaraBot** débarque sur ton serveur : modération, tickets, XP, notifications, sondages et bien plus.\n\n' +
        '> Clique sur **Inviter le bot** ci-dessous pour l\'ajouter en quelques secondes.'
      )
      .setThumbnail(interaction.client.user.displayAvatarURL())
      .addFields(
        { name: '🛠️ Fonctionnalités', value: 'Modération • Tickets • XP • Notifications • Sondages', inline: false },
        { name: '🌐 Serveurs actifs', value: String(interaction.client.guilds.cache.size), inline: true },
      )
      .setColor(0xFC964B)
      .setFooter({ text: 'ScaraBot • Merci de nous faire confiance !', iconURL: interaction.client.user.displayAvatarURL() });
    if (bannerDisponible) embed.setImage('attachment://invite.gif');

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setLabel('Inviter le bot')
        .setEmoji('🔗')
        .setStyle(ButtonStyle.Link)
        .setURL(`https://discord.com/api/oauth2/authorize?client_id=${interaction.client.user.id}&permissions=8&scope=bot%20applications.commands`),
      new ButtonBuilder()
        .setLabel('Serveur support')
        .setEmoji('🛟')
        .setStyle(ButtonStyle.Link)
        .setURL('https://discord.gg/WecpyxrSBT'),
    );

    await interaction.reply({ embeds: [embed], components: [row], files: bannerDisponible ? [banner] : [] });
  }),

  makeCommand('formulaire', '📋 Créer et gérer un formulaire réutilisable', data => data
    .addSubcommand(sub => sub.setName('creer').setDescription('🔒 Admin • Créer un nouveau formulaire')
      .addStringOption(o => o.setName('nom').setDescription('Nom du formulaire').setRequired(true)))
    .addSubcommand(sub => sub.setName('liste').setDescription('🔒 Admin • Voir les formulaires créés'))
    .addSubcommand(sub => sub.setName('supprimer').setDescription('🔒 Admin • Supprimer un formulaire')
      .addStringOption(o => o.setName('nom').setDescription('Nom du formulaire').setRequired(true)))
    .addSubcommand(sub => sub.setName('repondre').setDescription('Remplir un formulaire')
      .addStringOption(o => o.setName('nom').setDescription('Nom du formulaire').setRequired(true))),
    async interaction => {
      const sub = interaction.options.getSubcommand();
      const gid = String(interaction.guild.id);
      const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);
      const slugify = nom => nom.trim().toLowerCase().replace(/\s+/g, '_');

      if (!store.formulaires) store.formulaires = {};
      if (!store.formulaires[gid]) store.formulaires[gid] = {};
      const registre = store.formulaires[gid];

      // ── Créer ────────────────────────────────────────
      if (sub === 'creer') {
        if (!isAdmin) return interaction.reply({ content: '❌ Réservé aux admins (permission "Gérer le serveur").', flags: MessageFlags.Ephemeral });

        const nom = interaction.options.getString('nom').trim();
        const slug = slugify(nom);
        const formKey = `standalone_${slug}`;

        if (!store.ticketForms[gid]) store.ticketForms[gid] = {};
        if (store.ticketForms[gid][formKey]) {
          const existant = normFormMeta(registre[slug]);
          return interaction.reply({ content: `⚠️ Un formulaire nommé **${existant?.nom || nom}** existe déjà.`, flags: MessageFlags.Ephemeral });
        }
        store.ticketForms[gid][formKey] = [];
        registre[slug] = { nom, image: null };
        persist('ticketForms');
        persist('formulaires');

        // Panneau de gestion — questions + image + publication (comme le système de tickets)
        const embed = new EmbedBuilder()
          .setTitle('📋 Gestion du formulaire')
          .setDescription(
            `Formulaire **${nom}**\n\n**Questions actuelles :** 0/50\n\n` +
            'Ajoute des questions, puis publie le formulaire pour laisser les membres le remplir en cliquant sur un bouton (comme pour les tickets).'
          )
          .setColor(0xFC964B);
        return interaction.reply({ embeds: [embed], components: buildFormManagerRows(formKey), flags: MessageFlags.Ephemeral });
      }

      // ── Liste ────────────────────────────────────────
      if (sub === 'liste') {
        if (!isAdmin) return interaction.reply({ content: '❌ Réservé aux admins (permission "Gérer le serveur").', flags: MessageFlags.Ephemeral });

        const slugs = Object.keys(registre);
        const lines = slugs.length
          ? slugs.map(slug => {
              const meta = normFormMeta(registre[slug]);
              const nbQuestions = (store.ticketForms[gid]?.[`standalone_${slug}`] || []).length;
              return `**${meta.nom}** — ${nbQuestions} question(s)${meta.image ? ' 🖼️' : ''}`;
            }).join('\n')
          : 'Aucun formulaire créé';
        return interaction.reply({ content: `📋 Formulaires :\n${lines}`, flags: MessageFlags.Ephemeral });
      }

      // ── Supprimer ────────────────────────────────────
      if (sub === 'supprimer') {
        if (!isAdmin) return interaction.reply({ content: '❌ Réservé aux admins (permission "Gérer le serveur").', flags: MessageFlags.Ephemeral });

        const nom = interaction.options.getString('nom').trim();
        const slug = slugify(nom);
        if (!registre[slug]) return interaction.reply({ content: '❌ Formulaire introuvable.', flags: MessageFlags.Ephemeral });

        const meta = normFormMeta(registre[slug]);
        supprimerImageFormulaire(meta.image);
        delete store.ticketForms[gid]?.[`standalone_${slug}`];
        delete registre[slug];
        persist('ticketForms');
        persist('formulaires');
        return interaction.reply({ content: `🗑️ Formulaire **${meta.nom}** supprimé.`, flags: MessageFlags.Ephemeral });
      }

      // ── Répondre ─────────────────────────────────────
      if (sub === 'repondre') {
        const nom = interaction.options.getString('nom').trim();
        const slug = slugify(nom);
        const formKey = `standalone_${slug}`;
        const fields = store.ticketForms[gid]?.[formKey] || [];
        const meta = normFormMeta(registre[slug]);

        if (!meta) return interaction.reply({ content: '❌ Formulaire introuvable.', flags: MessageFlags.Ephemeral });
        if (!fields.length) return interaction.reply({ content: '❌ Ce formulaire ne contient encore aucune question.', flags: MessageFlags.Ephemeral });

        const key = pendingKey(interaction.user.id, 'standalone', slug);
        pendingForms.set(key, {
          reasonLabel: meta.nom,
          reasonValue: slug,
          panelChannelId: 'standalone',
          allFields: fields,
          answers: {},
          page: 1,
          standalone: true,
          targetChannelId: interaction.channel.id,
        });
        return interaction.showModal(buildFormModal(meta.nom, fields, 1));
      }
    }),

  makeCommand('formulaire-modifier', '📋 Rouvrir le panneau de gestion d\'un formulaire existant', data => data
    .addStringOption(o => o.setName('nom').setDescription('Nom du formulaire').setRequired(true)),
    async interaction => {
      const gid = String(interaction.guild.id);
      const isAdmin = interaction.member.permissions.has(PermissionFlagsBits.ManageGuild);
      if (!isAdmin) return interaction.reply({ content: '❌ Réservé aux admins (permission "Gérer le serveur").', flags: MessageFlags.Ephemeral });

      const nom = interaction.options.getString('nom').trim();
      const slug = nom.trim().toLowerCase().replace(/\s+/g, '_');
      const formKey = `standalone_${slug}`;

      if (!store.formulaires?.[gid]?.[slug]) {
        return interaction.reply({ content: '❌ Formulaire introuvable. Utilise `/formulaire liste` pour voir les formulaires existants.', flags: MessageFlags.Ephemeral });
      }
      const meta = normFormMeta(store.formulaires[gid][slug]);
      const fields = store.ticketForms?.[gid]?.[formKey] || [];

      const embed = new EmbedBuilder()
        .setTitle('📋 Gestion du formulaire')
        .setDescription(
          `Formulaire **${meta.nom}**\n\n**Questions actuelles :** ${fields.length}/50\n` +
          `**Image :** ${meta.image ? '✅ Définie' : '❌ Aucune'}\n` +
          `**Apparence personnalisée :** ${(meta.title || meta.description || meta.color !== undefined) ? '✅ Configurée' : '❌ Par défaut'}\n\n` +
          'Utilise les boutons pour gérer les questions, l\'image et la publication.'
        )
        .setColor(meta.color ?? 0xFC964B);
      return interaction.reply({ embeds: [embed], components: buildFormManagerRows(formKey), flags: MessageFlags.Ephemeral });
    }, PermissionFlagsBits.ManageGuild),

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

  makeCommand('notification', '⭐ Premium • Gérer les notifications YouTube, Blog et Medal',
    data => data
      .addSubcommand(sub => sub.setName('ajouter').setDescription('⭐ Premium • Suivre une chaîne YouTube, un blog ou un profil Medal')
        .addStringOption(o => o.setName('plateforme').setDescription('Plateforme à suivre').setRequired(true)
          .addChoices(
            { name: 'YouTube', value: 'youtube' },
            { name: 'Blog', value: 'blog' },
            { name: 'Medal', value: 'medal' },
          ))
        .addStringOption(o => o.setName('url').setDescription('URL de la chaîne / du blog / du profil').setRequired(true))
        .addChannelOption(o => o.setName('salon').setDescription('Salon où poster les notifications').addChannelTypes(ChannelType.GuildText).setRequired(true)))
      .addSubcommand(sub => sub.setName('liste').setDescription('⭐ Premium • Voir les notifications suivies')
        .addStringOption(o => o.setName('plateforme').setDescription('Plateforme à afficher').setRequired(true)
          .addChoices(
            { name: 'YouTube', value: 'youtube' },
            { name: 'Blog', value: 'blog' },
            { name: 'Medal', value: 'medal' },
          )))
      .addSubcommand(sub => sub.setName('retirer').setDescription('⭐ Premium • Retirer une notification suivie')
        .addStringOption(o => o.setName('plateforme').setDescription('Plateforme concernée').setRequired(true)
          .addChoices(
            { name: 'YouTube', value: 'youtube' },
            { name: 'Blog', value: 'blog' },
            { name: 'Medal', value: 'medal' },
          ))
        .addIntegerOption(o => o.setName('numero').setDescription('Numéro (voir /notification liste)').setRequired(true))),
    async interaction => {
      const sub = interaction.options.getSubcommand();
      const platform = interaction.options.getString('plateforme');
      const bucketKeys = { youtube: 'ytNotifs', blog: 'blogNotifs', medal: 'medalNotifs' };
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

        if (platform === 'blog') {
          const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
          bucket.push({ url, channelId: channel.id });
          setGuildBucket(interaction.guild.id, bucketKey, bucket);
          return interaction.reply({ content: `✅ Blog enregistré, les notifications seront postées dans ${channel}.`, flags: MessageFlags.Ephemeral });
        }

        if (platform === 'medal') {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });

          const medalUserId = resolveMedalUserId(url);
          if (!medalUserId) {
            return interaction.editReply(
              '❌ **URL Medal invalide.**\n' +
              'Seul le format `https://medal.tv/users/ID` (ou l\'ID numérique seul) est accepté pour le moment. ' +
              'Va sur ton profil Medal, clique dessus depuis un clip pour obtenir cette URL avec ton ID numérique.'
            );
          }

          const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
          if (bucket.some(n => n.medalUserId === medalUserId && n.channelId === channel.id)) {
            return interaction.editReply('⚠️ Déjà suivi dans ce salon.');
          }

          const latest = await fetchLatestMedalClip(medalUserId);

          bucket.push({
            url,
            channelId: channel.id,
            medalUserId,
            lastClipId: latest ? latest.id : '',
          });
          setGuildBucket(interaction.guild.id, bucketKey, bucket);

          return interaction.editReply(`✅ Profil Medal enregistré, les notifications seront postées dans ${channel}.`);
        }
      }

      // ---------------------------
      // LISTE
      // ---------------------------
      else if (sub === 'liste') {
        const bucket = getGuildBucket(interaction.guild.id, bucketKey, []);
        const labels = { youtube: '📺 YouTube', blog: '📰 Blog', medal: '🎮 Medal' };
        const nameKeys = { youtube: 'channelName', blog: 'url', medal: 'url' };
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

  // ────────────────────────────────────────────────
  // PARTENARIAT — configuration (admin) + inscription (membres)
  // /partenariat-config : titre, description, image, rôle
  // /partner <nom> <lien> : inscription d'un partenaire
  // ────────────────────────────────────────────────
  makeCommand('partenariat-config', '⭐ Premium • Configurer le partenariat (titre, description, image, rôle)',
    data => data
      .addStringOption(o => o.setName('titre').setDescription('Titre du partenariat').setRequired(true))
      .addStringOption(o => o.setName('description').setDescription('Description du partenariat').setRequired(true))
      .addRoleOption(o => o.setName('role').setDescription('Rôle attribué aux partenaires').setRequired(true))
      .addAttachmentOption(o => o.setName('image').setDescription('Image / bannière du partenariat (optionnel)').setRequired(false)),
    async interaction => {
      const titre = interaction.options.getString('titre').trim().slice(0, 256);
      const description = interaction.options.getString('description').trim().slice(0, 1024);
      const role = interaction.options.getRole('role');
      const image = interaction.options.getAttachment('image');

      if (image && !image.contentType?.startsWith('image/')) {
        return interaction.reply({ content: '❌ Le fichier fourni n\'est pas une image valide.', flags: MessageFlags.Ephemeral });
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      let imagePath = null;
      if (image) {
        try {
          imagePath = await sauvegarderImagePlanificationLocalement(interaction.guild.id, 'partenariat', image);
        } catch (e) {
          console.error('[Partenariat] Erreur téléchargement image :', e.message);
          return interaction.editReply('❌ Échec du téléchargement de l\'image. Réessayez.');
        }
      }

      const cfg = ensureConfig(interaction.guild.id);
      // Supprime l'ancienne image si elle est remplacée
      if (cfg.partnership?.imagePath && cfg.partnership.imagePath !== imagePath && fs.existsSync(cfg.partnership.imagePath)) {
        try { fs.unlinkSync(cfg.partnership.imagePath); } catch (e) { console.error('[Partenariat] Erreur suppression ancienne image :', e.message); }
      }

      cfg.partnership = {
        titre,
        description,
        roleId: role.id,
        imagePath,
        updatedAt: Date.now(),
        updatedBy: interaction.user.id,
      };
      persist('config');

      await interaction.editReply({
        content:
          `✅ **Partenariat configuré !**\n` +
          `**Titre :** ${titre}\n` +
          `**Description :** ${description}\n` +
          `**Rôle :** ${role}\n` +
          `**Image :** ${image ? '✅ jointe' : '❌ aucune'}\n\n` +
          `Les membres peuvent maintenant utiliser \`/partner <nom> <lien>\` pour devenir partenaire.`,
      });
    }, PermissionFlagsBits.Administrator),

  makeCommand('partner', '🤝 Devenir partenaire (nom + lien Discord)',
    data => data
      .addStringOption(o => o.setName('nom').setDescription('Nom du partenaire / de ta structure').setRequired(true))
      .addStringOption(o => o.setName('lien').setDescription('Lien Discord (invitation, serveur…)').setRequired(true)),
    async interaction => {
      const nom = interaction.options.getString('nom').trim().slice(0, 100);
      const lien = interaction.options.getString('lien').trim();

      if (!/^https?:\/\/.+/i.test(lien)) {
        return interaction.reply({ content: '❌ Lien invalide : il doit commencer par `https://`.', flags: MessageFlags.Ephemeral });
      }

      const cfg = ensureConfig(interaction.guild.id);
      const partenariat = cfg.partnership;
      if (!partenariat?.roleId) {
        return interaction.reply({
          content: '❌ Le partenariat n\'est pas encore configuré. Un administrateur doit d\'abord utiliser `/partenariat-config`.',
          flags: MessageFlags.Ephemeral,
        });
      }

      const member = interaction.member;

      // 1) Attribue le rôle partenaire (si pas déjà possédé)
      if (!member.roles.cache.has(partenariat.roleId)) {
        try {
          await member.roles.add(partenariat.roleId);
        } catch (e) {
          console.error('[Partner] Erreur attribution rôle :', e.message);
          return interaction.reply({
            content: '❌ Impossible d\'attribuer le rôle partenaire (permissions du bot ?). Contactez un administrateur.',
            flags: MessageFlags.Ephemeral,
          });
        }
      }

      // 2) Enregistre / met à jour l'entrée du partenaire
      const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
      const existant = bucket.find(p => p.userId === interaction.user.id);
      if (existant) {
        existant.name = nom;
        existant.link = lien;
        existant.updatedAt = Date.now();
      } else {
        bucket.push({ userId: interaction.user.id, name: nom, link: lien, createdAt: Date.now() });
      }
      setGuildBucket(interaction.guild.id, 'partnerships', bucket);

      // 3) Annonce publique dans le salon avec le titre/description/image configurés
      const embed = new EmbedBuilder()
        .setTitle(partenariat.titre || '🤝 Nouveau partenaire !')
        .setDescription(
          `${partenariat.description ? `${partenariat.description}\n\n` : ''}` +
          `**${nom}** rejoint le partenariat !\n🔗 ${lien}`
        )
        .setColor(0x8FC3C8)
        .setFooter({ text: `Partenaire : ${interaction.user.tag}`, iconURL: interaction.user.displayAvatarURL() })
        .setTimestamp();

      const files = [];
      if (partenariat.imagePath && fs.existsSync(partenariat.imagePath)) {
        const nomFichier = path.basename(partenariat.imagePath);
        files.push(new AttachmentBuilder(partenariat.imagePath, { name: nomFichier }));
        embed.setImage(`attachment://${nomFichier}`);
      }

      try {
        await interaction.channel.send({ embeds: [embed], files });
      } catch (e) {
        console.error('[Partner] Erreur annonce :', e.message);
      }

      await interaction.reply({
        content: `✅ Bienvenue dans le partenariat **${nom}** ! Le rôle <@&${partenariat.roleId}> t'a été attribué.`,
        flags: MessageFlags.Ephemeral,
      });
    }),

  makeCommand('partenariat-liste', '⭐ Premium • Voir les partenaires enregistrés', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    const cfg = ensureConfig(interaction.guild.id);
    const lines = bucket.length
      ? bucket.map((p, i) => `\`${i + 1}\` **${p.name}** — ${p.link ? `[Lien](${p.link})` : '❌ aucun lien'} — <@${p.userId}>`).join('\n')
      : 'Aucun partenaire enregistré';
    await interaction.reply({
      content: `🤝 **${cfg.partnership?.titre || 'Partenariat'}**\n${lines}`,
      flags: MessageFlags.Ephemeral,
    });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-statistiques', '⭐ Premium • Voir les statistiques du partenariat', null, async interaction => {
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    const cfg = ensureConfig(interaction.guild.id);
    const roleInfo = cfg.partnership?.roleId ? `Rôle : <@&${cfg.partnership.roleId}>` : 'Rôle : ❌ non configuré';
    await interaction.reply({
      content: `📊 **${bucket.length}** partenaire(s) enregistré(s)\n${roleInfo}`,
      flags: MessageFlags.Ephemeral,
    });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-retirer', '⭐ Premium • Retirer un partenaire', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro (voir /partenariat-liste)').setRequired(true)), async interaction => {
    const idx = interaction.options.getInteger('numero') - 1;
    const bucket = getGuildBucket(interaction.guild.id, 'partnerships', []);
    const partner = bucket[idx];
    if (!partner) return interaction.reply({ content: '❌ Partenaire introuvable.', flags: MessageFlags.Ephemeral });

    // Retire aussi le rôle partenaire au membre si possible
    const cfg = ensureConfig(interaction.guild.id);
    if (cfg.partnership?.roleId) {
      try {
        const membre = await interaction.guild.members.fetch(partner.userId).catch(() => null);
        if (membre) await membre.roles.remove(cfg.partnership.roleId);
      } catch (e) { /* rôle déjà absent ou membre parti */ }
    }

    bucket.splice(idx, 1);
    setGuildBucket(interaction.guild.id, 'partnerships', bucket);
    await interaction.reply({ content: `🗑️ Partenaire **${partner.name}** retiré.`, flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  makeCommand('partenariat-reinitialiser', '⭐ Premium • Réinitialiser les statistiques à zéro', null, async interaction => {
    setGuildBucket(interaction.guild.id, 'partnerships', []);
    await interaction.reply({ content: '✅ Partenariats réinitialisés.', flags: MessageFlags.Ephemeral });
  }, PermissionFlagsBits.Administrator),

  // ────────────────────────────────────────────────
  // PARTENARIAT AUTOMATIQUE — /partenariat configurer
  // Dès qu'un lien d'invitation Discord est posté dans le salon
  // configuré, l'annonce est publiée automatiquement (voir
  // src/handlers/partnershipAuto.js pour la détection).
  // ────────────────────────────────────────────────
  makeCommand('partenariat', '🤝 Système de partenariat automatique (détection de lien d\'invitation)',
    data => data
      .addSubcommand(sub => sub.setName('configurer').setDescription('🔒 Admin • Configurer le salon de partenariat')
        .addChannelOption(o => o.setName('salon').setDescription('Salon surveillé : un lien d\'invitation posté ici déclenche l\'annonce').addChannelTypes(ChannelType.GuildText).setRequired(true))
        .addRoleOption(o => o.setName('role').setDescription('Rôle attribué automatiquement au partenaire').setRequired(false))
        .addStringOption(o => o.setName('titre').setDescription('Titre personnalisé de l\'annonce').setRequired(false))
        .addStringOption(o => o.setName('description').setDescription('Description personnalisée de l\'annonce').setRequired(false))
        .addAttachmentOption(o => o.setName('image').setDescription('Image / bannière de l\'annonce').setRequired(false))),
    async interaction => {
      const sub = interaction.options.getSubcommand();

      if (sub === 'configurer') {
        const salon = interaction.options.getChannel('salon');
        const role = interaction.options.getRole('role');
        const titre = interaction.options.getString('titre');
        const description = interaction.options.getString('description');
        const image = interaction.options.getAttachment('image');

        if (image && !image.contentType?.startsWith('image/')) {
          return interaction.reply({ content: '❌ Le fichier fourni n\'est pas une image valide.', flags: MessageFlags.Ephemeral });
        }

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const cfg = ensureConfig(interaction.guild.id);

        let imagePath = cfg.partenariatAuto?.imagePath || null;
        if (image) {
          try {
            imagePath = await sauvegarderImagePlanificationLocalement(interaction.guild.id, 'partenariat-auto', image);
          } catch (e) {
            console.error('[PartenariatAuto] Erreur téléchargement image :', e.message);
            return interaction.editReply('❌ Échec du téléchargement de l\'image. Réessayez.');
          }
        }

        cfg.partenariatAuto = {
          salonId: salon.id,
          roleId: role ? role.id : (cfg.partenariatAuto?.roleId || null),
          titre: titre ?? cfg.partenariatAuto?.titre ?? null,
          description: description ?? cfg.partenariatAuto?.description ?? null,
          imagePath,
          updatedAt: Date.now(),
          updatedBy: interaction.user.id,
        };
        persist('config');

        return interaction.editReply(
          `✅ **Partenariat automatique configuré !**\n` +
          `**Salon surveillé :** ${salon}\n` +
          `**Rôle attribué :** ${cfg.partenariatAuto.roleId ? `<@&${cfg.partenariatAuto.roleId}>` : '❌ aucun'}\n` +
          `**Titre :** ${cfg.partenariatAuto.titre || '*(par défaut)*'}\n` +
          `**Description :** ${cfg.partenariatAuto.description || '*(aucune)*'}\n` +
          `**Image :** ${cfg.partenariatAuto.imagePath ? '✅ définie' : '❌ aucune'}\n\n` +
          `Dès qu'un lien d'invitation Discord (\`discord.gg/...\`) sera posté dans ${salon}, l'annonce sera publiée automatiquement.`
        );
      }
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

makeCommand('concours', '⭐ Premium • Lancer un giveaway', null, async interaction => {
  const state = { prize: null, durationMs: null, durationLabel: null, winnersCount: null, roleId: null, winMessage: null };

  const buildEmbed = () => new EmbedBuilder()
    .setTitle('🎉 Configuration du giveaway')
    .setDescription('Clique sur un bouton pour définir chaque information, puis confirme.')
    .addFields(
      { name: '🎁 Lot', value: state.prize || '*Non défini*' },
      { name: '⏳ Durée', value: state.durationLabel || '*Non définie*', inline: true },
      { name: '🏆 Gagnants', value: state.winnersCount ? String(state.winnersCount) : '*Non défini*', inline: true },
      { name: '🔒 Rôle requis', value: state.roleId ? `<@&${state.roleId}>` : '*Aucun (facultatif)*', inline: true },
      { name: '💬 Message gagnant', value: state.winMessage || '*Par défaut (facultatif)*' },
    )
    .setColor(0xFC964B);

  const buildRows = () => [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('cc_lot').setLabel('Lot').setEmoji('🎁').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('cc_duree').setLabel('Durée').setEmoji('⏳').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('cc_gagnants').setLabel('Gagnants').setEmoji('🏆').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('cc_role').setLabel('Rôle').setEmoji('🔒').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('cc_message').setLabel('Message').setEmoji('💬').setStyle(ButtonStyle.Secondary),
    ),
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('cc_confirmer').setLabel('Confirmer').setEmoji('✅').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('cc_annuler').setLabel('Annuler').setEmoji('❌').setStyle(ButtonStyle.Danger),
    ),
  ];

  await interaction.reply({ embeds: [buildEmbed()], components: buildRows(), flags: MessageFlags.Ephemeral });
  const panelMsg = await interaction.fetchReply();

  const collector = panelMsg.createMessageComponentCollector({
    filter: i => i.user.id === interaction.user.id,
    time: 10 * 60 * 1000,
  });

  const demanderTexte = async (i, customId, titre, label, style = TextInputStyle.Short, valeurActuelle = '') => {
    const modal = new ModalBuilder().setCustomId(customId).setTitle(titre);
    const input = new TextInputBuilder().setCustomId('valeur').setLabel(label).setStyle(style).setRequired(true);
    if (valeurActuelle) input.setValue(String(valeurActuelle));
    modal.addComponents(new ActionRowBuilder().addComponents(input));
    await i.showModal(modal);
    try {
      return await i.awaitModalSubmit({ time: 5 * 60 * 1000, filter: m => m.user.id === interaction.user.id });
    } catch { return null; }
  };

  collector.on('collect', async i => {
    if (i.customId === 'cc_lot') {
      const s = await demanderTexte(i, 'cc_modal_lot', '🎁 Lot du giveaway', 'Quel est le lot à gagner ?', TextInputStyle.Short, state.prize);
      if (!s) return;
      state.prize = s.fields.getTextInputValue('valeur').trim().slice(0, 256);
      return s.update({ embeds: [buildEmbed()], components: buildRows() });
    }

    if (i.customId === 'cc_duree') {
      const s = await demanderTexte(i, 'cc_modal_duree', '⏳ Durée du giveaway', 'Ex. : 1j, 12h, 30m');
      if (!s) return;
      const brut = s.fields.getTextInputValue('valeur').trim();
      const ms = parseDureeConcours(brut);
      if (!ms || ms < 10000) return s.reply({ content: '❌ Durée invalide. Ex. : `1j`, `12h`, `30m`, `1j12h`.', flags: MessageFlags.Ephemeral });
      state.durationMs = ms;
      state.durationLabel = brut;
      return s.update({ embeds: [buildEmbed()], components: buildRows() });
    }

    if (i.customId === 'cc_gagnants') {
      const s = await demanderTexte(i, 'cc_modal_gagnants', '🏆 Nombre de gagnants', 'Combien de gagnants ?', TextInputStyle.Short, state.winnersCount);
      if (!s) return;
      const nb = parseInt(s.fields.getTextInputValue('valeur').trim(), 10);
      if (!nb || nb < 1) return s.reply({ content: '❌ Nombre invalide.', flags: MessageFlags.Ephemeral });
      state.winnersCount = nb;
      return s.update({ embeds: [buildEmbed()], components: buildRows() });
    }

    if (i.customId === 'cc_role') {
      const s = await demanderTexte(i, 'cc_modal_role', '🔒 Rôle requis (facultatif)', 'Mentionne le rôle ou son ID (vide = aucun)', TextInputStyle.Short, state.roleId ? `<@&${state.roleId}>` : '');
      if (!s) return;
      const brut = s.fields.getTextInputValue('valeur').trim();
      if (!brut) {
        state.roleId = null;
      } else {
        const idMatch = brut.match(/\d{15,25}/);
        const role = idMatch ? interaction.guild.roles.cache.get(idMatch[0]) : null;
        if (!role) return s.reply({ content: '❌ Rôle introuvable.', flags: MessageFlags.Ephemeral });
        state.roleId = role.id;
      }
      return s.update({ embeds: [buildEmbed()], components: buildRows() });
    }

    if (i.customId === 'cc_message') {
      const s = await demanderTexte(i, 'cc_modal_message', '💬 Message gagnant (facultatif)', 'Message envoyé au(x) gagnant(s)', TextInputStyle.Paragraph, state.winMessage);
      if (!s) return;
      state.winMessage = s.fields.getTextInputValue('valeur').trim().slice(0, 500);
      return s.update({ embeds: [buildEmbed()], components: buildRows() });
    }

    if (i.customId === 'cc_annuler') {
      collector.stop('annule');
      return i.update({ content: '❌ Création du giveaway annulée.', embeds: [], components: [] });
    }

    if (i.customId === 'cc_confirmer') {
      if (!state.prize || !state.durationMs || !state.winnersCount) {
        return i.reply({ content: '❌ Renseigne au moins le **Lot**, la **Durée** et les **Gagnants** avant de confirmer.', flags: MessageFlags.Ephemeral });
      }
      collector.stop('confirme');

      const finTimestamp = Math.floor((Date.now() + state.durationMs) / 1000);
      const giveawayEmbed = new EmbedBuilder()
        .setTitle('🎉 CONCOURS 🎉')
        .setDescription(
          `**Lot :** ${state.prize}\n**Gagnants :** ${state.winnersCount}\n` +
          `**Fin :** <t:${finTimestamp}:R>\n` +
          (state.roleId ? `**Rôle requis :** <@&${state.roleId}>\n` : '') +
          `\nClique sur 🎉 pour participer !`
        )
        .setColor(0xFC964B)
        .setFooter({ text: `Organisé par ${interaction.user.tag}` })
        .setTimestamp();

      const giveawayId = `${Date.now()}`;
      const joinRow = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`concours_join_${giveawayId}`).setLabel('Participer').setEmoji('🎉').setStyle(ButtonStyle.Primary),
      );
      const giveawayMessage = await interaction.channel.send({ embeds: [giveawayEmbed], components: [joinRow] });

      const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []);
      bucket.push({
        id: giveawayId, prize: state.prize, winnersCount: state.winnersCount,
        roleId: state.roleId || null, winMessage: state.winMessage || null,
        channelId: interaction.channel.id, messageId: giveawayMessage.id,
        hostId: interaction.user.id, participants: [], endsAt: Date.now() + state.durationMs, active: true,
      });
      setGuildBucket(interaction.guild.id, 'giveaways', bucket);

      setTimeout(() => terminerConcours(interaction.client, interaction.guild.id, giveawayId).catch(e => console.error('[Concours] Erreur:', e.message)), state.durationMs);

      await i.update({ content: `✅ Giveaway lancé dans ${interaction.channel} !`, embeds: [], components: [] });
    }
  });

  collector.on('end', async (_c, reason) => {
    if (reason === 'time') { try { await interaction.editReply({ content: '⌛ Temps écoulé.', embeds: [], components: [] }); } catch {} }
  });
}, PermissionFlagsBits.Administrator),

makeCommand('concours-liste', '⭐ Premium • Voir les giveaways actifs', null, async interaction => {
  const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []).filter(g => g.active);
  const lines = bucket.length
    ? bucket.map((g, i) => `\`${i + 1}\` ${g.prize} — ${g.winnersCount} gagnant(s), ${g.participants.length} participant(s) → <t:${Math.floor(g.endsAt / 1000)}:R>`).join('\n')
    : 'Aucun giveaway actif';
  await interaction.reply({ content: `🎁 Giveaways :\n${lines}`, flags: MessageFlags.Ephemeral });
}, PermissionFlagsBits.Administrator),

makeCommand('concours-retirage', '⭐ Premium • Retirer au sort un nouveau gagnant', data => data.addIntegerOption(o => o.setName('numero').setDescription('Numéro (parmi les giveaways terminés)').setRequired(true)), async interaction => {
  const idx = interaction.options.getInteger('numero') - 1;
  const bucket = getGuildBucket(interaction.guild.id, 'giveaways', []).filter(g => !g.active);
  const g = bucket[idx];
  if (!g) return interaction.reply({ content: '❌ Giveaway introuvable ou encore en cours.', flags: MessageFlags.Ephemeral });
  const pool = g.participants || [];
  if (!pool.length) return interaction.reply({ content: '❌ Aucun participant pour ce giveaway.', flags: MessageFlags.Ephemeral });
  const gagnant = pool[Math.floor(Math.random() * pool.length)];
  await interaction.reply({ content: `🎉 Nouveau gagnant pour **${g.prize}** : <@${gagnant}> !`, flags: MessageFlags.Ephemeral });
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

  makeCommand('suggestion', '⭐ Premium • Soumettre une suggestion au staff 💡', data => data
    .addStringOption(o => o.setName('suggestion').setDescription('Suggestion').setRequired(true))
    .addAttachmentOption(o => o.setName('image1').setDescription('Image 1 (optionnel)').setRequired(false))
    .addAttachmentOption(o => o.setName('image2').setDescription('Image 2 (optionnel)').setRequired(false))
    .addAttachmentOption(o => o.setName('image3').setDescription('Image 3 (optionnel)').setRequired(false))
    .addAttachmentOption(o => o.setName('image4').setDescription('Image 4 (optionnel)').setRequired(false)),
    async interaction => {
    const suggestion = interaction.options.getString('suggestion');
    const cfg = ensureConfig(interaction.guild.id);
    const channelId = cfg.suggestion_channel_id;
    if (!channelId) return interaction.reply({ content: '❌ Aucun salon de suggestions configuré.', flags: MessageFlags.Ephemeral });
    const channel = interaction.guild.channels.cache.get(String(channelId));
    if (!channel?.send) return interaction.reply({ content: '❌ Salon introuvable.', flags: MessageFlags.Ephemeral });

    const images = [];
    for (let i = 1; i <= 4; i++) {
      const img = interaction.options.getAttachment(`image${i}`);
      if (img) images.push(img);
    }
    for (const img of images) {
      if (!img.contentType?.startsWith('image/')) {
        return interaction.reply({ content: `❌ Le fichier « ${img.name} » n'est pas une image valide.`, flags: MessageFlags.Ephemeral });
      }
    }

    await channel.send({
      content: `💡 Suggestion de ${interaction.user.tag} : ${suggestion}`,
      files: images.map(img => ({ attachment: img.url, name: img.name })),
    });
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
      .setColor(0x8FC3C8);
    await message.channel.send({ embeds: [embed] });
  },

  message: async message => {
    if (!message.guild) return; // serveur uniquement
    if (!message.member?.permissions.has(PermissionFlagsBits.Administrator)) {
      return message.reply('❌ Vous n\'avez pas la permission.');
    }
    const text = message.content.slice('!message'.length).trim();
    const attachments = [...message.attachments.values()];

    if (!text && !attachments.length) {
      return message.reply('❌ Utilisez `!message votre texte` (vous pouvez aussi joindre un fichier : image, vidéo, audio…, avec ou sans texte).');
    }

    const payload = {};
    if (text) payload.content = text;
    if (attachments.length) payload.files = attachments.map(a => new AttachmentBuilder(a.url, { name: a.name }));

    await message.channel.send(payload);
    try {
      await message.delete();
    } catch (e) {
      console.error('Impossible de supprimer le message !message :', e.message);
    }
  },
};

async function terminerConcours(client, guildId, giveawayId) {
  const bucket = getGuildBucket(guildId, 'giveaways', []);
  const entry = bucket.find(g => g.id === giveawayId);
  if (!entry || !entry.active) return;
  entry.active = false;

  const channel = await client.channels.fetch(entry.channelId).catch(() => null);
  const message = channel ? await channel.messages.fetch(entry.messageId).catch(() => null) : null;

  const pool = [...(entry.participants || [])];
  const gagnants = [];
  const nb = Math.min(entry.winnersCount, pool.length);
  for (let i = 0; i < nb; i++) gagnants.push(pool.splice(Math.floor(Math.random() * pool.length), 1)[0]);

  const texte = gagnants.length ? gagnants.map(id => `<@${id}>`).join(', ') : 'Aucun participant valide 😢';

  if (message) {
    await message.edit({
      embeds: [new EmbedBuilder().setTitle('🎉 GIVEAWAY TERMINÉ 🎉')
        .setDescription(`**Lot :** ${entry.prize}\n**Gagnant(s) :** ${texte}`)
        .setColor(0x8FC3C8).setTimestamp()],
      components: [],
    }).catch(() => {});
  }
  if (gagnants.length && channel?.send) {
    await channel.send({ content: `🎉 Félicitations ${texte} ! Vous remportez **${entry.prize}** !${entry.winMessage ? `\n${entry.winMessage}` : ''}` }).catch(() => {});
  }
  setGuildBucket(guildId, 'giveaways', bucket);
}

module.exports = { commands, prefixCommands, getGuildBucket, setGuildBucket, terminerConcours };