const fs = require('fs');
const path = require('path');
const { AttachmentBuilder, EmbedBuilder } = require('discord.js');
const { getGuildConfig } = require('../core/config');

const SUPPORTED_IMAGE_EXTENSIONS = ['gif', 'png', 'jpg', 'jpeg', 'webp'];

// Cherche le fichier d'image de bienvenue quelle que soit son extension
// (le gif doit garder son extension .gif pour s'animer dans l'embed)
function findWelcomeImageFile(guildId) {
    const dir = path.join(__dirname, '..', '..', 'welcome_images');
    for (const ext of SUPPORTED_IMAGE_EXTENSIONS) {
        const filePath = path.join(dir, `${guildId}.${ext}`);
        if (fs.existsSync(filePath)) return { filePath, ext };
    }
    return null;
}

function getWelcomeImagePath(guildId) {
    const found = findWelcomeImageFile(guildId);
    return found ? found.filePath : path.join(__dirname, '..', '..', 'welcome_images', `${guildId}.png`);
}

// Remplace {membre}, {serveur}, {nombre_membres} (anciennes variables) ainsi que
// {user.mention}, {user.name}, {user.id}, {user.joined_at}, {server.name},
// {server.member_count} (nouvelles variables) dans un texte personnalisé.
// mentionAsName=true pour le titre : Discord n'affiche JAMAIS un ping cliquable
// dans un titre d'embed (seulement le texte brut <@id>), donc on y met le pseudo.
function applyPlaceholders(text, member, { mentionAsName = false } = {}) {
    if (!text) return text;
    const membreTexte = mentionAsName ? member.user.username : member.user.toString();
    const joinedAt = member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : 'inconnu';
    const createdAt = member.user.createdTimestamp ? `<t:${Math.floor(member.user.createdTimestamp / 1000)}:D>` : 'inconnu';
    return text
        .replace(/\{membre\}/g, membreTexte)
        .replace(/\{serveur\}/g, member.guild.name)
        .replace(/\{nombre_membres\}/g, String(member.guild.memberCount))
        .replace(/\{user\.mention\}/g, membreTexte)
        .replace(/\{user\.name\}/g, member.user.username)
        .replace(/\{user\.id\}/g, member.user.id)
        .replace(/\{user\.joined_at\}/g, joinedAt)
        .replace(/\{user\.created_at\}/g, createdAt)
        .replace(/\{server\.name\}/g, member.guild.name)
        .replace(/\{server\.member_count\}/g, String(member.guild.memberCount));
}

function buildWelcomeEmbed(member) {
    const cfg = getGuildConfig(member.guild.id);
    const appearance = cfg.welcome_appearance || {};
    const found = findWelcomeImageFile(member.guild.id);

    const title = applyPlaceholders(appearance.title, member, { mentionAsName: true }) || `👋 Bienvenue sur ${member.guild.name} !`;
    const description = applyPlaceholders(appearance.description, member) || `${member.user} vient de rejoindre le serveur.`;

    const embed = new EmbedBuilder()
        .setColor(appearance.color ?? 0xFC964B)
        .setTitle(title)
        .setDescription(description)
        .setThumbnail(member.user.displayAvatarURL({ extension: 'png', size: 256 }))
        .setFooter({ text: `${member.guild.name} • Membre #${member.guild.memberCount} • ${new Date().toLocaleDateString('fr-FR')}` })
        .setTimestamp();

    let attachment = null;
    if (found) {
        const fileName = `welcome.${found.ext}`;
        attachment = new AttachmentBuilder(found.filePath, { name: fileName });
        embed.setImage(`attachment://${fileName}`);
    }

    return { embed, attachment };
}

function registerWelcomeImageHandler(client) {
    client.on('guildMemberAdd', async member => {
        try {
            if (member.user.bot) return;
            const cfg = getGuildConfig(member.guild.id);
            const channelId = cfg.welcome_channel_id;
            if (!channelId) return;
            const channel = member.guild.channels.cache.get(String(channelId));
            if (!channel?.isTextBased?.()) return;

            const { embed, attachment } = buildWelcomeEmbed(member);
            try {
                await channel.send({
                    content: member.toString(),
                    embeds: [embed],
                    files: attachment ? [attachment] : [],
                });
            } catch (sendError) {
                if (attachment) {
                    console.error('Erreur d\'envoi avec image de bienvenue (probablement trop lourde), envoi sans image :', sendError.message);
                    embed.setImage(null);
                    await channel.send({ content: member.toString(), embeds: [embed] });
                } else {
                    throw sendError;
                }
            }
        } catch (e) {
            console.error('Erreur lors de la génération de l\'embed de bienvenue :', e.message);
        }
    });

    console.log('✅ Système d\'embed de bienvenue personnalisé initialisé.');
}

module.exports = { registerWelcomeImageHandler, buildWelcomeEmbed, getWelcomeImagePath, findWelcomeImageFile, applyPlaceholders };