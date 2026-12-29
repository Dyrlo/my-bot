const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const filePath = process.env.DELTA_DATA_PATH
    ? path.resolve(process.env.DELTA_DATA_PATH)
    : path.join(__dirname, 'data', 'delta.json');

function makeEmptyState() {
    return {
        version: 2,
        submissions: {},
        applications: {},
        points: {},
        memberPhotoAudit: {},
        reviewerAudit: {},
        lastAcceptedAt: {},
        cooldownMinutes: 0,
        reportMessageIds: {
            members: [],
            reviewers: []
        },
        applicationPanelMessageId: null,
        resets: [],
        pointsLedger: [],
        applicationAudit: []
    };
}

function loadState() {
    try {
        const loaded = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (loaded.version === 1) {
            if (
                !loaded.submissions ||
                !loaded.points ||
                !loaded.memberPhotoAudit ||
                !loaded.reviewerAudit ||
                !loaded.lastAcceptedAt ||
                !loaded.reportMessageIds ||
                !Array.isArray(loaded.reportMessageIds.members) ||
                !Array.isArray(loaded.reportMessageIds.reviewers) ||
                !Array.isArray(loaded.resets)
            ) {
                throw new Error('Unsupported or invalid DELTA data format.');
            }
            return {
                ...makeEmptyState(),
                ...loaded,
                version: 2,
                applications: {},
                pointsLedger: [],
                applicationAudit: []
            };
        }
        if (
            loaded.version !== 2 ||
            !loaded.submissions ||
            !loaded.applications ||
            !loaded.points ||
            !loaded.memberPhotoAudit ||
            !loaded.reviewerAudit ||
            !loaded.lastAcceptedAt ||
            !Number.isInteger(loaded.cooldownMinutes) ||
            !loaded.reportMessageIds ||
            !Array.isArray(loaded.reportMessageIds.members) ||
            !Array.isArray(loaded.reportMessageIds.reviewers) ||
            !Array.isArray(loaded.resets) ||
            !Array.isArray(loaded.pointsLedger) ||
            !Array.isArray(loaded.applicationAudit)
        ) {
            throw new Error('Unsupported or invalid DELTA data format.');
        }
        return {
            ...makeEmptyState(),
            ...loaded
        };
    } catch (error) {
        if (error.code === 'ENOENT') return makeEmptyState();
        throw error;
    }
}

let state = loadState();

function saveState(nextState) {
    const directory = path.dirname(filePath);
    fs.mkdirSync(directory, { recursive: true });
    const temporaryPath = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(nextState, null, 2), 'utf8');
    fs.renameSync(temporaryPath, filePath);
}

function mutateState(mutate) {
    const previous = state;
    const next = JSON.parse(JSON.stringify(state));
    const result = mutate(next);
    try {
        saveState(next);
        state = next;
    } catch (error) {
        state = previous;
        throw error;
    }
    return result;
}

function submissionKey(guildId, messageId) {
    return `${guildId}:${messageId}`;
}

function applicationKey(guildId, applicationId) {
    return `${guildId}:${applicationId}`;
}

function getSubmission(guildId, messageId) {
    return state.submissions[submissionKey(guildId, messageId)] ?? null;
}

function createSubmission(submission) {
    const key = submissionKey(submission.guildId, submission.messageId);
    return mutateState(next => {
        if (next.submissions[key]) return false;
        next.submissions[key] = {
            ...submission,
            status: 'pending',
            createdAt: submission.createdAt ?? Date.now(),
            reviewMessageId: null,
            reviewerId: null,
            reviewedAt: null,
            rejectionReason: null
        };
        return true;
    });
}

function hasPendingSubmission(guildId, userId) {
    return Object.values(state.submissions).some(submission =>
        submission.guildId === guildId &&
        submission.userId === userId &&
        submission.status === 'pending'
    );
}

function getPendingSubmissions(guildId) {
    return Object.values(state.submissions).filter(submission =>
        submission.guildId === guildId && submission.status === 'pending'
    );
}

function setReviewMessageId(guildId, messageId, reviewMessageId) {
    const key = submissionKey(guildId, messageId);
    return mutateState(next => {
        const submission = next.submissions[key];
        if (!submission || submission.status !== 'pending') return false;
        submission.reviewMessageId = reviewMessageId;
        return true;
    });
}

function getCooldownMinutes() {
    return state.cooldownMinutes;
}

function setCooldownMinutes(minutes) {
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
        throw new RangeError('Cooldown must be an integer between 0 and 10080 minutes.');
    }
    return mutateState(next => {
        next.cooldownMinutes = minutes;
        return minutes;
    });
}

function getCooldownRemainingMs(userId, now = Date.now()) {
    const lastAcceptedAt = state.lastAcceptedAt[userId];
    if (lastAcceptedAt === undefined || state.cooldownMinutes === 0) return 0;
    return Math.max(0, lastAcceptedAt + state.cooldownMinutes * 60 * 1000 - now);
}

function finalizeSubmission({ guildId, messageId, decision, reviewerId, reason = null, reviewedAt = Date.now() }) {
    if (!['approved', 'rejected'].includes(decision)) {
        throw new TypeError('Decision must be approved or rejected.');
    }
    if (decision === 'rejected' && !reason?.trim()) {
        throw new TypeError('A rejection reason is required.');
    }

    const key = submissionKey(guildId, messageId);
    return mutateState(next => {
        const submission = next.submissions[key];
        if (!submission || submission.status !== 'pending') return null;

        submission.status = decision;
        submission.reviewerId = reviewerId;
        submission.reviewedAt = reviewedAt;
        submission.rejectionReason = decision === 'rejected' ? reason.trim() : null;
        next.reviewerAudit[reviewerId] = (next.reviewerAudit[reviewerId] ?? 0) + 1;

        if (decision === 'approved') {
            next.points[submission.userId] = (next.points[submission.userId] ?? 0) + 1;
            next.memberPhotoAudit[submission.userId] =
                (next.memberPhotoAudit[submission.userId] ?? 0) + 1;
            next.lastAcceptedAt[submission.userId] = reviewedAt;
        }

        return { ...submission };
    });
}

function getApplication(guildId, applicationId) {
    return state.applications[applicationKey(guildId, applicationId)] ?? null;
}

function getApplicationPanelMessageId() {
    return state.applicationPanelMessageId ?? null;
}

function setApplicationPanelMessageId(messageId) {
    if (typeof messageId !== 'string' || !messageId.trim()) {
        throw new TypeError('Application panel message ID must be a nonempty string.');
    }
    return mutateState(next => {
        next.applicationPanelMessageId = messageId;
        return messageId;
    });
}

function hasActiveApplication(guildId, userId) {
    return Object.values(state.applications).some(application =>
        application.guildId === guildId &&
        application.userId === userId &&
        ['pending', 'preaccepted'].includes(application.status)
    );
}

function createApplication({
    guildId,
    applicationId,
    userId,
    answers,
    preliminaryRoleAlreadyPresent = false,
    createdAt = Date.now()
}) {
    const key = applicationKey(guildId, applicationId);
    return mutateState(next => {
        const active = Object.values(next.applications).some(application =>
            application.guildId === guildId &&
            application.userId === userId &&
            ['pending', 'preaccepted'].includes(application.status)
        );
        if (active || next.applications[key]) return false;
        next.applications[key] = {
            guildId,
            applicationId,
            userId,
            answers: { ...answers },
            status: 'pending',
            createdAt,
            reviewMessageId: null,
            preliminaryRoleAlreadyPresent,
            preliminaryRoleAddedByBot: false,
            preacceptedBy: null,
            preacceptedAt: null,
            reviewerId: null,
            reviewedAt: null,
            rejectionReason: null,
            pointsDeducted: 0
        };
        next.applicationAudit.push({
            applicationId,
            userId,
            actorId: userId,
            action: 'submitted',
            createdAt
        });
        return true;
    });
}

function getUnqueuedApplications(guildId) {
    return Object.values(state.applications).filter(application =>
        application.guildId === guildId &&
        ['pending', 'preaccepted'].includes(application.status) &&
        !application.reviewMessageId
    );
}

function setApplicationReviewMessageId(guildId, applicationId, reviewMessageId) {
    const key = applicationKey(guildId, applicationId);
    return mutateState(next => {
        const application = next.applications[key];
        if (!application || !['pending', 'preaccepted'].includes(application.status)) return false;
        application.reviewMessageId = reviewMessageId;
        return true;
    });
}

function preacceptApplication({
    guildId,
    applicationId,
    reviewerId,
    roleAddedByBot,
    reviewedAt = Date.now()
}) {
    const key = applicationKey(guildId, applicationId);
    return mutateState(next => {
        const application = next.applications[key];
        if (!application || application.status !== 'pending') return null;
        application.status = 'preaccepted';
        application.preacceptedBy = reviewerId;
        application.preacceptedAt = reviewedAt;
        application.preliminaryRoleAddedByBot = Boolean(roleAddedByBot);
        next.applicationAudit.push({
            applicationId,
            userId: application.userId,
            actorId: reviewerId,
            action: 'preaccepted',
            createdAt: reviewedAt
        });
        return { ...application };
    });
}

function finalizeApplication({
    guildId,
    applicationId,
    decision,
    reviewerId,
    reason = null,
    pointsDeduction = 0,
    reviewedAt = Date.now()
}) {
    if (!['accepted', 'rejected'].includes(decision)) {
        throw new TypeError('Application decision must be accepted or rejected.');
    }
    if (decision === 'rejected' && !reason?.trim()) {
        throw new TypeError('A rejection reason is required.');
    }
    if (
        decision === 'rejected' &&
        pointsDeduction !== 'all' &&
        (!Number.isInteger(pointsDeduction) || pointsDeduction < 0)
    ) {
        throw new TypeError('Points deduction must be a nonnegative integer or all.');
    }

    const key = applicationKey(guildId, applicationId);
    return mutateState(next => {
        const application = next.applications[key];
        if (!application || !['pending', 'preaccepted'].includes(application.status)) return null;
        if (decision === 'accepted' && application.status !== 'preaccepted') return null;

        let actualDeduction = 0;
        if (decision === 'rejected') {
            const currentPoints = next.points[application.userId] ?? 0;
            actualDeduction = pointsDeduction === 'all'
                ? currentPoints
                : pointsDeduction;
            if (actualDeduction > currentPoints) {
                throw new RangeError('Points deduction exceeds the applicant balance.');
            }
            next.points[application.userId] = currentPoints - actualDeduction;
            application.rejectionReason = reason.trim();
            application.pointsDeducted = actualDeduction;
            next.pointsLedger.push({
                id: randomUUID(),
                userId: application.userId,
                actorId: reviewerId,
                applicationId,
                action: 'application_rejection',
                amount: -actualDeduction,
                reason: reason.trim(),
                createdAt: reviewedAt
            });
        }

        application.status = decision;
        application.reviewerId = reviewerId;
        application.reviewedAt = reviewedAt;
        next.applicationAudit.push({
            applicationId,
            userId: application.userId,
            actorId: reviewerId,
            action: decision,
            reason: decision === 'rejected' ? reason.trim() : null,
            pointsDeducted: actualDeduction,
            createdAt: reviewedAt
        });
        return { ...application };
    });
}

function getPoints(userId) {
    return state.points[userId] ?? 0;
}

function getApplicationAudit() {
    return [...state.applicationAudit];
}

function getMemberReportRows() {
    const userIds = new Set([
        ...Object.keys(state.points),
        ...Object.keys(state.memberPhotoAudit)
    ]);
    return [...userIds].map(userId => ({
        userId,
        points: state.points[userId] ?? 0,
        photos: state.memberPhotoAudit[userId] ?? 0
    }));
}

function getReviewerReportRows() {
    return Object.entries(state.reviewerAudit).map(([userId, reviews]) => ({
        userId,
        reviews
    }));
}

function resetAudit(scope, actorId, resetAt = Date.now()) {
    if (!['members', 'reviewers', 'both'].includes(scope)) {
        throw new TypeError('Reset scope must be members, reviewers, or both.');
    }
    return mutateState(next => {
        if (scope === 'members' || scope === 'both') next.memberPhotoAudit = {};
        if (scope === 'reviewers' || scope === 'both') next.reviewerAudit = {};
        next.resets.push({ scope, actorId, resetAt });
        return { scope, resetAt };
    });
}

function getReportMessageIds(report) {
    if (!['members', 'reviewers'].includes(report)) {
        throw new TypeError('Report must be members or reviewers.');
    }
    return [...state.reportMessageIds[report]];
}

function setReportMessageIds(report, messageIds) {
    if (!['members', 'reviewers'].includes(report) || !Array.isArray(messageIds)) {
        throw new TypeError('Invalid report message IDs.');
    }
    return mutateState(next => {
        next.reportMessageIds[report] = [...messageIds];
        return [...messageIds];
    });
}

module.exports = {
    createSubmission,
    createApplication,
    finalizeSubmission,
    finalizeApplication,
    getCooldownMinutes,
    getCooldownRemainingMs,
    getApplication,
    getApplicationPanelMessageId,
    getApplicationAudit,
    getMemberReportRows,
    getPoints,
    getUnqueuedApplications,
    getPendingSubmissions,
    getReportMessageIds,
    getReviewerReportRows,
    getSubmission,
    hasActiveApplication,
    hasPendingSubmission,
    preacceptApplication,
    resetAudit,
    setCooldownMinutes,
    setApplicationPanelMessageId,
    setReportMessageIds,
    setReviewMessageId,
    setApplicationReviewMessageId
};
