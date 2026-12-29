const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'delta-bot-test-'));
process.env.DELTA_DATA_PATH = path.join(directory, 'delta.json');
const store = require('./delta-store');

test.after(() => fs.rmSync(directory, { recursive: true, force: true }));

test('accepted photos add one point and start the configured cooldown', () => {
    store.setCooldownMinutes(15);
    assert.equal(store.createSubmission({
        guildId: 'guild-a',
        messageId: 'message-a',
        userId: 'member-a',
        attachmentUrl: 'https://cdn.discord.test/photo.png'
    }), true);

    const result = store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'message-a',
        decision: 'approved',
        reviewerId: 'reviewer-a',
        reviewedAt: 1000
    });

    assert.equal(result.status, 'approved');
    assert.equal(store.getMemberReportRows()[0].points, 1);
    assert.equal(store.getMemberReportRows()[0].photos, 1);
    assert.equal(store.getCooldownRemainingMs('member-a', 1000), 900000);
    assert.deepEqual(store.getReviewerReportRows(), [{ userId: 'reviewer-a', reviews: 1 }]);
});

test('rejections require a reason and count for the reviewer without adding points', () => {
    store.createSubmission({
        guildId: 'guild-a',
        messageId: 'message-b',
        userId: 'member-b',
        attachmentUrl: 'https://cdn.discord.test/photo.png'
    });

    assert.throws(() => store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'message-b',
        decision: 'rejected',
        reviewerId: 'reviewer-a'
    }), /reason is required/);

    const result = store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'message-b',
        decision: 'rejected',
        reviewerId: 'reviewer-a',
        reason: 'الصورة غير واضحة'
    });

    assert.equal(result.rejectionReason, 'الصورة غير واضحة');
    assert.equal(store.getMemberReportRows().find(row => row.userId === 'member-b'), undefined);
    assert.equal(store.getReviewerReportRows().find(row => row.userId === 'reviewer-a').reviews, 2);
    assert.equal(store.getCooldownRemainingMs('member-b'), 0);
});

test('pending submissions prevent duplicate review and audit resets preserve point balances', () => {
    store.createSubmission({
        guildId: 'guild-a',
        messageId: 'message-c',
        userId: 'member-a',
        attachmentUrl: 'https://cdn.discord.test/photo.png'
    });
    assert.equal(store.hasPendingSubmission('guild-a', 'member-a'), true);

    store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'message-c',
        decision: 'approved',
        reviewerId: 'reviewer-b'
    });
    assert.equal(store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'message-c',
        decision: 'approved',
        reviewerId: 'reviewer-b'
    }), null);
    assert.equal(store.hasPendingSubmission('guild-a', 'member-a'), false);
    assert.equal(store.getMemberReportRows().find(row => row.userId === 'member-a').points, 2);

    store.resetAudit('members', 'commander');
    assert.equal(store.getMemberReportRows().find(row => row.userId === 'member-a').photos, 0);
    assert.equal(store.getMemberReportRows().find(row => row.userId === 'member-a').points, 2);
    assert.equal(store.getReviewerReportRows().find(row => row.userId === 'reviewer-a').reviews, 2);
});

test('cooldown changes are validated and report message IDs persist', () => {
    assert.throws(() => store.setCooldownMinutes(-1), /between 0 and 10080/);
    store.setCooldownMinutes(30);
    store.setReportMessageIds('members', ['report-a']);
    assert.equal(store.getCooldownMinutes(), 30);
    assert.deepEqual(store.getReportMessageIds('members'), ['report-a']);
});

test('pending review cards can be recovered after a restart', () => {
    store.createSubmission({
        guildId: 'guild-a',
        messageId: 'message-recovery',
        userId: 'member-recovery',
        attachmentUrl: 'https://cdn.discord.test/recovery.png'
    });
    assert.equal(store.getPendingSubmissions('guild-a').length, 1);
    assert.equal(store.setReviewMessageId('guild-a', 'message-recovery', 'review-card'), true);
    assert.equal(store.getPendingSubmissions('guild-a')[0].reviewMessageId, 'review-card');
});

test('application panel message ID persists for restart recovery', () => {
    const messageId = 'application-panel-message';
    store.setApplicationPanelMessageId(messageId);
    const storePath = path.join(__dirname, 'delta-store.js');
    const child = spawnSync(process.execPath, ['-e', `
        const store = require(${JSON.stringify(storePath)});
        process.stdout.write(store.getApplicationPanelMessageId() ?? '');
    `], {
        encoding: 'utf8',
        env: { ...process.env, DELTA_DATA_PATH: path.join(directory, 'delta.json') }
    });

    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, messageId);
});

test('applications require preliminary acceptance before final acceptance', () => {
    assert.equal(store.createApplication({
        guildId: 'guild-a',
        applicationId: 'application-a',
        userId: 'applicant-a',
        answers: { name: 'Applicant', age: '20' },
        createdAt: 1000
    }), true);
    assert.equal(store.hasActiveApplication('guild-a', 'applicant-a'), true);
    assert.equal(store.setApplicationReviewMessageId(
        'guild-a',
        'application-a',
        'review-card-a'
    ), true);
    assert.deepEqual(
        store.getActiveApplications('guild-a').map(application => application.applicationId),
        ['application-a']
    );
    assert.equal(store.createApplication({
        guildId: 'guild-a',
        applicationId: 'application-b',
        userId: 'applicant-a',
        answers: { name: 'Duplicate' }
    }), false);
    assert.equal(store.finalizeApplication({
        guildId: 'guild-a',
        applicationId: 'application-a',
        decision: 'accepted',
        reviewerId: 'reviewer-a'
    }), null);

    const preaccepted = store.preacceptApplication({
        guildId: 'guild-a',
        applicationId: 'application-a',
        reviewerId: 'reviewer-a',
        roleAddedByBot: true,
        reviewedAt: 2000
    });
    assert.equal(preaccepted.status, 'preaccepted');
    assert.equal(preaccepted.preliminaryRoleAddedByBot, true);

    const accepted = store.finalizeApplication({
        guildId: 'guild-a',
        applicationId: 'application-a',
        decision: 'accepted',
        reviewerId: 'reviewer-b',
        reviewedAt: 3000
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(store.hasActiveApplication('guild-a', 'applicant-a'), false);
    assert.deepEqual(store.getActiveApplications('guild-a'), []);
});

test('application rejection records reason and deducts only the selected points', () => {
    for (let index = 0; index < 4; index += 1) {
        const messageId = `penalty-photo-${index}`;
        store.createSubmission({
            guildId: 'guild-a',
            messageId,
            userId: 'applicant-penalty',
            attachmentUrl: 'https://cdn.discord.test/photo.png'
        });
        store.finalizeSubmission({
            guildId: 'guild-a',
            messageId,
            decision: 'approved',
            reviewerId: 'reviewer-a'
        });
    }
    const photosBefore = store.getMemberReportRows()
        .find(row => row.userId === 'applicant-penalty').photos;
    store.createApplication({
        guildId: 'guild-a',
        applicationId: 'application-penalty',
        userId: 'applicant-penalty',
        answers: { name: 'Applicant' }
    });
    store.preacceptApplication({
        guildId: 'guild-a',
        applicationId: 'application-penalty',
        reviewerId: 'reviewer-a',
        roleAddedByBot: false
    });
    assert.throws(() => store.finalizeApplication({
        guildId: 'guild-a',
        applicationId: 'application-penalty',
        decision: 'rejected',
        reviewerId: 'reviewer-a',
        reason: 'غير مستوفٍ',
        pointsDeduction: 5
    }), /exceeds the applicant balance/);

    const rejected = store.finalizeApplication({
        guildId: 'guild-a',
        applicationId: 'application-penalty',
        decision: 'rejected',
        reviewerId: 'reviewer-a',
        reason: 'غير مستوفٍ',
        pointsDeduction: 3
    });
    assert.equal(rejected.pointsDeducted, 3);
    assert.equal(store.getPoints('applicant-penalty'), 1);
    assert.equal(store.getMemberReportRows()
        .find(row => row.userId === 'applicant-penalty').photos, photosBefore);
    assert.equal(store.getApplicationAudit().at(-1).pointsDeducted, 3);
});

test('application rejection can remove all points without losing photos audit', () => {
    store.createSubmission({
        guildId: 'guild-a',
        messageId: 'all-points-photo',
        userId: 'applicant-all-points',
        attachmentUrl: 'https://cdn.discord.test/photo.png'
    });
    store.finalizeSubmission({
        guildId: 'guild-a',
        messageId: 'all-points-photo',
        decision: 'approved',
        reviewerId: 'reviewer-a'
    });
    store.createApplication({
        guildId: 'guild-a',
        applicationId: 'application-all-points',
        userId: 'applicant-all-points',
        answers: { name: 'Applicant' }
    });
    const rejected = store.finalizeApplication({
        guildId: 'guild-a',
        applicationId: 'application-all-points',
        decision: 'rejected',
        reviewerId: 'reviewer-a',
        reason: 'رفض نهائي',
        pointsDeduction: 'all'
    });
    assert.equal(rejected.pointsDeducted, 1);
    assert.equal(store.getPoints('applicant-all-points'), 0);
    assert.equal(store.getMemberReportRows()
        .find(row => row.userId === 'applicant-all-points').photos, 1);
});

test('previous DELTA photo data migrates without losing balances or audits', () => {
    const legacyPath = path.join(directory, 'delta-v1.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
        version: 1,
        submissions: {},
        points: { 'member-legacy': 8 },
        memberPhotoAudit: { 'member-legacy': 6 },
        reviewerAudit: { 'reviewer-legacy': 4 },
        lastAcceptedAt: { 'member-legacy': 1234 },
        cooldownMinutes: 10,
        reportMessageIds: { members: [], reviewers: [] },
        resets: []
    }));
    const storePath = path.join(__dirname, 'delta-store.js');
    const script = `
        const store = require(${JSON.stringify(storePath)});
        store.setCooldownMinutes(store.getCooldownMinutes());
    `;
    const child = spawnSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, DELTA_DATA_PATH: legacyPath }
    });

    assert.equal(child.status, 0, child.stderr);
    const migrated = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    assert.equal(migrated.version, 2);
    assert.equal(migrated.points['member-legacy'], 8);
    assert.equal(migrated.memberPhotoAudit['member-legacy'], 6);
    assert.equal(migrated.reviewerAudit['reviewer-legacy'], 4);
    assert.deepEqual(migrated.applications, {});
    assert.deepEqual(migrated.applicationAudit, []);
});
