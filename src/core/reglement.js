const {
    ActionRowBuilder,
    RoleSelectMenuBuilder,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    LabelBuilder,
    EmbedBuilder,
    MessageFlags,
} = require('discord.js');
const { obtenirConfigGuilde } = require('../core/config');
const { persister } = require('../core/data');
const { buildCouleurLabelComponents, resoudreCouleurDepuisModal } = require('../core/colorPalette');

const EMOJI_REGLEMENT = '✅';

// ────────────────────────────────────────────────
// Image en attente : la pièce jointe est fournie sur /reglement,
// mais l'embed n'est construit qu'à la soumission du modal (texte + délai).
// On la garde en mémoire le temps du flux (clé = guildId_userId), avec
// une expiration de sécurité pour ne pas la réutiliser si le flux est abandonné.
// ────────────────────────────────────────────────
const imagesEnAttente = new Map();
const DELAI_EXPIRATION_IMAGE_MS = 10 * 60 * 1000; // 10 minutes

function stockerImageReglement(guildId, userId, url) {
    const cle = `${guildId}_${userId}`;
    imagesEnAttente.set(cle, url);
    setTimeout(() => {
        // N'efface que si c'est toujours la même valeur (évite d'effacer une image
        // stockée entre-temps par une nouvelle exécution de /reglement)
        if (imagesEnAttente.get(cle) === url) imagesEnAttente.delete(cle);
    }, DELAI_EXPIRATION_IMAGE_MS);
}

function recupererEtEffacerImageReglement(guildId, userId) {
    const cle = `${guildId}_${userId}`;
    const url = imagesEnAttente.get(cle);
    imagesEnAttente.delete(cle);
    return url || null;
}

function construireLigneSelectionRole() {
    const select = new RoleSelectMenuBuilder()
        .setCustomId('reglement_role_select')
        .setPlaceholder('Choisir le(s) rôle(s) après acceptation (max 2)')
        .setMinValues(1)
        .setMaxValues(2);
    return new ActionRowBuilder().addComponents(select);
}

async function gererSelectionRoleReglement(interaction) {
    const idsRoles = interaction.values.slice(0, 2);
    const modal = new ModalBuilder()
        .setCustomId(`reglement_rules_modal_${idsRoles.join('_')}`)
        .setTitle('Créer le règlement');

    const config0 = obtenirConfigGuilde(interaction.guild.id);

    const titreInput = new TextInputBuilder()
        .setCustomId('titre')
        .setStyle(TextInputStyle.Short)
        .setMaxLength(256)
        .setRequired(false)
        .setPlaceholder('📜 Règlement du serveur');
    if (config0.rules_title) titreInput.setValue(String(config0.rules_title).slice(0, 256));
    const titreLabel = new LabelBuilder()
        .setLabel('Titre du règlement')
        .setTextInputComponent(titreInput);

    const contenuInput = new TextInputBuilder()
        .setCustomId('contenu')
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(30)
        .setMaxLength(3900)
        .setRequired(true);
    const contenuLabel = new LabelBuilder()
        .setLabel('Texte du règlement')
        .setTextInputComponent(contenuInput);

    const delaiInput = new TextInputBuilder()
        .setCustomId('delai')
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('0 = immédiat, ex: 10')
        .setRequired(false);
    const delaiLabel = new LabelBuilder()
        .setLabel('Délai avant attribution du rôle (secondes)')
        .setTextInputComponent(delaiInput);

    const { couleurLabel, couleurHexLabel } = buildCouleurLabelComponents(config0.rules_color);

    modal.addLabelComponents(titreLabel, contenuLabel, delaiLabel, couleurLabel, couleurHexLabel);
    await interaction.showModal(modal);
}

async function gererSoumissionModalReglement(interaction) {
    const idsRoles = interaction.customId.replace('reglement_rules_modal_', '').split('_').filter(Boolean);
    const roles = idsRoles.map(id => interaction.guild.roles.cache.get(id)).filter(Boolean);
    if (!roles.length) {
        return interaction.reply({ content: '❌ Rôle(s) introuvable(s), recommence avec /reglement.', flags: MessageFlags.Ephemeral });
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const config = obtenirConfigGuilde(interaction.guild.id);
    config.member_role_id = roles[0].id;
    config.member_role_id_2 = roles[1] ? roles[1].id : null;

    let titreSaisi = '';
    try { titreSaisi = interaction.fields.getTextInputValue('titre').trim(); } catch { /* champ absent sur d'anciens modals */ }
    if (titreSaisi) config.rules_title = titreSaisi;

    const contenu = interaction.fields.getTextInputValue('contenu');
    let delaiRaw = '0';
    try {
        delaiRaw = interaction.fields.getTextInputValue('delai') || '0';
    } catch { /* champ absent sur d'anciens modals, ignore */ }
    const delaiSecondes = Math.max(0, Math.min(3600, parseInt(delaiRaw, 10) || 0));
    config.rules_accept_delay = delaiSecondes;

    const couleurResolue = resoudreCouleurDepuisModal(interaction);
    if (couleurResolue === null) {
        return interaction.editReply({ content: '❌ Couleur invalide. Utilise un format hexadécimal, ex. : `8FC3C8`.' });
    }
    if (couleurResolue !== undefined) config.rules_color = couleurResolue;

    const nomsRoles = roles.map(r => r.name).join(' + ');

    const embed = new EmbedBuilder()
        .setTitle(config.rules_title || '📜 Règlement du serveur')
        .setDescription(contenu)
        .setColor(config.rules_color ?? 0xFC964B)
        .setTimestamp()
        .setFooter({ text: `Réagis avec ${EMOJI_REGLEMENT} pour obtenir le(s) rôle(s) : ${nomsRoles}` });

    const imageUrl = recupererEtEffacerImageReglement(interaction.guild.id, interaction.user.id);
    if (imageUrl) embed.setImage(imageUrl);

    const message = await interaction.channel.send({ embeds: [embed] });
    try {
        await message.react(EMOJI_REGLEMENT);
    } catch (erreur) {
        console.error('Erreur ajout réaction règlement:', erreur.message);
    }

    config.rules_message_id = message.id;
    config.rules_channel_id = message.channel.id;
    persister('configuration');

    await interaction.editReply({
        content: `✅ Règlement publié. Rôles : ${roles.map(r => `<@&${r.id}>`).join(' + ')}${delaiSecondes > 0 ? ` • Délai avant rôle : ${delaiSecondes}s` : ''}`,
    });
}

// Anti-doublon : évite qu'un même utilisateur déclenche plusieurs comptes à rebours
// s'il spam la réaction (retire puis remet, par ex.)
const acceptationEnAttente = new Set();

async function gererReactionReglement(reaction, utilisateur) {
    if (utilisateur.bot) return;
    if (reaction.partial) {
        try { await reaction.fetch(); } catch { return; }
    }
    if (reaction.emoji.name !== EMOJI_REGLEMENT) return;

    let message = reaction.message;
    if (message.partial) {
        try { message = await message.fetch(); } catch { return; }
    }
    if (!message.guild) return;

    const config = obtenirConfigGuilde(message.guild.id);
    if (String(config.rules_message_id) !== String(message.id)) return;

    const idsRoles = [config.member_role_id, config.member_role_id_2].filter(Boolean);
    if (!idsRoles.length) return;

    const rolesAAssigner = idsRoles.map(id => message.guild.roles.cache.get(id)).filter(Boolean);
    if (!rolesAAssigner.length) return;

    const membreBot = message.guild.members.me;
    if (!membreBot?.permissions.has('ManageRoles')) return;

    const assignables = rolesAAssigner.filter(r => r.position < membreBot.roles.highest.position);
    if (!assignables.length) return;

    const cleAttente = `${message.guild.id}_${utilisateur.id}`;
    if (acceptationEnAttente.has(cleAttente)) return; // déjà en attente, on ignore
    acceptationEnAttente.add(cleAttente);

    try {
        const membre = await message.guild.members.fetch(utilisateur.id);
        const rolesAAjouter = assignables.filter(r => !membre.roles.cache.has(r.id));
        if (!rolesAAjouter.length) {
            acceptationEnAttente.delete(cleAttente);
            return;
        }

        const delaiSecondes = config.rules_accept_delay || 0;

        if (delaiSecondes <= 0) {
            await membre.roles.add(rolesAAjouter, 'Acceptation règlement (réaction)');
            acceptationEnAttente.delete(cleAttente);
            return;
        }

        // Message d'attente temporaire, supprimé une fois le rôle attribué
        let messageAttente = null;
        try {
            messageAttente = await message.channel.send({
                content: `⏳ <@${utilisateur.id}>, ton rôle sera attribué dans **${delaiSecondes} secondes**...`,
            });
        } catch (erreur) {
            console.error('Erreur envoi message attente règlement:', erreur.message);
        }

        setTimeout(async () => {
            try {
                const membreActualise = await message.guild.members.fetch(utilisateur.id).catch(() => null);
                if (membreActualise) {
                    const manquants = rolesAAjouter.filter(r => !membreActualise.roles.cache.has(r.id));
                    if (manquants.length) {
                        await membreActualise.roles.add(manquants, 'Acceptation règlement (réaction, délai écoulé)');
                    }
                }
            } catch (erreur) {
                console.error('Erreur attribution rôle règlement (après délai):', erreur.message);
            } finally {
                acceptationEnAttente.delete(cleAttente);
                if (messageAttente) {
                    messageAttente.delete().catch(() => {});
                }
            }
        }, delaiSecondes * 1000);
    } catch (erreur) {
        console.error('Erreur attribution rôle règlement:', erreur.message);
        acceptationEnAttente.delete(cleAttente);
    }
}

module.exports = {
    // exports français d'origine
    construireLigneSelectionRole,
    gererSelectionRoleReglement,
    gererSoumissionModalReglement,
    gererReactionReglement,
    stockerImageReglement,
    EMOJI_REGLEMENT,

    // alias anglais — pour compatibilité avec index.js, interactions.js et commands/reglement.js
    buildRoleSelectRow: construireLigneSelectionRole,
    handleReglementRoleSelect: gererSelectionRoleReglement,
    handleReglementModalSubmit: gererSoumissionModalReglement,
    handleRulesReaction: gererReactionReglement,
};