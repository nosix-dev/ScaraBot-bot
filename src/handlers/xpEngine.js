function xpNeeded(level) {
    return 5 * level * level + 50 * level + 100;
}

function getLevelFromXp(xp) {
    let level = 0;
    let remaining = xp;
    while (remaining >= xpNeeded(level)) {
        remaining -= xpNeeded(level);
        level++;
    }
    return { level, currentXp: remaining, neededXp: xpNeeded(level) };
}

function progressBar(current, total, size = 12) {
    const ratio = total > 0 ? Math.min(current / total, 1) : 0;
    const filled = Math.round(ratio * size);
    return '█'.repeat(filled) + '░'.repeat(size - filled);
}

async function applyRoleRewards(member, cfg, newLevel) {
    const roles = (cfg.xp_roles || []).filter(r => r.level <= newLevel);
    for (const r of roles) {
        if (!member.roles.cache.has(r.roleId)) {
            try { await member.roles.add(r.roleId); } catch (e) { console.error('Erreur lors de l\'ajout du rôle XP :', e.message); }
        }
    }
}

module.exports = { xpNeeded, getLevelFromXp, progressBar, applyRoleRewards };
