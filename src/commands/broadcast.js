async function broadcast(message, client) {
    if (message.author.id !== client.BOT_OWNER_ID) {
        return message.channel.send('❌ Vous n\'êtes pas autorisé.');
    }

    const content = message.content.slice('!broadcast'.length).trim();
    const attachments = [...message.attachments.values()];

    if (!content && attachments.length === 0) {
        return message.channel.send('❌ Utilisez `!broadcast votre message` ou joignez une image.');
    }

    let count = 0;
    for (const guild of client.guilds.cache.values()) {
        const sortedChannels = [...guild.channels.cache.values()]
            .filter(ch => ch.isTextBased() && !ch.isThread())
            .sort((a, b) => {
                const aParentPos = a.parent ? a.parent.position : -1;
                const bParentPos = b.parent ? b.parent.position : -1;
                if (aParentPos !== bParentPos) return aParentPos - bParentPos;
                return a.position - b.position;
            });

        const targetChannel = sortedChannels.find(
            ch => ch.permissionsFor(guild.members.me)?.has('SendMessages')
        );
        if (!targetChannel) continue;

        try {
            await targetChannel.send({
                content: content || undefined,
                files: attachments.map(a => a.url),
            });
            count++;
        } catch (e) {
            console.error(`Erreur broadcast sur ${guild.name}:`, e.message);
        }
    }

    await message.channel.send(`✅ Annonce envoyée à **${count}** serveurs.`);
}

module.exports = { broadcast };
