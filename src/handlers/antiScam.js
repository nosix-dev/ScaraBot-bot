const { createWorker } = require('tesseract.js');
const { EmbedBuilder, PermissionFlagsBits } = require('discord.js');
const { getGuildConfig } = require('../core/config');
const { store, persist } = require('../core/data');
const { sendLog } = require('../core/utils');
const { scanContentForPhishing } = require('../core/phishing');

// Mots-clés typiques des images d'arnaque (nitro gratuit, giveaway crypto, etc.)
const SCAM_KEYWORDS = [
    'nitro', 'free nitro', 'discord nitro', 'giveaway', 'airdrop',
    'claim', 'claim now', 'connect wallet', 'connect your wallet',
    'steam gift', 'free gift', 'you won', 'you have won',
    'verify your account', 'verify your account', 'limited offer',
];
const SCAM_THRESHOLD = 2; // nombre minimum de mots-clés trouvés pour agir

let worker = null;
async function getWorker() {
    if (!worker) {
        worker = await createWorker('fra+eng');
    }
    return worker;
}

async function ocrImageText(url) {
    const w = await getWorker();
    const { data } = await w.recognize(url);
    return (data.text || '').toLowerCase();
}

async function logAndStrike(message, type, detail) {
    const uid = String(message.author.id);
    if (!store.infractions[uid]) store.infractions[uid] = [];
    store.infractions[uid].push({
        type,
        detail,
        guild_id: message.guild.id,
        date: new Date().toISOString(),
    });
    persist('infractions');

    const embed = new EmbedBuilder()
        .setTitle(`🚨 ${type}`)
        .setColor(0xff0000)
        .addFields(
            { name: 'Membre', value: `${message.author} (${message.author.id})`, inline: true },
            { name: 'Salon', value: `${message.channel}`, inline: true },
            { name: 'Détail', value: detail.slice(0, 1000), inline: false },
        )
        .setTimestamp();
    await sendLog(message.guild, embed);
}

// ── Filtre anti-phishing (liens) ─────────────────────────────
async function handlePhishingCheck(message) {
    if (message.author.bot || !message.guild) return false;
    const cfg = getGuildConfig(message.guild.id);
    if (!cfg.anti_phishing) return false;

    const badUrl = scanContentForPhishing(message.content);
    if (!badUrl) return false;

    const me = message.guild.members.me;
    if (message.deletable && me?.permissions.has(PermissionFlagsBits.ManageMessages)) {
        await message.delete().catch(() => {});
    }

    await message.channel.send({
        content: `⚠️ ${message.author}, ton message contenait un lien suspect (phishing / IP logger) et a été supprimé.`,
    }).then(m => setTimeout(() => m.delete().catch(() => {}), 8000));

    await logAndStrike(message, 'Lien de phishing / IP logger', badUrl);
    return true;
}

// ── Filtre anti-arnaque image (OCR) ─────────────────────────────
async function handleScamImageCheck(message) {
    if (message.author.bot || !message.guild) return false;
    if (!message.attachments.size) return false;

    const cfg = getGuildConfig(message.guild.id);
    if (!cfg.anti_scam_image) return false;

    const images = [...message.attachments.values()].filter(a =>
        a.contentType?.startsWith('image/')
    );
    if (!images.length) return false;

    for (const img of images) {
        let text;
        try {
            text = await ocrImageText(img.url);
        } catch (e) {
            console.error('Erreur OCR anti-arnaque :', e.message);
            continue;
        }

        const hits = SCAM_KEYWORDS.filter(k => text.includes(k));
        const linkInText = scanContentForPhishing(text);

        if (hits.length >= SCAM_THRESHOLD || linkInText) {
            const me = message.guild.members.me;
            if (message.deletable && me?.permissions.has(PermissionFlagsBits.ManageMessages)) {
                await message.delete().catch(() => {});
            }

            await message.channel.send({
                content: `⚠️ ${message.author}, ton image ressemble à une arnaque (nitro/giveaway) et a été supprimée.`,
            }).then(m => setTimeout(() => m.delete().catch(() => {}), 8000));

            await logAndStrike(
                message,
                'Image d\'arnaque détectée (OCR)',
                `Mots-clés : ${hits.join(', ') || 'aucun'}${linkInText ? ` | Lien : ${linkInText}` : ''}`
            );
            return true;
        }
    }
    return false;
}

// ────────────────────────────────────────────────
// ENREGISTREMENT — même schéma que registerLogHandlers / registerWelcomeHandler
// IMPORTANT : ce listener doit être attaché AVANT celui de logs.js si tu veux
// éviter de logger un message qui va être supprimé (optionnel, cosmétique).
// ────────────────────────────────────────────────
function registerAntiScamHandler(client) {
    client.on('messageCreate', async message => {
        try {
            if (await handlePhishingCheck(message)) return;
            await handleScamImageCheck(message);
        } catch (e) {
            console.error('Erreur handler AntiScam :', e);
        }
    });
    console.log('✅ Anti-phishing / Anti-arnaque image (OCR) initialisé.');
}

module.exports = {
    handlePhishingCheck,
    handleScamImageCheck,
    registerAntiScamHandler,
};
