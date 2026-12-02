function parseAuditDate(dateText, isEnd) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText)) return null;

    const [year, month, day] = dateText.split('-').map(Number);
    const utcValue = Date.UTC(year, month - 1, day);
    const parsed = new Date(utcValue);
    if (
        parsed.getUTCFullYear() !== year ||
        parsed.getUTCMonth() !== month - 1 ||
        parsed.getUTCDate() !== day
    ) return null;

    // Inputs are Riyadh local dates (UTC+03:00), matching Discord timestamps in the bot.
    const riyadhOffsetMs = 3 * 60 * 60 * 1000;
    return utcValue - riyadhOffsetMs + (isEnd ? 24 * 60 * 60 * 1000 - 1 : 0);
}

function buildCorrectionAuditRows({ reactions, startMs, endMs, getDisplayName }) {
    const users = new Map();

    for (const reaction of reactions) {
        if (reaction.createdAt < startMs || reaction.createdAt > endMs) continue;
        let user = users.get(reaction.userId);
        if (!user) {
            user = { userId: reaction.userId, messageIds: new Set(), corrections: 0 };
            users.set(reaction.userId, user);
        }
        if (!user.messageIds.has(reaction.messageId)) {
            user.messageIds.add(reaction.messageId);
            user.corrections += 1;
        }
    }

    return [...users.values()]
        .map(user => ({
            userId: user.userId,
            displayName: getDisplayName(user.userId),
            messageCount: user.messageIds.size,
            corrections: user.corrections
        }))
        .sort((a, b) => b.corrections - a.corrections ||
            a.displayName.localeCompare(b.displayName, 'ar') ||
            a.userId.localeCompare(b.userId));
}

module.exports = { buildCorrectionAuditRows, parseAuditDate };
