const fs = require('fs');
const path = require('path');
const { AttachmentBuilder, EmbedBuilder } = require('discord.js');
const { getGuildConfig } = require('../core/config');

const SUPPORTED_IMAGE_EXTENSIONS = ['gif', 'png', 'jpg', 'jpeg', 'webp'];

// Cherche le fichier d'image d'au revoir quelle que soit son extension
// (le gif doit garder son extension .gif pour s'animer dans l'embed)
function findGoodbyeImageFile(guildId) {
    const dir = path.join(__dirname, '..', '..', 'goodbye_images');
    for (const ext of SUPPORTED_IMAGE_EXTENSIONS) {
        const filePath = path.join(dir, `${guildId}.${ext}`);
        if (fs.existsSync(filePath)) return { filePath, ext };
    }
    return null;
}

function getGoodbyeImagePath(guildId) {
    const found = findGoodbyeImageFile(guildId);
    return found ? found.filePath : path.join(__dirname, '..', '..', 'goodbye_images', `${guildId}.png`);
}

// Remplace {membre}, {serveur}, {nombre_membres} (anciennes variables) ainsi que
// {user.mention}, {user.name}, {user.id}, {user.joined_at}, {server.name},
// {server.member_count} (nouvelles variables) dans un texte personnalisé.
function applyPlaceholders(text, member) {
    if (!text) return text;
    const joinedAt = member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:D>` : 'inconnu';
    const createdAt = member.user.createdTimestamp ? `<t:${Math.floor(member.user.createdTimestamp / 1000)}:D>` : 'inconnu';
    return text
        .replace(/\{membre\}/g, member.user.tag)
        .replace(/\{serveur\}/g, member.guild.name)
        .replace(/\{nombre_membres\}/g, String(member.guild.memberCount))
        .replace(/\{user\.mention\}/g, member.user.toString())
        .replace(/\{user\.name\}/g, member.user.username)
        .replace(/\{user\.id\}/g, member.user.id)
        .replace(/\{user\.joined_at\}/g, joinedAt)
        .replace(/\{user\.created_at\}/g, createdAt)
        .replace(/\{server\.name\}/g, member.guild.name)
        .replace(/\{server\.member_count\}/g, String(member.guild.memberCount));
}

function buildGoodbyeEmbed(member) {
    const cfg = getGuildConfig(member.guild.id);
    const appearance = cfg.goodbye_appearance || {};
    const found = findGoodbyeImageFile(member.guild.id);

    const title = applyPlaceholders(appearance.title, member) || `👋 Au revoir, ${member.user.username}...`;
    const description = applyPlaceholders(appearance.description, member) || `**${member.user.tag}** vient de quitter le serveur.`;

    const embed = new EmbedBuilder()
        .setColor(appearance.color ?? 0xFC964B)
        .setTitle(title)
        .setDescription(description)
        .setThumbnail(member.user.displayAvatarURL({ extension: 'png', size: 256 }))
        .setFooter({ text: `${member.guild.name} • Il reste ${member.guild.memberCount} membre(s) • ${new Date().toLocaleDateString('fr-FR')}` })
        .setTimestamp();

    let attachment = null;
    if (found) {
        const fileName = `goodbye.${found.ext}`;
        attachment = new AttachmentBuilder(found.filePath, { name: fileName });
        embed.setImage(`attachment://${fileName}`);
    }

    return { embed, attachment };
}

function registerGoodbyeHandler(client) {
    client.on('guildMemberRemove', async member => {
        try {
            if (member.user.bot) return;
            const cfg = getGuildConfig(member.guild.id);
            const channelId = cfg.goodbye_channel_id;
            if (!channelId) return;
            const channel = member.guild.channels.cache.get(String(channelId));
            if (!channel?.isTextBased?.()) return;

            const { embed, attachment } = buildGoodbyeEmbed(member);
            try {
                await channel.send({
                    embeds: [embed],
                    files: attachment ? [attachment] : [],
                });
            } catch (sendError) {
                if (attachment) {
                    console.error('Erreur d\'envoi avec image d\'au revoir (probablement trop lourde), envoi sans image :', sendError.message);
                    embed.setImage(null);
                    await channel.send({ embeds: [embed] });
                } else {
                    throw sendError;
                }
            }
        } catch (e) {
            console.error('Erreur lors de la génération de l\'embed d\'au revoir :', e.message);
        }
    });

    console.log('✅ Système de message d\'au revoir personnalisé initialisé.');
}

module.exports = { registerGoodbyeHandler, buildGoodbyeEmbed, getGoodbyeImagePath, findGoodbyeImageFile, applyPlaceholders };