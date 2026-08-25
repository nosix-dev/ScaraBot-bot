// core/infractionLogger.js
const { EmbedBuilder } = require('discord.js');
const { obtenirConfigGuilde } = require('./config');
const { pushEvent } = require('./dashboardEvents');

const COULEURS = {
    ban: 0xFC964B,
    kick: 0xFC964B,
    mute: 0xFC964B,
    unmute: 0xFC964B,
    timeout: 0xFC964B,
    untimeout: 0xFC964B,
    warn: 0xFC964B,
};

const LIBELLES = {
    ban: '🔨 Bannissement',
    kick: '👢 Expulsion',
    mute: '🔇 Mute',
    unmute: '🔊 Démute',
    timeout: '⏳ Timeout',
    untimeout: '✅ Timeout retiré',
    warn: '⚠️ Avertissement',
};

// Icone dashboard par type d'infraction (retombe sur 🛡️ si type inconnu)
const ICONES_DASHBOARD = {
    ban: '🔨',
    kick: '👢',
    mute: '🔇',
    unmute: '🔊',
    timeout: '⏳',
    untimeout: '✅',
    warn: '⚠️',
};

/**
 * Envoie un embed d'infraction dans le salon configuré.
 * @param {import('discord.js').Guild} guilde
 * @param {{type: string, target: import('discord.js').User, moderator: import('discord.js').User, reason?: string, duration?: string}} donnees
 */
async function journaliserInfraction(guilde, donnees) {
    // Dashboard : un evenement par infraction, independamment du salon configure.
    pushEvent({
        icon: ICONES_DASHBOARD[donnees.type] ?? '🛡️',
        tag: 'tag-mod',
        text: `${donnees.target.tag} — ${LIBELLES[donnees.type] ?? donnees.type} par ${donnees.moderator.tag}${donnees.reason ? ` — ${donnees.reason}` : ''}`,
        server: guilde.name,
    });

    const config = obtenirConfigGuilde(guilde.id);
    const idSalon = config.infraction_channel_id;
    if (!idSalon) return; // rien de configuré, on ne fait rien

    const salon = guilde.channels.cache.get(idSalon);
    if (!salon) return;

    const embed = new EmbedBuilder()
        .setColor(COULEURS[donnees.type] ?? 0x99aab5)
        .setTitle(LIBELLES[donnees.type] ?? donnees.type)
        .addFields(
            { name: 'Membre', value: `${donnees.target.tag} (\`${donnees.target.id}\`)`, inline: true },
            { name: 'Modérateur', value: `${donnees.moderator.tag}`, inline: true },
            { name: 'Raison', value: donnees.reason || 'Aucune raison fournie' },
        )
        .setThumbnail(donnees.target.displayAvatarURL())
        .setTimestamp();

    if (donnees.duration) {
        embed.addFields({ name: 'Durée', value: donnees.duration, inline: true });
    }

    await salon.send({ embeds: [embed] }).catch(() => {});
}

module.exports = {
    // export français d'origine
    journaliserInfraction,

    // alias anglais — pour compatibilité avec extended.js
    logInfraction: journaliserInfraction,
};