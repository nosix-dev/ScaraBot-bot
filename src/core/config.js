const { stockage, persister } = require('./data');

function obtenirConfigGuilde(idGuilde) {
    const id = String(idGuilde);
    if (!stockage.configuration[id]) {
        stockage.configuration[id] = {
            member_role_id: null,
            member_role_id_2: null,
            photo_channel_id: null,
            repost_channel_id: null,
            ticket_channel_id: null,
            mute_role: null,
            log_channel_id: null,
            suggestion_channel_id: null,
            photo_winner_role_id: null,
            welcome_channel_id: null,
            goodbye_channel_id: null,
            anniversaire_channel_id: null,
            anniversaire_role_id: null,
            ticket_panel_channel_id: null,
            min_account_age_days: 0,
            send_rules_dm: false,
            rules_dm_text: '',
            welcome_dm_enabled: true,
            welcome_dm_message: 'Bienvenue sur le serveur, profite bien !',
            ticket_reasons: {},
            antispam: false,
            antieveryone: false,
            anti_phishing: false,
            anti_scam_image: false,
            language: 'fr',
            xp_enabled: false,
            xp_cooldown: 60,
            xp_min: 15,
            xp_max: 25,
            xp_level_channel_id: null,
            xp_roles: [],
            xp_ignored_channels: [],
            protection_log_channel_id: null,
            raidmode_enabled: false,
            raidmode_threshold: 10,
            raidmode_window_seconds: 30,
            raidmode_action: 'kick',
            raidmode_duration_minutes: 15,
            captcha_enabled: false,
            captcha_role_id: null,
            tag_role_enabled: false,
            tag_role_id: null,
            signalement_enabled: false,
            signalement_channel_id: null,
            dm_lock_enabled: false,
            lockdown_active: false,
            lockdown_channel_ids: [],
            lockdown_previous_state: {},
            honeypot_enabled: false,
            honeypot_channel_id: null,
            infraction_channel_id: null,
            transparence_enabled: false,
            transparence_channel_id: null,
            auth_enabled: false,
            auth_pending_role_id: null,
            auth_review_channel_id: null,
            rules_title: null,
            bot_nickname: null,
            translation_enabled: false,
            translation_scope: 'server',
            translation_channel_id: null,
            translation_target_lang: 'fr',
        };
        persister('configuration');
    }
    const config = stockage.configuration[id];
    if (config.min_account_age_days === undefined) config.min_account_age_days = 0;
    if (config.send_rules_dm === undefined) config.send_rules_dm = false;
    if (config.rules_dm_text === undefined) config.rules_dm_text = '';
    if (config.language === undefined) config.language = 'fr';
    if (config.xp_enabled === undefined) config.xp_enabled = false;
    if (config.xp_cooldown === undefined) config.xp_cooldown = 60;
    if (config.xp_min === undefined) config.xp_min = 15;
    if (config.xp_max === undefined) config.xp_max = 25;
    if (config.xp_level_channel_id === undefined) config.xp_level_channel_id = null;
    if (config.xp_roles === undefined) config.xp_roles = [];
    if (config.xp_ignored_channels === undefined) config.xp_ignored_channels = [];
    if (config.translation_enabled === undefined) config.translation_enabled = false;
    if (config.translation_scope === undefined) config.translation_scope = 'server';
    if (config.translation_channel_id === undefined) config.translation_channel_id = null;
    if (config.translation_target_lang === undefined) config.translation_target_lang = 'fr';
    if (config.protection_log_channel_id === undefined) config.protection_log_channel_id = null;
    if (config.raidmode_enabled === undefined) config.raidmode_enabled = false;
    if (config.raidmode_threshold === undefined) config.raidmode_threshold = 10;
    if (config.raidmode_window_seconds === undefined) config.raidmode_window_seconds = 30;
    if (config.raidmode_action === undefined) config.raidmode_action = 'kick';
    if (config.raidmode_duration_minutes === undefined) config.raidmode_duration_minutes = 15;
    if (config.captcha_enabled === undefined) config.captcha_enabled = false;
    if (config.captcha_role_id === undefined) config.captcha_role_id = null;
    if (config.tag_role_enabled === undefined) config.tag_role_enabled = false;
    if (config.tag_role_id === undefined) config.tag_role_id = null;
    if (config.signalement_enabled === undefined) config.signalement_enabled = false;
    if (config.signalement_channel_id === undefined) config.signalement_channel_id = null;
    if (config.dm_lock_enabled === undefined) config.dm_lock_enabled = false;
    if (config.lockdown_active === undefined) config.lockdown_active = false;
    if (config.lockdown_channel_ids === undefined) config.lockdown_channel_ids = [];
    if (config.lockdown_previous_state === undefined) config.lockdown_previous_state = {};
    if (config.honeypot_enabled === undefined) config.honeypot_enabled = false;
    if (config.honeypot_channel_id === undefined) config.honeypot_channel_id = null;
    if (config.infraction_channel_id === undefined) config.infraction_channel_id = null;
    if (config.transparence_enabled === undefined) config.transparence_enabled = false;
    if (config.transparence_channel_id === undefined) config.transparence_channel_id = null;
    if (config.auth_enabled === undefined) config.auth_enabled = false;
    if (config.auth_pending_role_id === undefined) config.auth_pending_role_id = null;
    if (config.auth_review_channel_id === undefined) config.auth_review_channel_id = null;
    if (config.rules_title === undefined) config.rules_title = null;
    if (config.bot_nickname === undefined) config.bot_nickname = null;
    return config;
}

function obtenirCompartimentGuilde(idGuilde, cle, valeurParDefaut = {}) {
    if (!stockage[cle]) stockage[cle] = {};
    const id = String(idGuilde);
    if (stockage[cle][id] === undefined) {
        stockage[cle][id] = Array.isArray(valeurParDefaut) ? [...valeurParDefaut] : { ...valeurParDefaut };
    }
    return stockage[cle][id];
}

function definirCompartimentGuilde(idGuilde, cle, valeur) {
    if (!stockage[cle]) stockage[cle] = {};
    const id = String(idGuilde);
    stockage[cle][id] = valeur;
    persister(cle);
}

module.exports = {
    // exports français d'origine
    obtenirConfigGuilde,
    obtenirCompartimentGuilde,
    definirCompartimentGuilde,
    persister,

    // alias anglais — pour compatibilité avec index.js et les autres fichiers
    getGuildConfig: obtenirConfigGuilde,
    getGuildBucket: obtenirCompartimentGuilde,
    setGuildBucket: definirCompartimentGuilde,
    persist: persister,
};