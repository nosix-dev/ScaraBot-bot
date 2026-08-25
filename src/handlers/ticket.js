const {
    EmbedBuilder,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ChannelSelectMenuBuilder,
    ChannelType,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const { getGuildConfig } = require('../core/config');
const { store, persist } = require('../core/data');

// ────────────────────────────────────────────────
// Stockage local de l'image des formulaires autonomes (/formulaire)
// ────────────────────────────────────────────────
const DOSSIER_IMAGES_FORMULAIRE = path.join(__dirname, '..', 'data', 'form_images');

async function sauvegarderImageFormulaireLocalement(guildId, slug, attachment) {
    if (!fs.existsSync(DOSSIER_IMAGES_FORMULAIRE)) fs.mkdirSync(DOSSIER_IMAGES_FORMULAIRE, { recursive: true });

    const MIME_TO_EXT = {
        'image/png': '.png',
        'image/jpeg': '.jpg',
        'image/jpg': '.jpg',
        'image/gif': '.gif',
        'image/webp': '.webp',
    };
    const ext = MIME_TO_EXT[attachment.contentType?.toLowerCase()] || (path.extname(attachment.name || '') || '.png').toLowerCase();

    // Nettoie une éventuelle ancienne image (autre extension) pour ce formulaire
    for (const f of fs.readdirSync(DOSSIER_IMAGES_FORMULAIRE)) {
        if (f.startsWith(`${guildId}_${slug}.`)) {
            try { fs.unlinkSync(path.join(DOSSIER_IMAGES_FORMULAIRE, f)); } catch {}
        }
    }

    const nomFichier = `${guildId}_${slug}${ext}`;
    const cheminFichier = path.join(DOSSIER_IMAGES_FORMULAIRE, nomFichier);
    const res = await fetch(attachment.url);
    if (!res.ok) throw new Error(`Téléchargement image échoué (${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(cheminFichier, buffer);
    return nomFichier;
}

function supprimerImageFormulaire(nomFichier) {
    if (!nomFichier) return;
    const p = path.join(DOSSIER_IMAGES_FORMULAIRE, nomFichier);
    if (fs.existsSync(p)) {
        try { fs.unlinkSync(p); } catch {}
    }
}

// Normalise une entrée de store.formulaires[gid][slug] : accepte l'ancien
// format (simple chaîne = nom) comme le nouveau ({ nom, image }).
function normFormMeta(entry) {
    if (!entry) return null;
    if (typeof entry === 'string') return { nom: entry, image: null };
    return { image: null, ...entry };
}

const COLOR_MAP = {
    red: ButtonStyle.Danger,
    green: ButtonStyle.Success,
    blurple: ButtonStyle.Primary,
    grey: ButtonStyle.Secondary,
};

// ────────────────────────────────────────────────
// Construction des embeds / panneaux
// ────────────────────────────────────────────────
function hexToInt(hex) {
    if (!hex) return null;
    const clean = String(hex).replace('#', '').trim();
    if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
    return parseInt(clean, 16);
}

function buildTicketConfigEmbed(cfg, channelId) {
    const chKey = String(channelId);
    const reasons = cfg.ticket_reasons?.[chKey] || [];
    const refId = cfg.ticket_categories?.[chKey];
    const appearance = cfg.ticket_appearance?.[chKey];
    const claimEnabled = !!cfg.ticket_claim_enabled?.[chKey];
    return new EmbedBuilder()
        .setTitle('🎫 Gestion des tickets — ce salon')
        .setDescription(
            `**Raisons configurées ici :** ${reasons.length}\n` +
            `**Salon de référence :** ${refId ? `<#${refId}>` : '❌ Non défini'}\n` +
            `**Apparence personnalisée :** ${appearance ? '✅ Configurée ⭐' : '❌ Par défaut'}\n` +
            `**Bouton Claim :** ${claimEnabled ? '✅ Activé ⭐' : '❌ Désactivé'}\n\n` +
            'Utilise les boutons ci-dessous pour gérer les raisons de tickets pour ce salon.'
        )
        .setColor(0xFC964B);
}

function buildTicketConfigRows() {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_add_reason').setLabel('➕ Ajouter une raison').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId('ticket_remove_reason').setLabel('🗑️ Retirer une raison').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId('ticket_show_list').setLabel('📋 Voir la liste').setStyle(ButtonStyle.Primary),
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_choose_category').setLabel('📂 Choisir le salon de référence').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('ticket_publish_panel').setLabel('🎫 Publier le panneau').setStyle(ButtonStyle.Primary),
    );
    const row3 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_appearance').setLabel('🎨 Personnaliser l\'apparence').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('ticket_toggle_claim').setLabel('🖐️ Activer/Désactiver le Claim').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('ticket_set_image').setLabel('🖼️ Image du panneau').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId('ticket_open_msg').setLabel('✉️ Message d\'ouverture').setStyle(ButtonStyle.Secondary),
    );
    return [row1, row2, row3];
}

// Panneau de gestion d'un formulaire (questions + image + publication).
// Utilisé aussi bien pour les formulaires liés à un ticket que pour les
// formulaires autonomes (/formulaire) — les boutons Image/Publier ne
// s'affichent que pour ces derniers (formKey préfixé par "standalone_").
function buildFormManagerRows(formKey) {
    const row1 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ticket_form_add_field_${formKey}`).setLabel('➕ Ajouter une question').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`ticket_form_remove_field_${formKey}`).setLabel('🗑️ Retirer une question').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`ticket_form_edit_field_${formKey}`).setLabel('✏️ Modifier une question').setStyle(ButtonStyle.Primary),
    );
    const row2 = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ticket_form_list_fields_${formKey}`).setLabel('📋 Voir les questions').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`ticket_form_validate_${formKey}`).setLabel('✅ Valider le formulaire').setStyle(ButtonStyle.Success),
    );
    const rows = [row1, row2];
if (formKey.startsWith('standalone_')) {
    rows.push(new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`ticket_form_style_${formKey}`).setLabel('Personnaliser l\'apparence').setEmoji('🎨').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`ticket_form_image_${formKey}`).setLabel('🖼️ Image du formulaire').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`ticket_form_publish_${formKey}`).setLabel('📨 Publier le formulaire').setStyle(ButtonStyle.Primary),
    ));
}
    return rows;
}

function buildTicketReasonButtons(reasons, panelChannelId) {
    const rows = [];
    let row = new ActionRowBuilder();
    reasons.slice(0, 25).forEach((r, i) => {
        if (i > 0 && i % 5 === 0) {
            rows.push(row);
            row = new ActionRowBuilder();
        }
        const btn = new ButtonBuilder()
            .setCustomId(`ticket_reason_${panelChannelId}_${r.value}`)
            .setLabel(r.label.slice(0, 80))
            .setStyle(COLOR_MAP[r.color] || ButtonStyle.Primary);
        if (r.emoji) {
            try { btn.setEmoji(r.emoji); } catch { /* emoji invalide, ignoré */ }
        }
        row.addComponents(btn);
    });
    if (row.components.length) rows.push(row);
    return rows;
}

function buildCloseButtonRow() {
    return buildTicketActionRow(false);
}

function buildTicketActionRow(claimEnabled, claimedBy = null) {
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('ticket_close_btn').setLabel('Fermer le ticket').setEmoji('🔒').setStyle(ButtonStyle.Danger)
    );
    if (claimEnabled) {
        const claimBtn = new ButtonBuilder()
            .setCustomId('ticket_claim_btn')
            .setEmoji('🖐️')
            .setStyle(claimedBy ? ButtonStyle.Secondary : ButtonStyle.Primary)
            .setLabel(claimedBy ? 'Pris en charge' : 'Prendre en charge')
            .setDisabled(!!claimedBy);
        row.addComponents(claimBtn);
    }
    return row;
}

// ────────────────────────────────────────────────
// Création du salon de ticket
// ────────────────────────────────────────────────
async function createTicketChannel(interaction, reasonLabel, reasonValue, answers, cfg, guild, user, panelChannelId) {
    const chKey = String(panelChannelId);
    const categoryId = cfg.ticket_categories?.[chKey];
    if (!categoryId) {
        return interaction.followUp({ content: '❌ Catégorie de référence non configurée pour ce panneau.', flags: MessageFlags.Ephemeral });
    }
    const category = guild.channels.cache.get(categoryId);
    if (!category || category.type !== ChannelType.GuildCategory) {
        return interaction.followUp({ content: '❌ Catégorie de référence introuvable.', flags: MessageFlags.Ephemeral });
    }

    const channel = await guild.channels.create({
        name: `ticket-${user.username.toLowerCase()}-${reasonValue}`.slice(0, 100),
        type: ChannelType.GuildText,
        parent: category.id,
        topic: `Ticket de ${user.tag} | ${reasonLabel}`,
        permissionOverwrites: [
            { id: guild.roles.everyone.id, deny: ['ViewChannel'] },
            { id: user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
            { id: guild.members.me.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
        ],
        reason: `Ticket créé par ${user.tag}`,
    });

    if (!cfg.ticket_counts) cfg.ticket_counts = {};
    const countKey = `${chKey}_${reasonValue}`;
    cfg.ticket_counts[countKey] = (cfg.ticket_counts[countKey] || 0) + 1;
    cfg.ticket_open_count = (cfg.ticket_open_count || 0) + 1;
    persist('config');

    const appearance = cfg.ticket_appearance?.[chKey] || {};
    const remplacerVariables = (texte) => (texte || '')
        .replace(/\{membre\}/g, user.toString())
        .replace(/\{raison\}/g, reasonLabel);

    const titreOuverture = appearance.openTitle
        ? remplacerVariables(appearance.openTitle)
        : `🎫 Ticket – ${reasonLabel}`;
    const messageOuverture = appearance.openDescription
        ? remplacerVariables(appearance.openDescription)
        : `Merci ${user} !\n\n📋 **Récapitulatif de tes réponses :**`;

    const recap = new EmbedBuilder()
        .setTitle(titreOuverture)
        .setColor(appearance.color ?? 0xFC964B)
        .setTimestamp()
        .setDescription(messageOuverture);

    for (const [q, a] of Object.entries(answers)) {
        recap.addFields({ name: `❓ ${q}`, value: (a || '*(vide)*').slice(0, 1024), inline: false });
    }

    const claimEnabled = !!cfg.ticket_claim_enabled?.[chKey];
    await channel.send({ content: `${user}`, embeds: [recap], components: [buildTicketActionRow(claimEnabled)] });
    await interaction.followUp({ content: `✅ Ticket créé → ${channel}`, flags: MessageFlags.Ephemeral });
}

// ────────────────────────────────────────────────
// Formulaires dynamiques — modal de saisie (par groupes de 5)
// ────────────────────────────────────────────────
function buildFormModal(reasonLabel, fields, page) {
    const modal = new ModalBuilder()
        .setCustomId(`ticket_form_submit_${page}`)
        .setTitle(`🎫 ${reasonLabel.slice(0, 40)}${page > 1 ? ` (suite ${page})` : ''}`);
    fields.slice(0, 5).forEach((field, i) => {
        const input = new TextInputBuilder()
            .setCustomId(`field_${i}`)
            .setLabel((field.label || 'Question').slice(0, 45))
            .setStyle(field.style === 'paragraph' ? TextInputStyle.Paragraph : TextInputStyle.Short)
            .setRequired(field.required !== false)
            .setMaxLength(1024);
        if (field.placeholder) input.setPlaceholder(field.placeholder.slice(0, 100));
        modal.addComponents(new ActionRowBuilder().addComponents(input));
    });
    return modal;
}

// État temporaire en mémoire pour les formulaires multi-pages (par utilisateur+panneau+raison)
const pendingForms = new Map();

function pendingKey(userId, panelChannelId, reasonValue) {
    return `${userId}_${panelChannelId}_${reasonValue}`;
}

module.exports = {
    COLOR_MAP,
    hexToInt,
    buildTicketConfigEmbed,
    buildTicketConfigRows,
    buildTicketReasonButtons,
    buildCloseButtonRow,
    buildTicketActionRow,
    createTicketChannel,
    buildFormModal,
    buildFormManagerRows,
    pendingForms,
    pendingKey,
    DOSSIER_IMAGES_FORMULAIRE,
    sauvegarderImageFormulaireLocalement,
    supprimerImageFormulaire,
    normFormMeta,
};