const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { buildRoleSelectRow, stockerImageReglement } = require('../core/reglement');
const { requireCustomization } = require('../core/premium');
module.exports = {
    data: new SlashCommandBuilder()
        .setName('reglement')
        .setDescription('Configurer le règlement du serveur')
        .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
        .addAttachmentOption(o => o.setName('image').setDescription('🎨 Personnalisation — Image à afficher en bas du règlement').setRequired(false)),
    async execute(interaction) {
        const image = interaction.options.getAttachment('image');
        if (image) {
            // L'image est une personnalisation visuelle : réservée à l'abonnement Personnalisation.
            if (!(await requireCustomization(interaction))) return;
            if (!image.contentType?.startsWith('image/')) {
                return interaction.reply({ content: '❌ Le fichier fourni n\'est pas une image valide.', flags: MessageFlags.Ephemeral });
            }
            stockerImageReglement(interaction.guild.id, interaction.user.id, image.url);
        }

        const row = buildRoleSelectRow();
        await interaction.reply({
            content: 'Sélectionnez le(s) rôle(s) à attribuer après l\'acceptation du règlement :',
            components: [row],
            flags: MessageFlags.Ephemeral
        });
    }
};