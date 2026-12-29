require('dotenv').config();

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    Client,
    EmbedBuilder,
    GatewayIntentBits,
    MessageFlags,
    ModalBuilder,
    REST,
    Routes,
    SlashCommandBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');
const store = require('./delta-store');

const CLIENT_ID = process.env.DELTA_CLIENT_ID;
const GUILD_ID = process.env.DELTA_GUILD_ID;
const SUBMISSION_CHANNEL_ID = process.env.DELTA_SUBMISSION_CHANNEL_ID ?? '1163432307194077194';
const REVIEW_CHANNEL_ID = process.env.DELTA_REVIEW_CHANNEL_ID ?? '1587354696400633886';
const MEMBER_REPORT_CHANNEL_ID = process.env.DELTA_MEMBER_REPORT_CHANNEL_ID ?? '1531312858858524844';
const REVIEWER_REPORT_CHANNEL_ID = process.env.DELTA_REVIEWER_REPORT_CHANNEL_ID ?? '1587356830516912249';
const APPLICATION_CHANNEL_ID = process.env.DELTA_APPLICATION_CHANNEL_ID ?? '1203428349968384050';
const APPLICATION_REVIEW_CHANNEL_ID = process.env.DELTA_APPLICATION_REVIEW_CHANNEL_ID ?? '1587365488730570923';
const MEMBER_ROLE_ID = process.env.DELTA_MEMBER_ROLE_ID ?? '1153744752659935312';
const PRELIMINARY_ROLE_ID = process.env.DELTA_PRELIMINARY_ROLE_ID ?? '1555026999112761446';
const COMMANDER_ROLE_IDS = (process.env.DELTA_COMMANDER_ROLE_IDS ??
    '1241416855768268880,1292302214940852255')
    .split(',')
    .map(roleId => roleId.trim())
    .filter(Boolean);
const MAX_COOLDOWN_MINUTES = 10080;
const REPORT_DESCRIPTION_LIMIT = 3600;

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent
    ]
});
const applicationActionLocks = new Set();

function hasRole(member, roleId) {
    return member?.roles?.cache?.has(roleId) ?? member?.roles?.includes(roleId) ?? false;
}

function isCommander(member) {
    return COMMANDER_ROLE_IDS.some(roleId => hasRole(member, roleId));
}

function buildCommands() {
    return [
        new SlashCommandBuilder()
            .setName('delta-apply')
            .setDescription('فتح نموذج التقديم إلى كتيبة DELTA')
            .setDefaultMemberPermissions(null),
        new SlashCommandBuilder()
            .setName('delta-cooldown')
            .setDescription('تحديد مهلة إرسال الصور بين كل صورة مقبولة والأخرى بالدقائق')
            .setDefaultMemberPermissions(null)
            .addIntegerOption(option => option
                .setName('minutes')
                .setDescription('0 لإلغاء المهلة، والحد الأعلى 10080 دقيقة')
                .setRequired(true)
                .setMinValue(0)
                .setMaxValue(MAX_COOLDOWN_MINUTES)),
        new SlashCommandBuilder()
            .setName('delta-reset')
            .setDescription('تصفير جرد الصور دون المساس بأرصدة DELTA POINTS')
            .setDefaultMemberPermissions(null)
            .addStringOption(option => option
                .setName('scope')
                .setDescription('اختر الجرد المراد تصفيره')
                .setRequired(true)
                .addChoices(
                    { name: 'جرد صور الأفراد', value: 'members' },
                    { name: 'جرد المسؤولين', value: 'reviewers' },
                    { name: 'الجردان معًا', value: 'both' }
                )),
        new SlashCommandBuilder()
            .setName('delta-audit')
            .setDescription('تحديث جرد صور الأفراد وجرد المسؤولين')
            .setDefaultMemberPermissions(null)
    ].map(command => command.toJSON());
}

async function registerCommands() {
    if (!CLIENT_ID || !GUILD_ID) {
        throw new Error('Set DELTA_CLIENT_ID and DELTA_GUILD_ID in the environment.');
    }
    if (client.user.id !== CLIENT_ID) {
        throw new Error(`DELTA_CLIENT_ID does not match the authenticated bot application (${client.user.id}).`);
    }

    const rest = new REST({ version: '10' }).setToken(process.env.DELTA_DISCORD_TOKEN);
    await rest.put(
        Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID),
        { body: buildCommands() }
    );
}

function isImageAttachment(attachment) {
    if (attachment.contentType?.startsWith('image/')) return true;
    return /\.(avif|gif|jpe?g|png|webp)$/i.test(attachment.name ?? '');
}

function makeReviewEmbed(submission, status = 'pending') {
    const statusText = {
        pending: 'بانتظار مراجعة المسؤول',
        approved: 'مقبولة',
        rejected: 'مرفوضة'
    }[status];
    const embed = new EmbedBuilder()
        .setColor(status === 'approved' ? 0x2ecc71 : status === 'rejected' ? 0xe74c3c : 0xf1c40f)
        .setTitle(`مراجعة صورة DELTA POINTS — ${statusText}`)
        .setDescription([
            `العضو: <@${submission.userId}>`,
            `وقت الإرسال: <t:${Math.floor(submission.createdAt / 1000)}:f>`,
            `الحالة: **${statusText}**`,
            status === 'approved' ? `النقاط المضافة: **1**` : null,
            status === 'rejected' ? `سبب الرفض: ${submission.rejectionReason}` : null,
            submission.reviewerId ? `المسؤول: <@${submission.reviewerId}>` : null
        ].filter(Boolean).join('\n'))
        .setImage(submission.attachmentUrl)
        .setFooter({ text: `submission:${submission.messageId}` });
    if (submission.reviewedAt) {
        embed.setTimestamp(submission.reviewedAt);
    } else {
        embed.setTimestamp(submission.createdAt);
    }
    return embed;
}

function makeReviewButtons(messageId) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`delta:approve:${messageId}`)
            .setLabel('قبول الصورة')
            .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
            .setCustomId(`delta:reject:${messageId}`)
            .setLabel('رفض الصورة')
            .setStyle(ButtonStyle.Danger)
    )];
}

async function getTextChannel(channelId, purpose) {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased() || typeof channel.send !== 'function') {
        throw new Error(`${purpose} channel ${channelId} is missing or is not a text channel.`);
    }
    return channel;
}

async function postReviewCard(submission) {
    const channel = await getTextChannel(REVIEW_CHANNEL_ID, 'DELTA review');
    return channel.send({
        content: `مراجعة صورة <@${submission.userId}>`,
        embeds: [makeReviewEmbed(submission)],
        components: makeReviewButtons(submission.messageId),
        allowedMentions: { users: [submission.userId] }
    });
}

function makeApplicationEmbed(application) {
    const statusText = {
        pending: 'بانتظار المراجعة',
        preaccepted: 'مقبول مبدئيًا — بانتظار القرار النهائي',
        accepted: 'مقبول نهائيًا',
        rejected: 'مرفوض'
    }[application.status];
    const embed = new EmbedBuilder()
        .setColor(
            application.status === 'accepted' ? 0x2ecc71 :
                application.status === 'rejected' ? 0xe74c3c :
                    application.status === 'preaccepted' ? 0x3498db : 0xf1c40f
        )
        .setTitle(`طلب تقديم DELTA — ${statusText}`)
        .setDescription([
            `المتقدم: <@${application.userId}>`,
            `الحالة: **${statusText}**`,
            application.preacceptedBy ? `المسؤول بالقبول المبدئي: <@${application.preacceptedBy}>` : null,
            application.reviewerId ? `المسؤول بالقرار النهائي: <@${application.reviewerId}>` : null,
            application.rejectionReason ? `سبب الرفض: ${application.rejectionReason}` : null,
            application.pointsDeducted ? `النقاط المخصومة: **${application.pointsDeducted}**` : null
        ].filter(Boolean).join('\n'))
        .addFields(
            { name: 'الاسم', value: application.answers.name, inline: true },
            { name: 'العمر', value: application.answers.age, inline: true },
            { name: 'الأيدي', value: application.answers.identity, inline: true },
            { name: 'الخبرة', value: application.answers.experience },
            { name: 'الرتبة', value: application.answers.rank, inline: true },
            { name: 'Discord ID', value: application.userId, inline: true }
        )
        .setFooter({ text: `application:${application.applicationId}` })
        .setTimestamp(application.reviewedAt ?? application.createdAt);
    return embed;
}

function makeApplicationButtons(application) {
    if (application.status === 'pending') {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`delta:application:preaccept:${application.applicationId}`)
                .setLabel('قبول مبدئي')
                .setStyle(ButtonStyle.Primary),
            new ButtonBuilder()
                .setCustomId(`delta:application:reject:${application.applicationId}`)
                .setLabel('رفض الطلب')
                .setStyle(ButtonStyle.Danger)
        )];
    }
    if (application.status === 'preaccepted') {
        return [new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`delta:application:final-accept:${application.applicationId}`)
                .setLabel('قبول نهائي')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`delta:application:reject:${application.applicationId}`)
                .setLabel('رفض الطلب')
                .setStyle(ButtonStyle.Danger)
        )];
    }
    return [];
}

function makeApplicationModal() {
    const modal = new ModalBuilder()
        .setCustomId('delta:apply-form')
        .setTitle('نموذج التقديم — DELTA');
    const inputs = [
        { id: 'name', label: 'الاسم', style: TextInputStyle.Short },
        { id: 'age', label: 'العمر', style: TextInputStyle.Short },
        { id: 'identity', label: 'الأيدي', style: TextInputStyle.Short },
        { id: 'experience', label: 'الخبرة', style: TextInputStyle.Paragraph },
        { id: 'rank', label: 'الرتبة', style: TextInputStyle.Short }
    ];
    for (const input of inputs) {
        modal.addComponents(new ActionRowBuilder().addComponents(
            new TextInputBuilder()
                .setCustomId(input.id)
                .setLabel(input.label)
                .setStyle(input.style)
                .setMaxLength(input.id === 'experience' ? 1000 : 100)
                .setRequired(true)
        ));
    }
    return modal;
}

async function postApplicationCard(application) {
    const channel = await getTextChannel(APPLICATION_REVIEW_CHANNEL_ID, 'DELTA application review');
    return channel.send({
        content: `طلب تقديم جديد من <@${application.userId}>`,
        embeds: [makeApplicationEmbed(application)],
        components: makeApplicationButtons(application),
        allowedMentions: { users: [application.userId] }
    });
}

function makeApplicationPanel() {
    const embed = new EmbedBuilder()
        .setColor(0x3498db)
        .setTitle('التقديم إلى كتيبة DELTA FORCES')
        .setDescription('للتقديم على الكتيبة، اضغط الزر أدناه واملأ نموذج التقديم.');
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId('delta:apply')
            .setLabel('تقديم')
            .setStyle(ButtonStyle.Primary)
    );
    return { embeds: [embed], components: [row] };
}

async function ensureApplicationPanel() {
    const channel = await getTextChannel(APPLICATION_CHANNEL_ID, 'DELTA application');
    const previousMessageId = store.getApplicationPanelMessageId();
    const existing = previousMessageId
        ? await getExistingReportMessage(channel, previousMessageId)
        : null;
    const message = existing
        ? await existing.edit(makeApplicationPanel())
        : await channel.send(makeApplicationPanel());
    if (message.id !== previousMessageId) {
        store.setApplicationPanelMessageId(message.id);
    }
    console.log(`DELTA application panel is ready (${message.id}).`);
}

async function editApplicationCard(application) {
    if (!application.reviewMessageId) {
        throw new Error(`Review message is missing for application ${application.applicationId}.`);
    }
    const channel = await getTextChannel(APPLICATION_REVIEW_CHANNEL_ID, 'DELTA application review');
    const message = await channel.messages.fetch(application.reviewMessageId);
    await message.edit({
        content: `طلب تقديم <@${application.userId}>`,
        embeds: [makeApplicationEmbed(application)],
        components: makeApplicationButtons(application),
        allowedMentions: { users: [application.userId] }
    });
}

async function sendApplicationDM(application, stage) {
    const user = await client.users.fetch(application.userId);
    if (stage === 'preaccepted') {
        return user.send({
            content: `**أخوي <@${application.userId}>\nنود إخبارك بأنه تم قبولك بشكل مبدئي بكتيبة ( الدلتا فورسس ).\nالمسؤول الذي اعتمد قبولك المبدئي: <@${application.preacceptedBy}>.**`,
            allowedMentions: { users: [application.userId, application.preacceptedBy] }
        });
    }
    if (stage === 'accepted') {
        return user.send({
            content: `**أخوي <@${application.userId}>\nنود إخبارك بأنه تم قبولك نهائيًا في كتيبة الدلتا فورسس.\nيرجى التواصل مع المسؤول <@${application.reviewerId}> لاستكمال الإجراءات.**`,
            allowedMentions: { users: [application.userId, application.reviewerId] }
        });
    }
    return user.send({
        content: `**أخوي <@${application.userId}>\nنود إخبارك بأنه تم رفض طلبك للانضمام إلى كتيبة الدلتا فورسس.\nالسبب: ${application.rejectionReason}\nالنقاط المخصومة: ${application.pointsDeducted}.**`,
        allowedMentions: { users: [application.userId] }
    });
}

async function recoverPendingReviews() {
    const submissionChannel = await getTextChannel(SUBMISSION_CHANNEL_ID, 'DELTA submission');
    for (const submission of store.getPendingSubmissions(GUILD_ID)) {
        if (submission.reviewMessageId) continue;
        await submissionChannel.messages.fetch(submission.messageId);
        const reviewMessage = await postReviewCard(submission);
        if (!store.setReviewMessageId(GUILD_ID, submission.messageId, reviewMessage.id)) {
            throw new Error(`Could not attach review message to submission ${submission.messageId}.`);
        }
        console.log(`Recovered pending review ${submission.messageId}.`);
    }
}

async function recoverPendingApplications() {
    const channel = await getTextChannel(APPLICATION_REVIEW_CHANNEL_ID, 'DELTA application review');
    for (const application of store.getActiveApplications(GUILD_ID)) {
        const existing = application.reviewMessageId
            ? await getExistingReportMessage(channel, application.reviewMessageId)
            : null;
        if (existing) {
            await existing.edit({
                content: `طلب تقديم <@${application.userId}>`,
                embeds: [makeApplicationEmbed(application)],
                components: makeApplicationButtons(application),
                allowedMentions: { users: [application.userId] }
            });
            console.log(`Refreshed pending DELTA application ${application.applicationId}.`);
            continue;
        }

        const reviewMessage = await postApplicationCard(application);
        if (!store.setApplicationReviewMessageId(
            GUILD_ID,
            application.applicationId,
            reviewMessage.id
        )) {
            throw new Error(`Could not attach review message to application ${application.applicationId}.`);
        }
        console.log(`Recovered pending DELTA application ${application.applicationId}.`);
    }
}

function isApplicationReviewChannel(interaction) {
    return interaction.guildId === GUILD_ID &&
        interaction.channelId === APPLICATION_REVIEW_CHANNEL_ID;
}

function parsePointsDeduction(value) {
    const normalized = value.trim().toLowerCase();
    if (!normalized || normalized === '0') return 0;
    if (normalized === 'all') return 'all';
    if (!/^\d+$/.test(normalized)) {
        throw new TypeError('Points deduction must be 0, a number, or ALL.');
    }
    const amount = Number(normalized);
    if (!Number.isSafeInteger(amount)) {
        throw new RangeError('Points deduction is too large.');
    }
    return amount;
}

function chunkLines(lines) {
    const pages = [];
    let current = '';
    for (const line of lines) {
        const next = current ? `${current}\n${line}` : line;
        if (next.length > REPORT_DESCRIPTION_LIMIT && current) {
            pages.push(current);
            current = line;
        } else {
            current = next;
        }
    }
    if (current || pages.length === 0) pages.push(current || 'لا توجد بيانات مسجلة حتى الآن.');
    return pages;
}

async function getExistingReportMessage(channel, messageId) {
    try {
        return await channel.messages.fetch(messageId);
    } catch (error) {
        if (error.code === 10008) return null;
        throw error;
    }
}

async function updateReport({ key, channelId, title, lines }) {
    const channel = await getTextChannel(channelId, title);
    const pages = chunkLines(lines);
    const oldIds = store.getReportMessageIds(key);
    const messageIds = [...oldIds];

    for (let index = 0; index < Math.max(pages.length, oldIds.length); index += 1) {
        const description = pages[index] ?? 'انتهت هذه الصفحة بعد تحديث الجرد.';
        const embed = new EmbedBuilder()
            .setColor(0x3498db)
            .setTitle(title)
            .setDescription(description)
            .setFooter({ text: `صفحة ${index + 1} • تتحدث تلقائيًا بعد اعتماد الصور` })
            .setTimestamp();
        const messageId = oldIds[index];
        const existing = messageId
            ? await getExistingReportMessage(channel, messageId)
            : null;
        const message = existing
            ? await existing.edit({ content: '', embeds: [embed] })
            : await channel.send({ embeds: [embed] });
        messageIds[index] = message.id;
    }

    store.setReportMessageIds(key, messageIds);
}

async function refreshReports() {
    const memberLines = store.getMemberReportRows()
        .sort((left, right) => right.photos - left.photos || right.points - left.points)
        .map((row, index) =>
            `**${index + 1}.** <@${row.userId}> — صور مقبولة في الجرد: **${row.photos}** | DELTA POINTS: **${row.points}**`
        );
    const reviewerLines = store.getReviewerReportRows()
        .sort((left, right) => right.reviews - left.reviews)
        .map((row, index) =>
            `**${index + 1}.** <@${row.userId}> — قرارات مراجعة الصور: **${row.reviews}**`
        );
    const failures = [];

    for (const report of [
        {
            key: 'members',
            channelId: MEMBER_REPORT_CHANNEL_ID,
            title: 'جرد صور الأفراد — DELTA POINTS',
            lines: memberLines
        },
        {
            key: 'reviewers',
            channelId: REVIEWER_REPORT_CHANNEL_ID,
            title: 'جرد تصحيحات المسؤولين — DELTA',
            lines: reviewerLines
        }
    ]) {
        try {
            await updateReport(report);
        } catch (error) {
            console.error(`Could not update ${report.title}:`, error);
            failures.push(report.title);
        }
    }

    if (failures.length) {
        throw new Error(`Could not update DELTA reports: ${failures.join(', ')}.`);
    }
}

async function replyToSource(submission, decision) {
    const channel = await getTextChannel(SUBMISSION_CHANNEL_ID, 'DELTA submission');
    const message = await channel.messages.fetch(submission.messageId);
    await message.react(decision === 'approved' ? '✅' : '❌');
    const content = decision === 'approved'
        ? `✅ <@${submission.userId}> تم قبول الصورة وإضافة **نقطة DELTA واحدة**.`
        : `❌ <@${submission.userId}> تم رفض الصورة.\n**السبب:** ${submission.rejectionReason}\nيرجى تعديل الصورة ثم إرسالها من جديد.`;
    await message.reply({
        content,
        allowedMentions: { users: [submission.userId] }
    });
}

async function editReviewCard(submission) {
    if (!submission.reviewMessageId) {
        throw new Error(`Review message is missing for submission ${submission.messageId}.`);
    }
    const channel = await getTextChannel(REVIEW_CHANNEL_ID, 'DELTA review');
    const message = await channel.messages.fetch(submission.reviewMessageId);
    await message.edit({
        content: `تمت مراجعة صورة <@${submission.userId}>`,
        embeds: [makeReviewEmbed(submission, submission.status)],
        components: [],
        allowedMentions: { users: [submission.userId] }
    });
}

async function completeDecision(interaction, messageId, decision, reason = null) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const pending = store.getSubmission(GUILD_ID, messageId);
    if (!pending || pending.status !== 'pending') {
        return interaction.editReply('تمت مراجعة هذه الصورة مسبقًا أو أن الطلب غير موجود.');
    }

    const finalized = store.finalizeSubmission({
        guildId: GUILD_ID,
        messageId,
        decision,
        reviewerId: interaction.user.id,
        reason
    });
    if (!finalized) {
        return interaction.editReply('تمت مراجعة هذه الصورة مسبقًا.');
    }

    const failures = [];
    for (const [label, operation] of [
        ['تحديث بطاقة المراجعة', () => editReviewCard(finalized)],
        ['إضافة علامة القرار وإبلاغ العضو', () => replyToSource(finalized, decision)],
        ['تحديث الجرد', refreshReports]
    ]) {
        try {
            await operation();
        } catch (error) {
            console.error(`DELTA decision ${decision} was saved, but ${label} failed:`, error);
            failures.push(label);
        }
    }

    if (failures.length) {
        return interaction.editReply(
            `تم تسجيل ${decision === 'approved' ? 'القبول' : 'الرفض'}، لكن تعذر ${failures.join(' و')}. أبلغ مسؤول البوت لإصلاح الصلاحية أو تحديث الجرد.`
        );
    }
    return interaction.editReply(
        decision === 'approved'
            ? '✅ تم قبول الصورة وإضافة نقطة واحدة وتحديث الجرد.'
            : '❌ تم رفض الصورة وإرسال السبب إلى صاحبها وتحديث الجرد.'
    );
}

async function handleApplyCommand(interaction) {
    if (interaction.channelId !== APPLICATION_CHANNEL_ID) {
        return interaction.reply({
            content: '❌ التقديم متاح فقط في روم التقديم المخصص.',
            flags: MessageFlags.Ephemeral
        });
    }
    if (store.hasActiveApplication(GUILD_ID, interaction.user.id)) {
        return interaction.reply({
            content: 'لديك طلب تقديم قيد المراجعة بالفعل.',
            flags: MessageFlags.Ephemeral
        });
    }
    return interaction.showModal(makeApplicationModal());
}

async function handleApplicationForm(interaction) {
    if (interaction.channelId !== APPLICATION_CHANNEL_ID) {
        return interaction.reply({
            content: '❌ أرسل نموذج التقديم من روم التقديم المخصص.',
            flags: MessageFlags.Ephemeral
        });
    }
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (store.hasActiveApplication(GUILD_ID, interaction.user.id)) {
        return interaction.editReply('لديك طلب تقديم قيد المراجعة بالفعل.');
    }

    const application = {
        guildId: GUILD_ID,
        applicationId: interaction.id,
        userId: interaction.user.id,
        answers: {
            name: interaction.fields.getTextInputValue('name').trim(),
            age: interaction.fields.getTextInputValue('age').trim(),
            identity: interaction.fields.getTextInputValue('identity').trim(),
            experience: interaction.fields.getTextInputValue('experience').trim(),
            rank: interaction.fields.getTextInputValue('rank').trim()
        },
        preliminaryRoleAlreadyPresent: hasRole(interaction.member, PRELIMINARY_ROLE_ID),
        createdAt: Date.now()
    };
    if (!store.createApplication(application)) {
        return interaction.editReply('لديك طلب تقديم قيد المراجعة بالفعل.');
    }

    try {
        const reviewMessage = await postApplicationCard(application);
        if (!store.setApplicationReviewMessageId(
            GUILD_ID,
            application.applicationId,
            reviewMessage.id
        )) {
            throw new Error(`Could not attach review message to application ${application.applicationId}.`);
        }
        return interaction.editReply('✅ تم استلام طلبك وإرساله إلى المسؤولين للمراجعة.');
    } catch (error) {
        console.error(`Could not queue DELTA application ${application.applicationId}:`, error);
        return interaction.editReply('تم حفظ طلبك، لكن تعذر إرساله إلى روم المراجعة الآن. أبلغ أحد المسؤولين.');
    }
}

async function runApplicationAction(interaction, applicationId, operation) {
    if (applicationActionLocks.has(applicationId)) {
        return interaction.reply({
            content: 'هناك مسؤول آخر يعالج هذا الطلب الآن.',
            flags: MessageFlags.Ephemeral
        });
    }
    applicationActionLocks.add(applicationId);
    try {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        return await operation();
    } finally {
        applicationActionLocks.delete(applicationId);
    }
}

async function handlePreliminaryAcceptance(interaction, application) {
    if (application.status !== 'pending') {
        return interaction.editReply('تم اتخاذ إجراء على هذا الطلب مسبقًا.');
    }
    const member = await interaction.guild.members.fetch(application.userId);
    const roleWasPresent = hasRole(member, PRELIMINARY_ROLE_ID);
    if (!roleWasPresent) {
        await member.roles.add(PRELIMINARY_ROLE_ID, `DELTA preliminary acceptance by ${interaction.user.tag}`);
    }

    const preaccepted = store.preacceptApplication({
        guildId: GUILD_ID,
        applicationId: application.applicationId,
        reviewerId: interaction.user.id,
        roleAddedByBot: !roleWasPresent
    });
    if (!preaccepted) {
        if (!roleWasPresent) {
            await member.roles.remove(PRELIMINARY_ROLE_ID, 'DELTA application was already resolved');
        }
        return interaction.editReply('تم اتخاذ إجراء على هذا الطلب مسبقًا.');
    }

    const failures = [];
    for (const [label, operation] of [
        ['إرسال رسالة القبول المبدئي للمتقدم', () => sendApplicationDM(preaccepted, 'preaccepted')],
        ['تحديث طلب التقديم في روم المسؤولين', () => editApplicationCard(preaccepted)]
    ]) {
        try {
            await operation();
        } catch (error) {
            console.error(`DELTA application ${application.applicationId} was preaccepted, but ${label} failed:`, error);
            failures.push(label);
        }
    }
    if (failures.length) {
        return interaction.editReply(`تم تسجيل القبول المبدئي ومنح الرتبة، لكن تعذر ${failures.join(' و')}.`);
    }
    return interaction.editReply('✅ تم القبول المبدئي ومنح الرتبة وإرسال رسالة الخاص.');
}

async function handleFinalAcceptance(interaction, application) {
    if (application.status !== 'preaccepted') {
        return interaction.editReply('يجب قبول الطلب مبدئيًا قبل القبول النهائي.');
    }
    const member = await interaction.guild.members.fetch(application.userId);
    if (!hasRole(member, PRELIMINARY_ROLE_ID)) {
        await member.roles.add(PRELIMINARY_ROLE_ID, `DELTA final acceptance by ${interaction.user.tag}`);
    }
    const accepted = store.finalizeApplication({
        guildId: GUILD_ID,
        applicationId: application.applicationId,
        decision: 'accepted',
        reviewerId: interaction.user.id
    });
    if (!accepted) {
        return interaction.editReply('تم اتخاذ إجراء على هذا الطلب مسبقًا.');
    }

    const failures = [];
    for (const [label, operation] of [
        ['إرسال رسالة القبول النهائي للمتقدم', () => sendApplicationDM(accepted, 'accepted')],
        ['تحديث طلب التقديم في روم المسؤولين', () => editApplicationCard(accepted)]
    ]) {
        try {
            await operation();
        } catch (error) {
            console.error(`DELTA application ${application.applicationId} was accepted, but ${label} failed:`, error);
            failures.push(label);
        }
    }
    if (failures.length) {
        return interaction.editReply(`تم تسجيل القبول النهائي، لكن تعذر ${failures.join(' و')}.`);
    }
    return interaction.editReply('✅ تم القبول النهائي وإرسال رسالة الخاص مع منشن المسؤول.');
}

async function handleApplicationRejection(interaction, applicationId) {
    const application = store.getApplication(GUILD_ID, applicationId);
    if (!application || !['pending', 'preaccepted'].includes(application.status)) {
        return interaction.editReply('تم اتخاذ إجراء على هذا الطلب مسبقًا أو أن الطلب غير موجود.');
    }

    const reason = interaction.fields.getTextInputValue('reason').trim();
    let pointsDeduction;
    try {
        pointsDeduction = parsePointsDeduction(
            interaction.fields.getTextInputValue('points-deduction')
        );
    } catch (error) {
        return interaction.editReply(error.message);
    }
    if (
        pointsDeduction !== 'all' &&
        pointsDeduction > store.getPoints(application.userId)
    ) {
        return interaction.editReply('قيمة الخصم أكبر من رصيد DELTA POINTS للمتقدم.');
    }

    const rejected = store.finalizeApplication({
        guildId: GUILD_ID,
        applicationId,
        decision: 'rejected',
        reviewerId: interaction.user.id,
        reason,
        pointsDeduction
    });
    if (!rejected) {
        return interaction.editReply('تم اتخاذ إجراء على هذا الطلب مسبقًا.');
    }

    const failures = [];
    if (rejected.preliminaryRoleAddedByBot) {
        try {
            const member = await interaction.guild.members.fetch(rejected.userId);
            if (hasRole(member, PRELIMINARY_ROLE_ID)) {
                await member.roles.remove(PRELIMINARY_ROLE_ID, `DELTA application rejected by ${interaction.user.tag}`);
            }
        } catch (error) {
            console.error(`Could not remove preliminary role after rejecting application ${applicationId}:`, error);
            failures.push('سحب رتبة القبول المبدئي');
        }
    }
    for (const [label, operation] of [
        ['إرسال رسالة الرفض للمتقدم', () => sendApplicationDM(rejected, 'rejected')],
        ['تحديث طلب التقديم في روم المسؤولين', () => editApplicationCard(rejected)],
        ['تحديث جرد النقاط', refreshReports]
    ]) {
        try {
            await operation();
        } catch (error) {
            console.error(`DELTA application ${applicationId} was rejected, but ${label} failed:`, error);
            failures.push(label);
        }
    }
    if (failures.length) {
        return interaction.editReply(`تم تسجيل الرفض والخصم، لكن تعذر ${failures.join(' و')}.`);
    }
    return interaction.editReply('❌ تم رفض الطلب وإبلاغ المتقدم وتحديث رصيد النقاط والجرد.');
}

async function handleApplicationButton(interaction) {
    if (!isApplicationReviewChannel(interaction)) {
        return interaction.reply({
            content: '❌ هذا الإجراء متاح فقط في روم مراجعة طلبات DELTA.',
            flags: MessageFlags.Ephemeral
        });
    }
    const [, , action, applicationId] = interaction.customId.split(':');
    const application = store.getApplication(GUILD_ID, applicationId);
    if (!application || !['pending', 'preaccepted'].includes(application.status)) {
        return interaction.reply({
            content: 'تم اتخاذ إجراء على هذا الطلب مسبقًا أو أن الطلب غير موجود.',
            flags: MessageFlags.Ephemeral
        });
    }

    if (action === 'reject') {
        const modal = new ModalBuilder()
            .setCustomId(`delta:application-reject:${applicationId}`)
            .setTitle('رفض طلب DELTA');
        const reasonInput = new TextInputBuilder()
            .setCustomId('reason')
            .setLabel('سبب الرفض (إلزامي)')
            .setStyle(TextInputStyle.Paragraph)
            .setMinLength(3)
            .setMaxLength(1000)
            .setRequired(true);
        const deductionInput = new TextInputBuilder()
            .setCustomId('points-deduction')
            .setLabel('خصم النقاط: 0 أو عدد أو ALL')
            .setStyle(TextInputStyle.Short)
            .setPlaceholder('0')
            .setMaxLength(10)
            .setRequired(false);
        modal.addComponents(
            new ActionRowBuilder().addComponents(reasonInput),
            new ActionRowBuilder().addComponents(deductionInput)
        );
        return interaction.showModal(modal);
    }

    if (action === 'preaccept' && application.status === 'pending') {
        return runApplicationAction(interaction, applicationId, () =>
            handlePreliminaryAcceptance(interaction, application)
        );
    }
    if (action === 'final-accept' && application.status === 'preaccepted') {
        return runApplicationAction(interaction, applicationId, () =>
            handleFinalAcceptance(interaction, application)
        );
    }
    return interaction.reply({
        content: 'هذا الإجراء غير متاح في حالة الطلب الحالية.',
        flags: MessageFlags.Ephemeral
    });
}

async function handleSubmission(message) {
    if (
        message.author.bot ||
        message.guildId !== GUILD_ID ||
        message.channelId !== SUBMISSION_CHANNEL_ID
    ) return;

    const photos = [...message.attachments.values()].filter(isImageAttachment);
    if (!photos.length) return;
    if (photos.length > 1) {
        await message.reply('أرسل صورة واحدة فقط في كل رسالة حتى تُراجع وتُحتسب بشكل صحيح.');
        return;
    }

    let member = message.member;
    if (!member) member = await message.guild.members.fetch(message.author.id);
    if (!hasRole(member, MEMBER_ROLE_ID)) {
        await message.reply('❌ إرسال الصور واحتسابها متاحان لحاملي رتبة كتيبة DELTA فقط.');
        return;
    }
    if (store.hasPendingSubmission(GUILD_ID, message.author.id)) {
        await message.reply('لديك صورة بانتظار مراجعة المسؤول؛ أرسل صورة أخرى بعد انتهاء المراجعة.');
        return;
    }

    const remainingMs = store.getCooldownRemainingMs(message.author.id);
    if (remainingMs > 0) {
        const remainingMinutes = Math.ceil(remainingMs / 60000);
        await message.reply(`⏳ انتظر ${remainingMinutes} دقيقة قبل إرسال الصورة التالية.`);
        return;
    }

    const attachment = photos[0];
    const submission = {
        guildId: GUILD_ID,
        messageId: message.id,
        userId: message.author.id,
        username: message.author.username,
        attachmentUrl: attachment.url,
        attachmentName: attachment.name,
        createdAt: message.createdTimestamp
    };
    if (!store.createSubmission(submission)) return;

    try {
        const reviewMessage = await postReviewCard(submission);
        if (!store.setReviewMessageId(GUILD_ID, message.id, reviewMessage.id)) {
            throw new Error(`Could not attach review message to submission ${message.id}.`);
        }
        await message.reply('📨 تم إرسال الصورة للمراجعة. تُضاف النقطة فقط بعد قبول المسؤول.');
    } catch (error) {
        console.error(`Could not queue DELTA photo ${message.id} for review:`, error);
        await message.reply('❌ تعذر إرسال الصورة للمراجعة. أبلغ أحد المسؤولين وحاول لاحقًا.');
    }
}

async function handleResetCommand(interaction) {
    if (!isCommander(interaction.member)) {
        return interaction.editReply('❌ هذا الأمر متاح لحاملي رتبة Commander فقط.');
    }
    const scope = interaction.options.getString('scope', true);
    store.resetAudit(scope, interaction.user.id);
    await refreshReports();
    return interaction.editReply(
        scope === 'both'
            ? '✅ تم تصفير جرد الأفراد والمسؤولين. أرصدة DELTA POINTS محفوظة.'
            : `✅ تم تصفير ${scope === 'members' ? 'جرد الأفراد' : 'جرد المسؤولين'}. أرصدة DELTA POINTS محفوظة.`
    );
}

async function handleCooldownCommand(interaction) {
    if (!isCommander(interaction.member)) {
        return interaction.editReply('❌ هذا الأمر متاح لحاملي رتبة Commander فقط.');
    }
    const minutes = interaction.options.getInteger('minutes', true);
    store.setCooldownMinutes(minutes);
    return interaction.editReply(
        minutes === 0
            ? '✅ تم إلغاء مهلة الإرسال بين الصور.'
            : `✅ تم ضبط المهلة إلى **${minutes} دقيقة** بعد قبول الصورة.`
    );
}

function isReviewChannel(interaction) {
    return interaction.guildId === GUILD_ID && interaction.channelId === REVIEW_CHANNEL_ID;
}

async function handleButton(interaction) {
    const [, action, messageId] = interaction.customId.split(':');
    if (!isReviewChannel(interaction)) {
        return interaction.reply({
            content: '❌ لا يمكن مراجعة الصورة خارج روم المسؤولين.',
            flags: MessageFlags.Ephemeral
        });
    }
    if (!isCommander(interaction.member)) {
        return interaction.reply({
            content: '❌ قبول ورفض الصور متاحان لحاملي رتبة Commander فقط.',
            flags: MessageFlags.Ephemeral
        });
    }
    const submission = store.getSubmission(GUILD_ID, messageId);
    if (!submission || submission.status !== 'pending') {
        return interaction.reply({
            content: 'تمت مراجعة هذه الصورة مسبقًا أو أن الطلب غير موجود.',
            flags: MessageFlags.Ephemeral
        });
    }

    if (action === 'approve') {
        return completeDecision(interaction, messageId, 'approved');
    }

    const modal = new ModalBuilder()
        .setCustomId(`delta:reject-reason:${messageId}`)
        .setTitle('سبب رفض صورة DELTA');
    const reasonInput = new TextInputBuilder()
        .setCustomId('reason')
        .setLabel('اكتب سبب الرفض ليظهر لصاحب الصورة')
        .setStyle(TextInputStyle.Paragraph)
        .setMinLength(3)
        .setMaxLength(1000)
        .setRequired(true);
    modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
    return interaction.showModal(modal);
}

async function handleModal(interaction) {
    const messageId = interaction.customId.slice('delta:reject-reason:'.length);
    if (!isReviewChannel(interaction)) {
        return interaction.reply({
            content: '❌ لا يمكن رفض الصورة خارج روم المسؤولين.',
            flags: MessageFlags.Ephemeral
        });
    }
    if (!isCommander(interaction.member)) {
        return interaction.reply({
            content: '❌ قبول ورفض الصور متاحان لحاملي رتبة Commander فقط.',
            flags: MessageFlags.Ephemeral
        });
    }
    return completeDecision(
        interaction,
        messageId,
        'rejected',
        interaction.fields.getTextInputValue('reason')
    );
}

async function handleInteraction(interaction) {
    if (!interaction.inGuild() || interaction.guildId !== GUILD_ID) {
        if (interaction.isRepliable()) {
            return interaction.reply({
                content: '❌ هذا البوت مخصص لسيرفر كتيبة DELTA.',
                flags: MessageFlags.Ephemeral
            });
        }
        return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('delta:application:')) {
        return handleApplicationButton(interaction);
    }
    if (interaction.isButton() && interaction.customId === 'delta:apply') {
        return handleApplyCommand(interaction);
    }
    if (interaction.isButton() && interaction.customId.startsWith('delta:')) {
        return handleButton(interaction);
    }
    if (interaction.isModalSubmit() && interaction.customId === 'delta:apply-form') {
        return handleApplicationForm(interaction);
    }
    if (interaction.isModalSubmit() && interaction.customId.startsWith('delta:application-reject:')) {
        if (!isApplicationReviewChannel(interaction)) {
            return interaction.reply({
                content: '❌ رفض الطلبات متاح فقط في روم مراجعة طلبات DELTA.',
                flags: MessageFlags.Ephemeral
            });
        }
        const applicationId = interaction.customId.slice('delta:application-reject:'.length);
        return runApplicationAction(interaction, applicationId, () =>
            handleApplicationRejection(interaction, applicationId)
        );
    }
    if (interaction.isModalSubmit() && interaction.customId.startsWith('delta:reject-reason:')) {
        return handleModal(interaction);
    }
    if (!interaction.isChatInputCommand()) return;
    if (interaction.commandName === 'delta-apply') {
        return handleApplyCommand(interaction);
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (interaction.commandName === 'delta-cooldown') {
        return handleCooldownCommand(interaction);
    }
    if (interaction.commandName === 'delta-reset') {
        return handleResetCommand(interaction);
    }
    if (interaction.commandName === 'delta-audit') {
        if (!isCommander(interaction.member)) {
            return interaction.editReply('❌ هذا الأمر متاح لحاملي رتبة Commander فقط.');
        }
        await refreshReports();
        return interaction.editReply('✅ تم تحديث جرد صور الأفراد وجرد المسؤولين.');
    }
    return interaction.editReply('هذا الأمر غير مدعوم.');
}

client.once('clientReady', async () => {
    console.log(`DELTA bot logged in as ${client.user.tag}.`);
    try {
        await registerCommands();
    } catch (error) {
        console.error('Could not register DELTA slash commands:', error);
        client.destroy();
        process.exitCode = 1;
        return;
    }

    try {
        await ensureApplicationPanel();
    } catch (error) {
        console.error('Could not ensure the DELTA application panel:', error);
    }
    try {
        await recoverPendingReviews();
    } catch (error) {
        console.error('Could not recover all pending DELTA reviews:', error);
    }
    try {
        await recoverPendingApplications();
    } catch (error) {
        console.error('Could not recover all pending DELTA applications:', error);
    }
    try {
        await refreshReports();
    } catch (error) {
        console.error('Could not refresh DELTA reports on startup:', error);
    }
});

client.on('messageCreate', message => {
    handleSubmission(message).catch(error => {
        console.error(`Could not process DELTA photo message ${message.id}:`, error);
    });
});

client.on('interactionCreate', interaction => {
    handleInteraction(interaction).catch(async error => {
        console.error(
            `DELTA interaction failed (${interaction.commandName ?? interaction.customId ?? interaction.type}, ${interaction.id}):`,
            error
        );
        if (!interaction.isRepliable()) return;
        const payload = {
            content: '❌ حدث خطأ أثناء تنفيذ الطلب. أبلغ مسؤول البوت.',
            flags: MessageFlags.Ephemeral
        };
        try {
            if (interaction.deferred || interaction.replied) {
                await interaction.followUp(payload);
            } else {
                await interaction.reply(payload);
            }
        } catch (responseError) {
            console.error(`Could not send DELTA interaction error response (${interaction.id}):`, responseError);
        }
    });
});

process.on('unhandledRejection', error => {
    console.error('Unhandled DELTA bot promise rejection:', error);
});

process.on('uncaughtException', error => {
    console.error('Uncaught DELTA bot exception:', error);
    process.exit(1);
});

if (!process.env.DELTA_DISCORD_TOKEN) {
    console.error('Set DELTA_DISCORD_TOKEN in the environment before starting the DELTA bot.');
    process.exitCode = 1;
} else if (!CLIENT_ID || !GUILD_ID) {
    console.error('Set DELTA_CLIENT_ID and DELTA_GUILD_ID before starting the DELTA bot.');
    process.exitCode = 1;
} else {
    client.login(process.env.DELTA_DISCORD_TOKEN).catch(error => {
        console.error('DELTA Discord login failed:', error);
        process.exit(1);
    });
}
