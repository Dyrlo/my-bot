const assert = require('node:assert/strict');
const test = require('node:test');
const { buildCorrectionAuditRows, parseAuditDate } = require('./correction-audit');

test('correction audit counts each responsible once per message', () => {
    const rows = buildCorrectionAuditRows({
        reactions: [
            { userId: '111', messageId: 'm1', createdAt: 1000 },
            { userId: '111', messageId: 'm1', createdAt: 1200 },
            { userId: '111', messageId: 'm2', createdAt: 1300 },
            { userId: '222', messageId: 'm3', createdAt: 1400 },
            { userId: '333', messageId: 'm4', createdAt: 10000 }
        ],
        startMs: 0,
        endMs: 2000,
        getDisplayName: userId => `مسؤول ${userId}`
    });

    assert.deepEqual(rows, [
        { userId: '111', displayName: 'مسؤول 111', messageCount: 2, corrections: 2 },
        { userId: '222', displayName: 'مسؤول 222', messageCount: 1, corrections: 1 }
    ]);
});

test('correction audit sorts by total corrections and parses Riyadh dates', () => {
    const rows = buildCorrectionAuditRows({
        reactions: [
            { userId: 'a', messageId: '1', createdAt: 500 },
            { userId: 'b', messageId: '2', createdAt: 500 },
            { userId: 'b', messageId: '3', createdAt: 600 }
        ],
        startMs: 0,
        endMs: 1000,
        getDisplayName: userId => userId
    });
    assert.deepEqual(rows.map(row => row.userId), ['b', 'a']);

    assert.equal(parseAuditDate('2026-02-30', false), null);
    assert.equal(parseAuditDate('2026/12/01', false), null);
    const start = parseAuditDate('2026-12-01', false);
    const end = parseAuditDate('2026-12-01', true);
    assert.equal(start, Date.parse('2026-11-30T21:00:00.000Z'));
    assert.equal(end, Date.parse('2026-12-01T20:59:59.999Z'));
});
